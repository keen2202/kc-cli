use std::{io, net::IpAddr, time::Duration};

use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use reqwest::{Client, Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize)]
pub struct Message {
    role: &'static str,
    content: String,
}

impl Message {
    pub fn user(content: String) -> Self {
        Self {
            role: "user",
            content,
        }
    }

    pub fn assistant(content: String) -> Self {
        Self {
            role: "assistant",
            content,
        }
    }
}

pub enum StreamError {
    Provider(String),
    ToolRequested,
    Output(io::Error),
}

#[derive(Deserialize)]
struct Chunk {
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
struct Choice {
    delta: Delta,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct Delta {
    content: Option<String>,
    tool_calls: Option<Vec<Value>>,
    function_call: Option<Value>,
}

pub struct Provider {
    client: Client,
    endpoint: Url,
    model: String,
    api_key: String,
}

impl Provider {
    pub fn new(
        mut url: Url,
        model: String,
        api_key: String,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let host = url
            .host_str()
            .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok());
        if url.scheme() != "http"
            || !host.is_some_and(|ip| ip.is_loopback())
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(
                "KC_API_BASE_URL must be an HTTP URL for a literal loopback address".into(),
            );
        }
        let base = url.path().trim_end_matches('/');
        let suffix = if base.ends_with("/v1") {
            "/chat/completions"
        } else {
            "/v1/chat/completions"
        };
        let path = format!("{base}{suffix}");
        url.set_path(&path);
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            client,
            endpoint: url,
            model,
            api_key,
        })
    }

    pub async fn stream(
        &self,
        messages: &[Message],
        mut emit_text: impl FnMut(&str) -> io::Result<()>,
    ) -> Result<String, StreamError> {
        let response = self
            .client
            .post(self.endpoint.clone())
            .bearer_auth(&self.api_key)
            .header("accept", "text/event-stream")
            .json(&json!({
                "model": self.model,
                "messages": messages,
                "stream": true,
                "stream_options": { "include_usage": true },
            }))
            .send()
            .await
            .map_err(provider_error)?;
        if !response.status().is_success() {
            return Err(provider_error(format!(
                "HTTP {}",
                response.status().as_u16()
            )));
        }

        let mut events = response.bytes_stream().eventsource();
        let mut output = String::new();
        let mut stopped = false;
        while let Some(event) = events.next().await {
            let event = event.map_err(provider_error)?;
            if event.data == "[DONE]" {
                return if stopped && !output.is_empty() {
                    Ok(output)
                } else {
                    Err(provider_error("stream did not complete a text response"))
                };
            }
            let chunk: Chunk = serde_json::from_str(&event.data).map_err(provider_error)?;
            for choice in chunk.choices {
                if choice
                    .delta
                    .tool_calls
                    .is_some_and(|calls| !calls.is_empty())
                    || choice.delta.function_call.is_some()
                    || matches!(
                        choice.finish_reason.as_deref(),
                        Some("tool_calls" | "function_call")
                    )
                {
                    return Err(StreamError::ToolRequested);
                }
                if let Some(text) = choice.delta.content.filter(|text| !text.is_empty()) {
                    emit_text(&text).map_err(StreamError::Output)?;
                    output.push_str(&text);
                }
                match choice.finish_reason.as_deref() {
                    Some("stop") => stopped = true,
                    Some(reason) => {
                        return Err(provider_error(format!("unexpected finish reason {reason}")));
                    }
                    None => {}
                }
            }
        }
        Err(provider_error("stream closed before [DONE]"))
    }
}

fn provider_error(message: impl std::fmt::Display) -> StreamError {
    StreamError::Provider(message.to_string())
}
