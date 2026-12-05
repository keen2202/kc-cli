use std::{io, path::Path};

use serde::Serialize;

use crate::{ledger::Ledger, workspace::Snapshot};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Contract<'a> {
    schema_version: u8,
    pub job_id: &'a str,
    session_id: &'a str,
    revision: u8,
    intent: &'static str,
    patch_expectation: &'static str,
    pub workspace_root: &'a str,
    baseline_id: &'a str,
    writable_paths: [(); 0],
    required_checks: [(); 0],
    source: &'static str,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    ScopeViolation,
    ExecutionError,
    ProviderError,
    Cancelled,
    Sigterm,
    PermissionDenied,
    EvidenceIoError,
    TaskSatisfied,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Succeeded,
    Unverified,
    Blocked,
    Failed,
    Cancelled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome<'a> {
    schema_version: u8,
    pub job_id: &'a str,
    session_id: &'a str,
    status: Status,
    stop_reason: StopReason,
    reasons: Vec<StopReason>,
    assurance: &'static str,
    workspace_digest: String,
    modified_files: Vec<String>,
    verification: [(); 0],
    evidence_complete: bool,
    usage_quality: &'static str,
    actual_cost_usd: Option<u64>,
    reserved_cost_usd: u64,
}

impl<'a> Outcome<'a> {
    pub fn new(job_id: &'a str, session_id: &'a str, reason: StopReason) -> Self {
        let mut result = Self {
            schema_version: 1,
            job_id,
            session_id,
            status: Status::Unverified,
            stop_reason: reason,
            reasons: Vec::new(),
            assurance: "none",
            workspace_digest: String::from("unobserved"),
            modified_files: Vec::new(),
            verification: [],
            evidence_complete: true,
            usage_quality: "unknown",
            actual_cost_usd: None,
            reserved_cost_usd: 0,
        };
        result.add_reason(reason);
        result
    }

    fn add_reason(&mut self, reason: StopReason) {
        if !self.reasons.contains(&reason) {
            self.reasons.push(reason);
        }
        // The v1 outcome preserves observation order and selects its primary reason separately.
        self.stop_reason = self.stop_reason.min(reason);
        self.evidence_complete = !self.reasons.contains(&StopReason::EvidenceIoError);
        self.status = match self.stop_reason {
            StopReason::ScopeViolation | StopReason::ExecutionError | StopReason::ProviderError => {
                Status::Failed
            }
            StopReason::Cancelled | StopReason::Sigterm => Status::Cancelled,
            StopReason::PermissionDenied => Status::Blocked,
            StopReason::EvidenceIoError => Status::Unverified,
            StopReason::TaskSatisfied => Status::Succeeded,
        };
        self.assurance = if self.status == Status::Succeeded {
            "contract_checks"
        } else {
            "none"
        };
    }

    fn persist(mut self, write: impl FnOnce(&Self) -> io::Result<()>) -> Self {
        if let Err(error) = write(&self) {
            eprintln!("could not persist outcome for {}: {error}", self.job_id);
            self.add_reason(StopReason::EvidenceIoError);
        }
        self
    }

    pub fn exit_code(&self) -> u8 {
        match (self.status, self.stop_reason) {
            (Status::Succeeded, _) => 0,
            (Status::Cancelled, StopReason::Sigterm) => 143,
            (Status::Cancelled, _) => 130,
            _ => 1,
        }
    }
}

pub struct Job<'a> {
    job_id: &'a str,
    session_id: &'a str,
    baseline: Snapshot,
    ledger: Ledger,
}

impl<'a> Job<'a> {
    pub fn start(
        job_id: &'a str,
        session_id: &'a str,
        workspace: &str,
        ledger_dir: &Path,
    ) -> io::Result<Self> {
        let baseline = Snapshot::capture(Path::new(workspace))?;
        let ledger = Ledger::start(
            ledger_dir,
            &Contract {
                schema_version: 1,
                job_id,
                session_id,
                revision: 1,
                intent: "inspect",
                patch_expectation: "must_not_change",
                workspace_root: workspace,
                baseline_id: &baseline.digest,
                writable_paths: [],
                required_checks: [],
                source: "inferred_restricted",
            },
        )?;
        Ok(Self {
            job_id,
            session_id,
            baseline,
            ledger,
        })
    }

    pub fn finish(self, workspace: &Path, reason: StopReason) -> Outcome<'a> {
        let mut outcome = Outcome::new(self.job_id, self.session_id, reason);
        match Snapshot::capture(workspace) {
            Ok(current) => {
                outcome.modified_files = self.baseline.changes(&current);
                outcome.workspace_digest = current.digest;
                if !outcome.modified_files.is_empty() {
                    outcome.add_reason(StopReason::ScopeViolation);
                }
            }
            Err(error) => {
                eprintln!("could not verify workspace for {}: {error}", self.job_id);
                outcome.add_reason(StopReason::EvidenceIoError);
            }
        }
        outcome.persist(|outcome| self.ledger.finish(outcome))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_outcome_write_demotes_success() {
        let outcome = Outcome::new("job", "session", StopReason::TaskSatisfied)
            .persist(|_| Err(io::Error::other("failed to flush")));
        assert_eq!(outcome.exit_code(), 1);
        assert!(!outcome.evidence_complete);
        assert!(outcome.stop_reason == StopReason::EvidenceIoError);
    }
}
