/// Deterministic topological DAG lane allocator for commit graphs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInput {
    pub sha: String,
    pub parents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphRow {
    pub sha: String,
    pub lane: usize,
    pub active_lanes: usize,
}

pub fn assign_lanes(commits: &[CommitInput]) -> Vec<GraphRow> {
    let mut active_tips: Vec<Option<String>> = Vec::new();
    let mut rows = Vec::with_capacity(commits.len());

    for commit in commits {
        let lane = match active_tips
            .iter()
            .position(|slot| slot.as_deref() == Some(commit.sha.as_str()))
        {
            Some(idx) => idx,
            None => {
                if let Some(empty) = active_tips.iter().position(|slot| slot.is_none()) {
                    active_tips[empty] = Some(commit.sha.clone());
                    empty
                } else {
                    active_tips.push(Some(commit.sha.clone()));
                    active_tips.len() - 1
                }
            }
        };

        // First parent continues on the same lane; additional parents open or reuse lanes.
        active_tips[lane] = commit.parents.first().cloned();

        for extra_parent in commit.parents.iter().skip(1) {
            let already_tracked = active_tips
                .iter()
                .any(|slot| slot.as_deref() == Some(extra_parent.as_str()));
            if !already_tracked {
                if let Some(empty) = active_tips.iter().position(|slot| slot.is_none()) {
                    active_tips[empty] = Some(extra_parent.clone());
                } else {
                    active_tips.push(Some(extra_parent.clone()));
                }
            }
        }

        // Trim trailing empty slots
        while matches!(active_tips.last(), Some(None)) {
            active_tips.pop();
        }

        rows.push(GraphRow {
            sha: commit.sha.clone(),
            lane,
            active_lanes: active_tips.len().max(lane + 1),
        });
    }

    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assigns_parallel_merge_lanes() {
        let commits = vec![
            CommitInput {
                sha: "c3".into(),
                parents: vec!["c2".into(), "b1".into()],
            },
            CommitInput {
                sha: "b1".into(),
                parents: vec!["c1".into()],
            },
            CommitInput {
                sha: "c2".into(),
                parents: vec!["c1".into()],
            },
            CommitInput {
                sha: "c1".into(),
                parents: vec![],
            },
        ];
        let rows = assign_lanes(&commits);
        assert_eq!(rows[0].lane, 0);
        assert_eq!(rows[1].lane, 1);
        assert_eq!(rows[2].lane, 0);
    }
}
