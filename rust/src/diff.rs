/// Clean-room unified diff parser returning structured `DiffFile` records
/// matching `src/core/types.ts` and `src/core/engine.ts`.

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DiffStats {
    pub files_changed: usize,
    pub hunks: usize,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffLineType {
    Context,
    Add,
    Del,
}

impl DiffLineType {
    pub fn as_str(&self) -> &'static str {
        match self {
            DiffLineType::Context => "context",
            DiffLineType::Add => "add",
            DiffLineType::Del => "del",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffLine {
    pub line_type: DiffLineType,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffFileStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
}

impl DiffFileStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            DiffFileStatus::Modified => "modified",
            DiffFileStatus::Added => "added",
            DiffFileStatus::Deleted => "deleted",
            DiffFileStatus::Renamed => "renamed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: DiffFileStatus,
    pub language: String,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<DiffHunk>,
}

pub fn detect_language(file_path: &str) -> &'static str {
    let lower = file_path.to_ascii_lowercase();
    if lower.ends_with(".ts") || lower.ends_with(".tsx") {
        "typescript"
    } else if lower.ends_with(".rs") {
        "rust"
    } else if lower.ends_with(".css") {
        "css"
    } else if lower.ends_with(".json") {
        "json"
    } else if lower.ends_with(".md") {
        "markdown"
    } else if lower.ends_with(".svg") {
        "svg"
    } else if lower.ends_with(".yml") || lower.ends_with(".yaml") {
        "yaml"
    } else {
        "text"
    }
}

fn parse_diff_git_header(line: &str) -> (String, Option<String>) {
    if let Some(rest) = line.strip_prefix("diff --git a/") {
        if let Some(sep_idx) = rest.find(" b/") {
            let old_p = &rest[..sep_idx];
            let new_p = &rest[sep_idx + 3..];
            if !old_p.is_empty() && !new_p.is_empty() {
                let old_path = if old_p != new_p {
                    Some(old_p.to_string())
                } else {
                    None
                };
                return (new_p.to_string(), old_path);
            }
        }
    }
    let fallback = line
        .strip_prefix("diff --git ")
        .unwrap_or(line)
        .trim()
        .to_string();
    (fallback, None)
}

fn parse_u32_prefix(s: &str) -> Option<(u32, &str)> {
    let digits_len = s.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let val = s[..digits_len].parse::<u32>().ok()?;
    Some((val, &s[digits_len..]))
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32)> {
    let rest = line.strip_prefix("@@ -")?;
    let (old_start, rest) = parse_u32_prefix(rest)?;
    let (old_count, rest) = if let Some(after_comma) = rest.strip_prefix(',') {
        parse_u32_prefix(after_comma)?
    } else {
        (1, rest)
    };
    let rest = rest.strip_prefix(" +")?;
    let (new_start, rest) = parse_u32_prefix(rest)?;
    let (new_count, rest) = if let Some(after_comma) = rest.strip_prefix(',') {
        parse_u32_prefix(after_comma)?
    } else {
        (1, rest)
    };
    if !rest.starts_with(" @@") {
        return None;
    }
    Some((old_start, old_count, new_start, new_count))
}

pub fn parse_unified_diff(input: &str) -> Vec<DiffFile> {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut current_file: Option<DiffFile> = None;
    let mut old_line: u32 = 0;
    let mut new_line: u32 = 0;

    // Match JS `rawDiff.split(/\r?\n/)` behavior identically.
    for raw_line in input.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        if line.starts_with("diff --git ") {
            if let Some(file) = current_file.take() {
                files.push(file);
            }
            let (path, old_path) = parse_diff_git_header(line);
            let status = if old_path.is_some() {
                DiffFileStatus::Renamed
            } else {
                DiffFileStatus::Modified
            };
            let language = detect_language(&path).to_string();
            current_file = Some(DiffFile {
                path,
                old_path,
                status,
                language,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
            });
            continue;
        }

        let Some(file) = current_file.as_mut() else {
            continue;
        };

        if line.starts_with("new file mode") {
            file.status = DiffFileStatus::Added;
            continue;
        }
        if line.starts_with("deleted file mode") {
            file.status = DiffFileStatus::Deleted;
            continue;
        }
        if line.starts_with("--- ") || line.starts_with("+++ ") || line.starts_with("index ") {
            continue;
        }

        if let Some((old_start, old_count, new_start, new_count)) = parse_hunk_header(line) {
            old_line = old_start;
            new_line = new_start;
            file.hunks.push(DiffHunk {
                header: line.to_string(),
                old_start,
                old_count,
                new_start,
                new_count,
                lines: Vec::new(),
            });
            continue;
        }

        let Some(hunk) = file.hunks.last_mut() else {
            continue;
        };

        if let Some(rest) = line.strip_prefix('+') {
            hunk.lines.push(DiffLine {
                line_type: DiffLineType::Add,
                old_line: None,
                new_line: Some(new_line),
                content: rest.to_string(),
            });
            new_line += 1;
            file.additions += 1;
        } else if let Some(rest) = line.strip_prefix('-') {
            hunk.lines.push(DiffLine {
                line_type: DiffLineType::Del,
                old_line: Some(old_line),
                new_line: None,
                content: rest.to_string(),
            });
            old_line += 1;
            file.deletions += 1;
        } else if line.starts_with(' ') || line.is_empty() {
            let content = line.strip_prefix(' ').unwrap_or(line).to_string();
            hunk.lines.push(DiffLine {
                line_type: DiffLineType::Context,
                old_line: Some(old_line),
                new_line: Some(new_line),
                content,
            });
            old_line += 1;
            new_line += 1;
        }
    }

    if let Some(file) = current_file {
        files.push(file);
    }

    files
}

