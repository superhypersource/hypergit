//! hypergit_core — Clean-room Phase 2 Rust engine for superhypersource/hypergit
//! Licensed under AGPL-3.0-or-later.

pub mod diff;
pub mod graph;
pub mod secrets;

pub use diff::{parse_unified_diff, DiffStats};
pub use graph::{assign_lanes, CommitInput, GraphRow};
pub use secrets::{scan_text_for_secrets, shannon_entropy, SecretFinding, Severity};
