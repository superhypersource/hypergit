/// Clean-room unified diff statistics and hunk line counter.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DiffStats {
    pub files_changed: usize,
    pub hunks: usize,
    pub additions: usize,
    pub deletions: usize,
}

pub fn parse_unified_diff(input: &str) -> DiffStats {
    let mut stats = DiffStats::default();
    let mut in_hunk = false;

    for line in input.lines() {
        if line.starts_with("diff --git ") {
            stats.files_changed += 1;
            in_hunk = false;
        } else if line.starts_with("@@ ") {
            stats.hunks += 1;
            in_hunk = true;
        } else if in_hunk {
            if line.starts_with('+') && !line.starts_with("+++") {
                stats.additions += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                stats.deletions += 1;
            }
        }
    }

    stats
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_diff_hunks_and_lines() {
        let sample = "\
diff --git a/src/main.ts b/src/main.ts
--- a/src/main.ts
+++ b/src/main.ts
@@ -1,2 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
";
        let stats = parse_unified_diff(sample);
        assert_eq!(stats.files_changed, 1);
        assert_eq!(stats.hunks, 1);
        assert_eq!(stats.additions, 2);
        assert_eq!(stats.deletions, 1);
    }
}
