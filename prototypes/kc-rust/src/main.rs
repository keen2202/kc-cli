mod job;
mod ledger;
mod provider;
mod workspace;

use std::{
    error::Error,
    fs,
    io::{self, BufRead, Write},
    path::PathBuf,
    process::ExitCode,
    thread,
};

use clap::Parser;
use reqwest::Url;
use serde_json::{Value, json};
use tokio::{
    signal::unix::{Signal, SignalKind, signal},
    sync::mpsc,
};
use uuid::Uuid;

use job::{Job, Outcome, StopReason};
use provider::{Message, Provider, StreamError};

#[derive(Parser)]
#[command(version, about = "Linux prototype for text-only KC-CLI inspect jobs")]
struct Args {
    #[arg(long, required = true, help = "Emit NDJSON events")]
    json: bool,
    #[arg(long = "job-mode", value_parser = ["inspect"])]
    _job_mode: String,
    #[arg(short, long, default_value = ".")]
    cwd: PathBuf,
    #[arg(
        long,
        env = "KC_RUST_PROBE_LEDGER_DIR",
        help = "Existing ledger directory outside the workspace"
    )]
    ledger_dir: PathBuf,
    #[arg(long = "provider", default_value = "openai", value_parser = ["openai"])]
    _provider: String,
    #[arg(long, default_value = "gpt-4o")]
    model: String,
    #[arg(long, env = "KC_API_BASE_URL", help = "Loopback HTTP fixture base URL")]
    base_url: Url,
    #[arg(help = "Prompt, or read one prompt per line from stdin when omitted")]
    prompt: Option<String>,
}

enum Input {
    Argument(Option<String>),
    Lines(mpsc::Receiver<io::Result<String>>),
}

impl Input {
    fn new(prompt: Option<String>) -> io::Result<Self> {
        if prompt.is_some() {
            return Ok(Self::Argument(prompt));
        }
        let (sender, receiver) = mpsc::channel(1);
        thread::Builder::new().name("stdin".into()).spawn(move || {
            for line in io::stdin().lock().lines() {
                let failed = line.is_err();
                if sender.blocking_send(line).is_err() || failed {
                    break;
                }
            }
        })?;
        Ok(Self::Lines(receiver))
    }

    async fn next(&mut self) -> io::Result<Option<String>> {
        match self {
            Self::Argument(prompt) => Ok(prompt.take()),
            Self::Lines(lines) => loop {
                let Some(line) = lines.recv().await else {
                    return Ok(None);
                };
                let line = line?;
                let text = line.trim();
                if !text.is_empty() {
                    return Ok(Some(text.to_owned()));
                }
            },
        }
    }
}

struct Signals {
    interrupt: Signal,
    terminate: Signal,
}

impl Signals {
    fn install() -> io::Result<Self> {
        Ok(Self {
            interrupt: signal(SignalKind::interrupt())?,
            terminate: signal(SignalKind::terminate())?,
        })
    }

    async fn receive(&mut self) -> StopReason {
        tokio::select! {
            biased;
            _ = self.terminate.recv() => StopReason::Sigterm,
            _ = self.interrupt.recv() => StopReason::Cancelled,
        }
    }
}

struct Events<'a, W> {
    output: W,
    session_id: &'a str,
    sequence: u64,
}

impl<W: Write> Events<'_, W> {
    fn emit(&mut self, payload: Value) -> io::Result<()> {
        serde_json::to_writer(
            &mut self.output,
            &json!({
                "type": "event",
                "payload": payload,
                "sessionId": self.session_id,
                "sequence": self.sequence,
            }),
        )?;
        self.output.write_all(b"\n")?;
        self.output.flush()?;
        self.sequence += 1;
        Ok(())
    }
}

fn aggregate_exit(previous: Option<u8>, current: u8) -> u8 {
    match previous {
        Some(143) => 143,
        _ if current == 143 => 143,
        None => current,
        Some(code) if code == current => code,
        _ => 1,
    }
}

async fn run(args: Args) -> Result<u8, Box<dyn Error>> {
    let workspace = fs::canonicalize(args.cwd)?;
    let ledger_dir = fs::canonicalize(args.ledger_dir)?;
    if !workspace.is_dir()
        || !ledger_dir.is_dir()
        || workspace.starts_with(&ledger_dir)
        || ledger_dir.starts_with(&workspace)
    {
        return Err("workspace and ledger must be separate existing directories".into());
    }
    let workspace_path = workspace.to_str().ok_or("workspace path is not UTF-8")?;
    if workspace_path.encode_utf16().count() > 4_096 {
        return Err("workspace exceeds the v1 contract path limit".into());
    }
    let provider = Provider::new(
        args.base_url,
        args.model,
        std::env::var("KC_API_KEY").unwrap_or_else(|_| "fixture".into()),
    )?;
    let mut signals = Signals::install()?;
    let mut input = Input::new(args.prompt)?;
    let session_id = format!("json-{}", Uuid::new_v4());
    let mut events = Events {
        output: io::stdout().lock(),
        session_id: &session_id,
        sequence: 0,
    };
    let mut messages = Vec::new();
    let mut exit = None;

    loop {
        let prompt = tokio::select! {
            biased;
            reason = signals.receive() => return Ok(if reason == StopReason::Sigterm { 143 } else { 130 }),
            prompt = input.next() => prompt?,
        };
        let Some(prompt) = prompt else {
            return Ok(exit.unwrap_or(0));
        };
        let job_id = format!("job-{}", Uuid::new_v4());
        let (outcome, interrupted) =
            match Job::start(&job_id, &session_id, workspace_path, &ledger_dir) {
                Ok(job) => {
                    messages.push(Message::user(prompt));
                    let reason = tokio::select! {
                        biased;
                        reason = signals.receive() => reason,
                        result = provider.stream(&messages, |text| events.emit(json!({
                            "type": "agent:text_delta", "text": text, "timestamp": ledger::now(),
                        }))) => match result {
                            Ok(output) => {
                                messages.push(Message::assistant(output));
                                StopReason::TaskSatisfied
                            }
                            Err(StreamError::ToolRequested) => StopReason::PermissionDenied,
                            Err(StreamError::Provider(error)) => {
                                eprintln!("provider failed for {job_id}: {error}");
                                StopReason::ProviderError
                            }
                            Err(StreamError::Output(error)) => {
                                eprintln!("could not stream output for {job_id}: {error}");
                                StopReason::ExecutionError
                            }
                        },
                    };
                    if reason != StopReason::TaskSatisfied {
                        messages.pop();
                    }
                    (
                        job.finish(&workspace, reason),
                        matches!(reason, StopReason::Cancelled | StopReason::Sigterm),
                    )
                }
                Err(error) => {
                    eprintln!("could not start {job_id}: {error}");
                    (
                        Outcome::new(&job_id, &session_id, StopReason::EvidenceIoError),
                        false,
                    )
                }
            };
        events.emit(
            json!({ "type": "agent:job_outcome", "outcome": outcome, "timestamp": ledger::now() }),
        )?;
        let code = aggregate_exit(exit, outcome.exit_code());
        if interrupted {
            return Ok(code);
        }
        exit = Some(code);
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run(Args::parse()).await {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("kc-rust-probe: {error}");
            ExitCode::FAILURE
        }
    }
}
