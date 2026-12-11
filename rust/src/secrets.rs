use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Critical,
    High,
    Warn,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SecretFinding {
    pub rule_id: &'static str,
    pub line: usize,
    pub severity: Severity,
    pub entropy: f64,
    pub redacted: String,
}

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
    counts.values().fold(0.0, |acc, &count| {
        let p = (count as f64) / len;
        acc - p * p.log2()
    })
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
    candidate.contains("****") || candidate.contains("EXAMPLE") || candidate.contains("PLACEHOLDER")
}

fn has_left_word_boundary(bytes: &[u8], pos: usize) -> bool {
    pos == 0 || !is_word_byte(bytes[pos - 1])
}

fn has_right_word_boundary(bytes: &[u8], end: usize) -> bool {
    end >= bytes.len() || !is_word_byte(bytes[end])
}

fn scan_github_tokens(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
                    findings.push(SecretFinding {
                        rule_id: "HYP-SEC-001",
                        line: line_no,
                        severity: Severity::Critical,
                        entropy: shannon_entropy(token),
                        redacted: redact_token(token),
                    });
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_aws_keys(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
                    findings.push(SecretFinding {
                        rule_id: "HYP-SEC-002",
                        line: line_no,
                        severity: Severity::Critical,
                        entropy: shannon_entropy(token),
                        redacted: redact_token(token),
                    });
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_stripe_live_keys(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
                    findings.push(SecretFinding {
                        rule_id: "HYP-SEC-003",
                        line: line_no,
                        severity: Severity::Critical,
                        entropy: shannon_entropy(token),
                        redacted: redact_token(token),
                    });
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_google_api_keys(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
                    findings.push(SecretFinding {
                        rule_id: "HYP-SEC-004",
                        line: line_no,
                        severity: Severity::High,
                        entropy: shannon_entropy(token),
                        redacted: redact_token(token),
                    });
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_pem_private_keys(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
            findings.push(SecretFinding {
                rule_id: "HYP-SEC-005",
                line: line_no,
                severity: Severity::Critical,
                entropy: shannon_entropy(header),
                redacted: "-----BEGIN **** KEY-----".into(),
            });
        }
        pos = match_start + header.len();
    }
}

fn scan_high_entropy_assignments(line: &str, line_no: usize, findings: &mut Vec<SecretFinding>) {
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
            let rounded_entropy = (entropy * 100.0).round() / 100.0;
            if rounded_entropy >= 3.4 && !is_ignored_candidate(candidate) {
                findings.push(SecretFinding {
                    rule_id: "HYP-SEC-006",
                    line: line_no,
                    severity: Severity::Warn,
                    entropy,
                    redacted: redact_token(candidate),
                });
            }
            i = val_end + 1;
            continue;
        }

        i += 1;
    }
}

pub fn scan_text_for_secrets(text: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();

    for (idx, line) in text.lines().enumerate() {
        let line_no = idx + 1;
        scan_github_tokens(line, line_no, &mut findings);
        scan_aws_keys(line, line_no, &mut findings);
        scan_stripe_live_keys(line, line_no, &mut findings);
        scan_google_api_keys(line, line_no, &mut findings);
        scan_pem_private_keys(line, line_no, &mut findings);
        scan_high_entropy_assignments(line, line_no, &mut findings);
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn severity_label(s: Severity) -> &'static str {
        match s {
            Severity::Critical => "CRITICAL",
            Severity::High => "HIGH",
            Severity::Warn => "WARN",
        }
    }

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
    fn detects_prefixed_secret_tokens() {
        let fake_token = ["ghp_", "9912AbCdEfGhIjKlMnOpQrSt"].concat();
        let line = format!("const token = \"{fake_token}\";");
        let hits = scan_text_for_secrets(&line);
        assert!(hits.iter().any(|h| h.rule_id == "HYP-SEC-001"));
        assert!(hits[0].redacted.contains("****"));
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
                assert!(hits[0].redacted.contains("****"));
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
            assert!(hits[0].redacted.contains("****"));
        }
    }

    #[test]
    fn matches_shared_secret_scanner_vectors() {
        let vectors = load_shared_vectors();
        assert!(!vectors.is_empty(), "shared vectors should not be empty");

        for vector in vectors {
            let hits = scan_text_for_secrets(&vector.input);
            let actual: Vec<(String, String)> = hits
                .iter()
                .map(|h| {
                    (
                        h.rule_id.to_string(),
                        severity_label(h.severity).to_string(),
                    )
                })
                .collect();
            assert_eq!(
                actual, vector.expected,
                "shared vector '{}' mismatch",
                vector.id
            );
            for hit in &hits {
                assert!(
                    hit.redacted.contains("****"),
                    "finding in '{}' must be redacted",
                    vector.id
                );
            }
        }
    }
}
