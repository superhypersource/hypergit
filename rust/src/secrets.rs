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

pub fn scan_text_for_secrets(text: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    let prefixes = [
        ("HYP-SEC-001", "ghp_", Severity::Critical),
        ("HYP-SEC-002", "AKIA", Severity::Critical),
        ("HYP-SEC-003", "sk_live_", Severity::Critical),
        ("HYP-SEC-004", "AIza", Severity::High),
    ];

    for (idx, line) in text.lines().enumerate() {
        let line_no = idx + 1;
        if line.contains("BEGIN PRIVATE KEY") || line.contains("BEGIN RSA PRIVATE KEY") {
            findings.push(SecretFinding {
                rule_id: "HYP-SEC-005",
                line: line_no,
                severity: Severity::Critical,
                entropy: shannon_entropy(line),
                redacted: "-----BEGIN **** KEY-----".into(),
            });
            continue;
        }

        for token in line.split(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '=') {
            if token.len() < 16 {
                continue;
            }
            if let Some(&(rule_id, _, severity)) =
                prefixes.iter().find(|&&(_, prefix, _)| token.starts_with(prefix))
            {
                findings.push(SecretFinding {
                    rule_id,
                    line: line_no,
                    severity,
                    entropy: shannon_entropy(token),
                    redacted: redact_token(token),
                });
            }
        }
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_prefixed_secret_tokens() {
        let fake_token = ["ghp_", "9912AbCdEfGhIjKlMnOpQrSt"].concat();
        let line = format!("const token = \"{fake_token}\";");
        let hits = scan_text_for_secrets(&line);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].rule_id, "HYP-SEC-001");
        assert!(hits[0].redacted.contains("****"));
    }
}
