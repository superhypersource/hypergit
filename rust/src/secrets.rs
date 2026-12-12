use std::collections::HashMap;

use crate::diff::{DiffFile, DiffLineType};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Critical,
    High,
    Warn,
}

impl Severity {
    pub fn as_str(&self) -> &'static str {
        match self {
            Severity::Critical => "CRITICAL",
            Severity::High => "HIGH",
            Severity::Warn => "WARN",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SecretFinding {
    pub id: String,
    pub rule_id: &'static str,
    pub title: &'static str,
    pub severity: Severity,
    pub file: String,
    pub line: usize,
    pub entropy: f64,
    pub redacted_preview: String,
    pub remediation: &'static str,
    pub commit_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SecretScanReport {
    pub scanned_files: usize,
    pub scanned_lines: usize,
    pub passed: bool,
    pub critical_count: usize,
    pub high_count: usize,
    pub warn_count: usize,
    pub findings: Vec<SecretFinding>,
}

struct RuleMeta {
    rule_id: &'static str,
    title: &'static str,
    severity: Severity,
    remediation: &'static str,
}

const RULE_GITHUB: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-001",
    title: "GitHub Personal Access Token",
    severity: Severity::Critical,
    remediation: "Revoke token in GitHub Settings and load via process.env.GITHUB_TOKEN.",
};

const RULE_AWS: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-002",
    title: "AWS Access Key Identifier",
    severity: Severity::Critical,
    remediation: "Rotate IAM credentials immediately and use short-lived OIDC/STS roles.",
};

const RULE_STRIPE: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-003",
    title: "Live API Secret Key",
    severity: Severity::Critical,
    remediation: "Remove hardcoded live key from diff and store in local encrypted vault.",
};

const RULE_GOOGLE: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-004",
    title: "Google / Gemini API Key Pattern",
    severity: Severity::High,
    remediation: "Move API key to runtime environment variable and restrict key scope.",
};

const RULE_PEM: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-005",
    title: "PEM Private Key Material",
    severity: Severity::Critical,
    remediation: "Never commit private key material; use ssh-agent or external KMS.",
};

const RULE_ENTROPY: RuleMeta = RuleMeta {
    rule_id: "HYP-SEC-006",
    title: "High-Entropy Credential Assignment",
    severity: Severity::Warn,
    remediation: "Replace literal credential with env placeholder (e.g. ${HYPERGIT_TOKEN}).",
};

