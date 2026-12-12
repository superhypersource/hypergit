use napi::bindgen_prelude::{Either, Null};
use napi_derive::napi;

use crate::diff::{self, DiffFile, DiffFileStatus, DiffHunk, DiffLine, DiffLineType};
use crate::graph::{self, CommitInput};
use crate::secrets;

#[napi(object)]
pub struct JsDiffLine {
    #[napi(js_name = "type")]
    pub line_type: String,
    pub old_line: Either<u32, Null>,
    pub new_line: Either<u32, Null>,
    pub content: String,
}

#[napi(object)]
pub struct JsDiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<JsDiffLine>,
}

#[napi(object)]
pub struct JsDiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub language: String,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<JsDiffHunk>,
}

#[napi(object)]
pub struct JsCommitInput {
    pub sha: String,
    pub parents: Vec<String>,
}

#[napi(object)]
pub struct JsGraphEdge {
    pub from_sha: String,
    pub to_sha: String,
    pub from_lane: u32,
    pub to_lane: u32,
    pub to_row: u32,
    pub color_index: u32,
    pub is_merge: bool,
}

#[napi(object)]
pub struct JsGraphRow {
    pub sha: String,
    pub row: u32,
    pub lane: u32,
    pub max_lanes: u32,
    pub active_lanes: Vec<Either<String, Null>>,
    pub edges: Vec<JsGraphEdge>,
    pub color_index: u32,
}

#[napi(object)]
pub struct JsSecretFinding {
    pub id: String,
    pub rule_id: String,
    pub title: String,
    pub severity: String,
    pub file: String,
    pub line: u32,
    pub entropy: f64,
    pub redacted_preview: String,
    pub remediation: String,
    pub commit_sha: Option<String>,
}

#[napi(object)]
pub struct JsSecretScanReport {
    pub scanned_files: u32,
    pub scanned_lines: u32,
    pub passed: bool,
    pub critical_count: u32,
    pub high_count: u32,
    pub warn_count: u32,
    pub findings: Vec<JsSecretFinding>,
}

fn opt_u32_to_either(v: Option<u32>) -> Either<u32, Null> {
    match v {
        Some(n) => Either::A(n),
        None => Either::B(Null),
    }
}

fn either_to_opt_u32(v: Either<u32, Null>) -> Option<u32> {
    match v {
        Either::A(n) => Some(n),
        Either::B(_) => None,
    }
}

fn diff_file_to_js(file: DiffFile) -> JsDiffFile {
    JsDiffFile {
        path: file.path,
        old_path: file.old_path,
        status: file.status.as_str().to_string(),
        language: file.language,
        additions: file.additions,
        deletions: file.deletions,
        hunks: file
            .hunks
            .into_iter()
            .map(|h| JsDiffHunk {
                header: h.header,
                old_start: h.old_start,
                old_count: h.old_count,
                new_start: h.new_start,
                new_count: h.new_count,
                lines: h
                    .lines
                    .into_iter()
                    .map(|l| JsDiffLine {
                        line_type: l.line_type.as_str().to_string(),
                        old_line: opt_u32_to_either(l.old_line),
                        new_line: opt_u32_to_either(l.new_line),
                        content: l.content,
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn js_to_diff_file(file: JsDiffFile) -> DiffFile {
    let status = match file.status.as_str() {
        "added" => DiffFileStatus::Added,
        "deleted" => DiffFileStatus::Deleted,
        "renamed" => DiffFileStatus::Renamed,
        _ => DiffFileStatus::Modified,
    };
    DiffFile {
        path: file.path,
        old_path: file.old_path,
        status,
        language: file.language,
        additions: file.additions,
        deletions: file.deletions,
        hunks: file
            .hunks
            .into_iter()
            .map(|h| DiffHunk {
                header: h.header,
                old_start: h.old_start,
                old_count: h.old_count,
                new_start: h.new_start,
                new_count: h.new_count,
                lines: h
                    .lines
                    .into_iter()
                    .map(|l| DiffLine {
                        line_type: match l.line_type.as_str() {
                            "add" => DiffLineType::Add,
                            "del" => DiffLineType::Del,
                            _ => DiffLineType::Context,
                        },
                        old_line: either_to_opt_u32(l.old_line),
                        new_line: either_to_opt_u32(l.new_line),
                        content: l.content,
                    })
                    .collect(),
            })
            .collect(),
    }
}

#[napi]
pub fn backend_id() -> String {
    "phase2-rust".to_string()
}

#[napi]
pub fn parse_unified_diff(raw_diff: String) -> Vec<JsDiffFile> {
    diff::parse_unified_diff(&raw_diff)
        .into_iter()
        .map(diff_file_to_js)
        .collect()
}

#[napi]
pub fn assign_lanes(commits: Vec<JsCommitInput>) -> Vec<JsGraphRow> {
    let input: Vec<CommitInput> = commits
        .into_iter()
        .map(|c| CommitInput {
            sha: c.sha,
            parents: c.parents,
        })
        .collect();
    graph::assign_lanes(&input)
        .into_iter()
        .map(|r| JsGraphRow {
            sha: r.sha,
            row: r.row as u32,
            lane: r.lane as u32,
            max_lanes: r.max_lanes as u32,
            active_lanes: r
                .active_lanes
                .into_iter()
                .map(|slot| match slot {
                    Some(s) => Either::A(s),
                    None => Either::B(Null),
                })
                .collect(),
            edges: r
                .edges
                .into_iter()
                .map(|e| JsGraphEdge {
                    from_sha: e.from_sha,
                    to_sha: e.to_sha,
                    from_lane: e.from_lane as u32,
                    to_lane: e.to_lane as u32,
                    to_row: e.to_row as u32,
                    color_index: e.color_index as u32,
                    is_merge: e.is_merge,
                })
                .collect(),
            color_index: r.color_index as u32,
        })
        .collect()
}

#[napi]
pub fn analyze_secret_risk(
    files: Vec<JsDiffFile>,
    commit_sha: Option<String>,
    raw_snippet: Option<String>,
) -> JsSecretScanReport {
    let rust_files: Vec<DiffFile> = files.into_iter().map(js_to_diff_file).collect();
    let report = secrets::analyze_secret_risk(
        &rust_files,
        commit_sha.as_deref(),
        raw_snippet.as_deref(),
    );
    JsSecretScanReport {
        scanned_files: report.scanned_files as u32,
        scanned_lines: report.scanned_lines as u32,
        passed: report.passed,
        critical_count: report.critical_count as u32,
        high_count: report.high_count as u32,
        warn_count: report.warn_count as u32,
        findings: report
            .findings
            .into_iter()
            .map(|f| JsSecretFinding {
                id: f.id,
                rule_id: f.rule_id.to_string(),
                title: f.title.to_string(),
                severity: f.severity.as_str().to_string(),
                file: f.file,
                line: f.line as u32,
                entropy: f.entropy,
                redacted_preview: f.redacted_preview,
                remediation: f.remediation.to_string(),
                commit_sha: f.commit_sha,
            })
            .collect(),
    }
}

#[napi]
pub fn shannon_entropy(input: String) -> f64 {
    secrets::shannon_entropy(&input)
}
