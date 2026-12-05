use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Seek, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::job::{Contract, Outcome};

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Payload<'a> {
    Job {
        contract: &'a Contract<'a>,
        created_at: u64,
    },
    Outcome {
        outcome: &'a Outcome<'a>,
    },
}

pub struct Ledger(File);

impl Ledger {
    pub fn start(base: &Path, contract: &Contract<'_>) -> io::Result<Self> {
        let namespace = format!("{:x}", Sha256::digest(contract.workspace_root));
        let project = base.join(&namespace[..16]);
        let mut dir = DirBuilder::new();
        dir.mode(0o700);
        match dir.create(&project) {
            Ok(()) => {}
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(&project)?.is_dir() => {}
            Err(error) => return Err(error),
        }

        let job = project.join(contract.job_id);
        dir.create(&job)?;
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(job.join("ledger.jsonl"))?;
        let mut ledger = Self(file);
        ledger.append(
            contract.job_id,
            1,
            Payload::Job {
                contract,
                created_at: now(),
            },
        )?;
        File::open(job)?.sync_all()?;
        File::open(project)?.sync_all()?;
        File::open(base)?.sync_all()?;
        Ok(ledger)
    }

    pub fn finish(mut self, outcome: &Outcome<'_>) -> io::Result<()> {
        self.append(outcome.job_id, 2, Payload::Outcome { outcome })
    }

    fn append(&mut self, job_id: &str, seq: u8, payload: Payload<'_>) -> io::Result<()> {
        // serde_json's default map orders these schema-defined ASCII keys the same way as canonicalJson in TypeScript.
        let payload = serde_json::to_value(payload)?;
        let checksum = Sha256::digest(format!("{seq}\0{payload}"));
        let line = serde_json::json!({
            "schemaVersion": 1,
            "jobId": job_id,
            "seq": seq,
            "recordedAt": now(),
            "checksum": format!("sha256:{checksum:x}"),
            "payload": payload,
        });
        let start = self.0.stream_position()?;
        if let Err(error) = writeln!(self.0, "{line}").and_then(|()| self.0.sync_all()) {
            // Retract an unsuccessful append so a complete-looking success line cannot survive a failed flush.
            if let Err(rollback) = self.0.set_len(start).and_then(|()| self.0.sync_all()) {
                return Err(io::Error::other(format!(
                    "{error}; ledger rollback failed: {rollback}"
                )));
            }
            return Err(error);
        }
        Ok(())
    }
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