pub fn shannon_entropy(input: &str) -> f64 {
    if input.is_empty() {
        return 0.0;
    }
    let mut counts: HashMap<char, usize> = HashMap::new();
    let mut total = 0usize;
    for ch in input.chars() {
        *counts.entry(ch).or_insert(0) += 1;
        total += 1;
    }
    let len = total as f64;
    let raw = counts.values().fold(0.0, |acc, &count| {
        let p = (count as f64) / len;
        acc - p * p.log2()
    });
    let rounded = (raw * 100.0).round() / 100.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn redact_token(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}****{tail}")
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_ignored_candidate(candidate: &str) -> bool {
    candidate.contains("****")
        || candidate.contains("EXAMPLE")
        || candidate.contains("PLACEHOLDER")
}

fn has_left_word_boundary(bytes: &[u8], pos: usize) -> bool {
    pos == 0 || !is_word_byte(bytes[pos - 1])
}

fn has_right_word_boundary(bytes: &[u8], end: usize) -> bool {
    end >= bytes.len() || !is_word_byte(bytes[end])
}

fn push_finding(
    hits: &mut Vec<SecretFinding>,
    meta: &RuleMeta,
    file: &str,
    line_no: usize,
    candidate: &str,
    entropy: f64,
    commit_sha: Option<&str>,
) {
    let idx = hits.len();
    hits.push(SecretFinding {
        id: format!("{}-{}-{}-{}", meta.rule_id, file, line_no, idx),
        rule_id: meta.rule_id,
        title: meta.title,
        severity: meta.severity,
        file: file.to_string(),
        line: line_no,
        entropy,
        redacted_preview: redact_token(candidate),
        remediation: meta.remediation,
        commit_sha: commit_sha.map(|s| s.to_string()),
    });
}

fn scan_github_tokens(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if bytes[i] == b'g'
            && bytes[i + 1] == b'h'
            && matches!(bytes[i + 2], b'p' | b'o' | b'u' | b's' | b'r')
            && bytes[i + 3] == b'_'
            && has_left_word_boundary(bytes, i)
        {
            let mut end = i + 4;
            while end < bytes.len() && is_word_byte(bytes[end]) {
                end += 1;
            }
            if end - (i + 4) >= 16 && has_right_word_boundary(bytes, end) {
                let token = &line[i..end];
                if !is_ignored_candidate(token) {
                    push_finding(
                        hits,
                        &RULE_GITHUB,
                        file,
                        line_no,
                        token,
                        shannon_entropy(token),
                        commit_sha,
                    );
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_aws_keys(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 20 <= bytes.len() {
        if &bytes[i..i + 4] == b"AKIA" && has_left_word_boundary(bytes, i) {
            let end = i + 20;
            let valid_suffix = bytes[i + 4..end]
                .iter()
                .all(|&b| b.is_ascii_digit() || b.is_ascii_uppercase());
            if valid_suffix && has_right_word_boundary(bytes, end) {
                let token = &line[i..end];
                if !is_ignored_candidate(token) {
                    push_finding(
                        hits,
                        &RULE_AWS,
                        file,
                        line_no,
                        token,
                        shannon_entropy(token),
                        commit_sha,
                    );
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_stripe_live_keys(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    let bytes = line.as_bytes();
    let prefix = b"sk_live_";
    let mut i = 0;
    while i + prefix.len() < bytes.len() {
        if bytes[i..].starts_with(prefix) && has_left_word_boundary(bytes, i) {
            let mut end = i + prefix.len();
            while end < bytes.len() && bytes[end].is_ascii_alphanumeric() {
                end += 1;
            }
            if end - (i + prefix.len()) >= 16 && has_right_word_boundary(bytes, end) {
                let token = &line[i..end];
                if !is_ignored_candidate(token) {
                    push_finding(
                        hits,
                        &RULE_STRIPE,
                        file,
                        line_no,
                        token,
                        shannon_entropy(token),
                        commit_sha,
                    );
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_google_api_keys(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    let bytes = line.as_bytes();
    let prefix = b"AIza";
    let mut i = 0;
    while i + prefix.len() < bytes.len() {
        if bytes[i..].starts_with(prefix) && has_left_word_boundary(bytes, i) {
            let mut end = i + prefix.len();
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'-' || bytes[end] == b'_')
            {
                end += 1;
            }
            // Trim trailing '-' if needed to satisfy word boundary parity with JS \b.
            while end > i + prefix.len() && !is_word_byte(bytes[end - 1]) {
                end -= 1;
            }
            if end - (i + prefix.len()) >= 20 && has_right_word_boundary(bytes, end) {
                let token = &line[i..end];
                if !is_ignored_candidate(token) {
                    push_finding(
                        hits,
                        &RULE_GOOGLE,
                        file,
                        line_no,
                        token,
                        shannon_entropy(token),
                        commit_sha,
                    );
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_pem_private_keys(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    const HEADERS: [&str; 4] = [
        concat!("-----BEGIN ", "PRIVATE KEY-----"),
        concat!("-----BEGIN ", "RSA PRIVATE KEY-----"),
        concat!("-----BEGIN ", "EC PRIVATE KEY-----"),
        concat!("-----BEGIN ", "OPENSSH PRIVATE KEY-----"),
    ];

    let mut pos = 0;
    while pos < line.len() {
        let mut next_match: Option<(usize, &str)> = None;
        for &header in &HEADERS {
            if let Some(rel) = line[pos..].find(header) {
                let abs = pos + rel;
                if next_match.is_none_or(|(best, _)| abs < best) {
                    next_match = Some((abs, header));
                }
            }
        }
        let Some((match_start, header)) = next_match else {
            break;
        };
        if !is_ignored_candidate(header) {
            push_finding(
                hits,
                &RULE_PEM,
                file,
                line_no,
                header,
                shannon_entropy(header),
                commit_sha,
            );
        }
        pos = match_start + header.len();
    }
}

fn scan_high_entropy_assignments(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
    hits: &mut Vec<SecretFinding>,
) {
    const KEYWORDS: [&[u8]; 5] = [b"AUTH_TOKEN", b"API_KEY", b"SECRET", b"TOKEN", b"PASSWORD"];
    let bytes = line.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let matched_kw = KEYWORDS.iter().find(|&&kw| {
            i + kw.len() <= bytes.len()
                && bytes[i..i + kw.len()]
                    .iter()
                    .zip(kw.iter())
                    .all(|(a, b)| a.to_ascii_uppercase() == *b)
        });

        let Some(&kw) = matched_kw else {
            i += 1;
            continue;
        };

        let mut j = i + kw.len();
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || (bytes[j] != b':' && bytes[j] != b'=') {
            i += 1;
            continue;
        }
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || (bytes[j] != b'"' && bytes[j] != b'\'') {
            i += 1;
            continue;
        }
        let val_start = j + 1;
        let mut val_end = val_start;
        while val_end < bytes.len()
            && (bytes[val_end].is_ascii_alphanumeric()
                || matches!(bytes[val_end], b'+' | b'/' | b'_' | b'=' | b'-'))
        {
            val_end += 1;
        }
        if val_end - val_start >= 20
            && val_end < bytes.len()
            && (bytes[val_end] == b'"' || bytes[val_end] == b'\'')
        {
            let candidate = &line[val_start..val_end];
            let entropy = shannon_entropy(candidate);
            if entropy >= 3.4 && !is_ignored_candidate(candidate) {
                push_finding(
                    hits,
                    &RULE_ENTROPY,
                    file,
                    line_no,
                    candidate,
                    entropy,
                    commit_sha,
                );
            }
            i = val_end + 1;
            continue;
        }

        i += 1;
    }
}

pub fn scan_line_for_secrets(
    line: &str,
    file: &str,
    line_no: usize,
    commit_sha: Option<&str>,
) -> Vec<SecretFinding> {
    let mut hits = Vec::new();
    scan_github_tokens(line, file, line_no, commit_sha, &mut hits);
    scan_aws_keys(line, file, line_no, commit_sha, &mut hits);
    scan_stripe_live_keys(line, file, line_no, commit_sha, &mut hits);
    scan_google_api_keys(line, file, line_no, commit_sha, &mut hits);
    scan_pem_private_keys(line, file, line_no, commit_sha, &mut hits);
    scan_high_entropy_assignments(line, file, line_no, commit_sha, &mut hits);
    hits
}

pub fn scan_text_for_secrets(text: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for (idx, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        findings.extend(scan_line_for_secrets(
            line,
            "<interactive-snippet>",
            idx + 1,
            None,
        ));
    }
    findings
}

pub fn analyze_secret_risk(
    files: &[DiffFile],
    commit_sha: Option<&str>,
    raw_snippet: Option<&str>,
) -> SecretScanReport {
    let mut findings = Vec::new();
    let mut scanned_lines = 0usize;

    let snippet = raw_snippet.filter(|s| !s.is_empty());
    if let Some(raw) = snippet {
        for (idx, raw_line) in raw.split('\n').enumerate() {
            let content = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            scanned_lines += 1;
            findings.extend(scan_line_for_secrets(
                content,
                "<interactive-snippet>",
                idx + 1,
                None,
            ));
        }
    } else {
        for file in files {
            for hunk in &file.hunks {
                for line in &hunk.lines {
                    if line.line_type == DiffLineType::Del {
                        continue;
                    }
                    scanned_lines += 1;
                    let line_no = line.new_line.or(line.old_line).unwrap_or(1) as usize;
                    findings.extend(scan_line_for_secrets(
                        &line.content,
                        &file.path,
                        line_no,
                        commit_sha,
                    ));
                }
            }
        }
    }

    let critical_count = findings
        .iter()
        .filter(|f| f.severity == Severity::Critical)
        .count();
    let high_count = findings
        .iter()
        .filter(|f| f.severity == Severity::High)
        .count();
    let warn_count = findings
        .iter()
        .filter(|f| f.severity == Severity::Warn)
        .count();

    SecretScanReport {
        scanned_files: if snippet.is_some() { 1 } else { files.len() },
        scanned_lines,
        passed: critical_count == 0 && high_count == 0,
        critical_count,
        high_count,
        warn_count,
        findings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct SharedVector {
        id: String,
        input: String,
        expected: Vec<(String, String)>,
    }

    fn parse_json_string(bytes: &[u8], idx: &mut usize) -> String {
        assert_eq!(bytes[*idx], b'"');
        *idx += 1;
        let mut out = String::new();
        while *idx < bytes.len() {
            let b = bytes[*idx];
            *idx += 1;
            if b == b'"' {
                break;
            }
            if b == b'\\' {
                let esc = bytes[*idx];
                *idx += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    other => out.push(other as char),
                }
            } else {
                out.push(b as char);
            }
        }
        out
    }

    fn skip_ws(bytes: &[u8], idx: &mut usize) {
        while *idx < bytes.len() && bytes[*idx].is_ascii_whitespace() {
            *idx += 1;
        }
    }

    fn load_shared_vectors() -> Vec<SharedVector> {
        let raw = include_str!("../../test-vectors/secret-scanner-vectors.json");
        let bytes = raw.as_bytes();
        let mut idx = 0;
        let mut vectors = Vec::new();

        skip_ws(bytes, &mut idx);
        assert_eq!(bytes[idx], b'[');
        idx += 1;

        loop {
            skip_ws(bytes, &mut idx);
            if bytes[idx] == b']' {
                break;
            }
            if bytes[idx] == b',' {
                idx += 1;
                continue;
            }
            assert_eq!(bytes[idx], b'{');
            idx += 1;

            let mut id = String::new();
            let mut input = String::new();
            let mut expected = Vec::new();

            loop {
                skip_ws(bytes, &mut idx);
                if bytes[idx] == b'}' {
                    idx += 1;
                    break;
                }
                if bytes[idx] == b',' {
                    idx += 1;
                    continue;
                }
                let key = parse_json_string(bytes, &mut idx);
                skip_ws(bytes, &mut idx);
                assert_eq!(bytes[idx], b':');
                idx += 1;
                skip_ws(bytes, &mut idx);

                match key.as_str() {
                    "id" => {
                        id = parse_json_string(bytes, &mut idx);
                    }
                    "parts" => {
                        assert_eq!(bytes[idx], b'[');
                        idx += 1;
                        loop {
                            skip_ws(bytes, &mut idx);
                            if bytes[idx] == b']' {
                                idx += 1;
                                break;
                            }
                            if bytes[idx] == b',' {
                                idx += 1;
                                continue;
                            }
                            input.push_str(&parse_json_string(bytes, &mut idx));
                        }
                    }
                    "expected" => {
                        assert_eq!(bytes[idx], b'[');
                        idx += 1;
                        loop {
                            skip_ws(bytes, &mut idx);
                            if bytes[idx] == b']' {
                                idx += 1;
                                break;
                            }
                            if bytes[idx] == b',' {
                                idx += 1;
                                continue;
                            }
                            assert_eq!(bytes[idx], b'{');
                            idx += 1;
                            let mut rule_id = String::new();
                            let mut severity = String::new();
                            loop {
                                skip_ws(bytes, &mut idx);
                                if bytes[idx] == b'}' {
                                    idx += 1;
                                    break;
                                }
                                if bytes[idx] == b',' {
                                    idx += 1;
                                    continue;
                                }
                                let ek = parse_json_string(bytes, &mut idx);
                                skip_ws(bytes, &mut idx);
                                assert_eq!(bytes[idx], b':');
                                idx += 1;
                                skip_ws(bytes, &mut idx);
                                let ev = parse_json_string(bytes, &mut idx);
                                if ek == "ruleId" {
                                    rule_id = ev;
                                } else if ek == "severity" {
                                    severity = ev;
                                }
                            }
                            expected.push((rule_id, severity));
                        }
                    }
                    other => panic!("unexpected vector key: {other}"),
                }
            }

            vectors.push(SharedVector {
                id,
                input,
                expected,
            });
        }

        vectors
    }

    #[test]
    fn detects_prefixed_secret_tokens_with_full_metadata() {
        let fake_token = ["ghp_", "9912AbCdEfGhIjKlMnOpQrSt"].concat();
        let line = format!("const token = \"{fake_token}\";");
        let hits = scan_line_for_secrets(&line, "src/auth.ts", 42, Some("abc1234"));
        assert!(hits.iter().any(|h| h.rule_id == "HYP-SEC-001"));
        assert_eq!(hits[0].id, "HYP-SEC-001-src/auth.ts-42-0");
        assert_eq!(hits[0].title, "GitHub Personal Access Token");
        assert_eq!(hits[0].file, "src/auth.ts");
        assert_eq!(hits[0].line, 42);
        assert_eq!(hits[0].commit_sha.as_deref(), Some("abc1234"));
        assert!(hits[0].redacted_preview.contains("****"));
        assert!(!hits[0].remediation.is_empty());
    }

    #[test]
    fn detects_all_github_token_prefixes_and_delimiters() {
        for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            let token = [prefix, "9912AbCdEfGhIjKlMnOpQrSt"].concat();
            for sample in [
                format!("token:{token}"),
                format!("https://{token}@github.com/superhypersource/hypergit.git"),
                format!("https://api.example.com/{token}/status"),
            ] {
                let hits = scan_text_for_secrets(&sample);
                assert_eq!(
                    hits.len(),
                    1,
                    "expected 1 finding for prefix {prefix} in sample {sample}"
                );
                assert_eq!(hits[0].rule_id, "HYP-SEC-001");
                assert_eq!(hits[0].severity, Severity::Critical);
                assert!(hits[0].redacted_preview.contains("****"));
            }
        }
    }

    #[test]
    fn detects_ec_and_openssh_private_keys() {
        for header in [
            ["-----BEGIN ", "PRIVATE KEY-----"].concat(),
            ["-----BEGIN ", "RSA PRIVATE KEY-----"].concat(),
            ["-----BEGIN ", "EC PRIVATE KEY-----"].concat(),
            ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].concat(),
        ] {
            let hits = scan_text_for_secrets(&header);
            assert_eq!(hits.len(), 1, "expected 1 finding for header {header}");
            assert_eq!(hits[0].rule_id, "HYP-SEC-005");
            assert_eq!(hits[0].severity, Severity::Critical);
            assert!(hits[0].redacted_preview.contains("****"));
        }
    }

    #[test]
    fn matches_shared_secret_scanner_vectors() {
        let vectors = load_shared_vectors();
        assert!(!vectors.is_empty(), "shared vectors should not be empty");

        for vector in vectors {
            let report = analyze_secret_risk(&[], None, Some(&vector.input));
            let actual: Vec<(String, String)> = report
                .findings
                .iter()
                .map(|h| (h.rule_id.to_string(), h.severity.as_str().to_string()))
                .collect();
            assert_eq!(
                actual, vector.expected,
                "shared vector '{}' mismatch",
                vector.id
            );
            for hit in &report.findings {
                assert!(
                    hit.redacted_preview.contains("****"),
                    "finding in '{}' must be redacted",
                    vector.id
                );
                assert!(!hit.id.is_empty());
                assert!(!hit.title.is_empty());
                assert!(!hit.remediation.is_empty());
            }
            let has_blocking = vector
                .expected
                .iter()
                .any(|(_, sev)| sev == "CRITICAL" || sev == "HIGH");
            assert_eq!(report.passed, !has_blocking);
        }
    }
}
