use std::collections::HashMap;

/// Number of lane palette colors, matching `GRAPH_COLORS.length` in `src/core/engine.ts`.
pub const GRAPH_COLORS_LEN: usize = 6;

/// Deterministic topological DAG lane allocator for commit graphs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitInput {
    pub sha: String,
    pub parents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphEdge {
    pub from_sha: String,
    pub to_sha: String,
    pub from_lane: usize,
    pub to_lane: usize,
    pub to_row: usize,
    pub color_index: usize,
    pub is_merge: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphRow {
    pub sha: String,
    pub row: usize,
    pub lane: usize,
    pub max_lanes: usize,
    pub active_lanes: Vec<Option<String>>,
    pub edges: Vec<GraphEdge>,
    pub color_index: usize,
}

pub fn assign_lanes(commits: &[CommitInput]) -> Vec<GraphRow> {
    let mut index_by_sha: HashMap<&str, usize> = HashMap::with_capacity(commits.len());
    for (idx, commit) in commits.iter().enumerate() {
        index_by_sha.insert(commit.sha.as_str(), idx);
    }

    let mut active_tips: Vec<Option<String>> = Vec::new();
    let mut rows = Vec::with_capacity(commits.len());

    for (row, commit) in commits.iter().enumerate() {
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

        let mut edges = Vec::with_capacity(commit.parents.len());
        for (parent_idx, parent_sha) in commit.parents.iter().enumerate() {
            let Some(&to_row) = index_by_sha.get(parent_sha.as_str()) else {
                continue;
            };
            let to_lane = active_tips
                .iter()
                .position(|slot| slot.as_deref() == Some(parent_sha.as_str()));
            let resolved_to_lane = to_lane.unwrap_or(lane);
            let edge_color =
                (if parent_idx == 0 { lane } else { resolved_to_lane }) % GRAPH_COLORS_LEN;
            edges.push(GraphEdge {
                from_sha: commit.sha.clone(),
                to_sha: parent_sha.clone(),
                from_lane: lane,
                to_lane: resolved_to_lane,
                to_row,
                color_index: edge_color,
                is_merge: parent_idx > 0,
            });
        }

        rows.push(GraphRow {
            sha: commit.sha.clone(),
            row,
            lane,
            max_lanes: active_tips.len().max(lane + 1),
            active_lanes: active_tips.clone(),
            edges,
            color_index: lane % GRAPH_COLORS_LEN,
        });
    }

    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assigns_parallel_merge_lanes_and_edges() {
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
        assert_eq!(rows.len(), 4);

        // Row 0: merge commit c3 -> parents c2 (row 2, lane 0) and b1 (row 1, lane 1)
        assert_eq!(rows[0].row, 0);
        assert_eq!(rows[0].lane, 0);
        assert_eq!(rows[0].max_lanes, 2);
        assert_eq!(
            rows[0].active_lanes,
            vec![Some("c2".into()), Some("b1".into())]
        );
        assert_eq!(rows[0].color_index, 0);
        assert_eq!(rows[0].edges.len(), 2);
        assert_eq!(rows[0].edges[0].to_sha, "c2");
        assert_eq!(rows[0].edges[0].to_row, 2);
        assert_eq!(rows[0].edges[0].to_lane, 0);
        assert!(!rows[0].edges[0].is_merge);
        assert_eq!(rows[0].edges[1].to_sha, "b1");
        assert_eq!(rows[0].edges[1].to_row, 1);
        assert_eq!(rows[0].edges[1].to_lane, 1);
        assert_eq!(rows[0].edges[1].color_index, 1);
        assert!(rows[0].edges[1].is_merge);

        // Row 1: b1 on lane 1
        assert_eq!(rows[1].row, 1);
        assert_eq!(rows[1].lane, 1);
        assert_eq!(rows[1].color_index, 1);

        // Row 2: c2 on lane 0
        assert_eq!(rows[2].row, 2);
        assert_eq!(rows[2].lane, 0);

        // Row 3: root c1
        assert_eq!(rows[3].row, 3);
        assert!(rows[3].edges.is_empty());
    }
}
