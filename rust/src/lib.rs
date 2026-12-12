//! hypergit_core — Clean-room Phase 2 Rust engine for superhypersource/hypergit
//! Licensed under AGPL-3.0-or-later.

pub mod diff;
pub mod graph;
#[cfg(not(test))]
pub mod napi_bridge;
pub mod secrets;

pub use diff::{
    compute_diff_stats, detect_language, parse_unified_diff, DiffFile, DiffFileStatus, DiffHunk,
    DiffLine, DiffLineType, DiffStats,
};
pub use graph::{assign_lanes, CommitInput, GraphEdge, GraphRow};
pub use secrets::{
    analyze_secret_risk, scan_line_for_secrets, scan_text_for_secrets, shannon_entropy,
    SecretFinding, SecretScanReport, Severity,
};