pub fn compute_diff_stats(files: &[DiffFile]) -> DiffStats {
    let mut stats = DiffStats {
        files_changed: files.len(),
        ..DiffStats::default()
    };
    for file in files {
        stats.hunks += file.hunks.len();
        stats.additions += file.additions as usize;
        stats.deletions += file.deletions as usize;
    }
    stats
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_diff_files_hunks_and_lines() {
        let sample = "\
diff --git a/src/main.ts b/src/main.ts
--- a/src/main.ts
+++ b/src/main.ts
@@ -1,2 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;";
        let files = parse_unified_diff(sample);
        assert_eq!(files.len(), 1);
        let f = &files[0];
        assert_eq!(f.path, "src/main.ts");
        assert_eq!(f.old_path, None);
        assert_eq!(f.status, DiffFileStatus::Modified);
        assert_eq!(f.language, "typescript");
        assert_eq!(f.additions, 2);
        assert_eq!(f.deletions, 1);
        assert_eq!(f.hunks.len(), 1);
        let h = &f.hunks[0];
        assert_eq!(h.old_start, 1);
        assert_eq!(h.old_count, 2);
        assert_eq!(h.new_start, 1);
        assert_eq!(h.new_count, 3);
        assert_eq!(h.lines.len(), 4);
        assert_eq!(h.lines[0].line_type, DiffLineType::Context);
        assert_eq!(h.lines[0].old_line, Some(1));
        assert_eq!(h.lines[0].new_line, Some(1));
        assert_eq!(h.lines[1].line_type, DiffLineType::Del);
        assert_eq!(h.lines[1].old_line, Some(2));
        assert_eq!(h.lines[1].new_line, None);
        assert_eq!(h.lines[2].line_type, DiffLineType::Add);
        assert_eq!(h.lines[2].old_line, None);
        assert_eq!(h.lines[2].new_line, Some(2));

        let stats = compute_diff_stats(&files);
        assert_eq!(stats.files_changed, 1);
        assert_eq!(stats.hunks, 1);
        assert_eq!(stats.additions, 2);
        assert_eq!(stats.deletions, 1);
    }

    #[test]
    fn detects_added_deleted_and_renamed_files() {
        let sample = "\
diff --git a/old.rs b/new.rs
@@ -1 +1 @@
-old
+new
diff --git a/added.json b/added.json
new file mode 100644
@@ -0,0 +1 @@
+{}
diff --git a/removed.md b/removed.md
deleted file mode 100644
@@ -1 +0,0 @@
-# bye";
        let files = parse_unified_diff(sample);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].status, DiffFileStatus::Renamed);
        assert_eq!(files[0].old_path.as_deref(), Some("old.rs"));
        assert_eq!(files[0].language, "rust");
        assert_eq!(files[1].status, DiffFileStatus::Added);
        assert_eq!(files[1].language, "json");
        assert_eq!(files[2].status, DiffFileStatus::Deleted);
        assert_eq!(files[2].language, "markdown");
    }
}
