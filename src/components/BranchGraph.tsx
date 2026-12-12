import { memo, useMemo, useRef } from 'react';
import { GRAPH_COLORS, analyzeSecretRisk, computeGraphLanes } from '../core/engine';
import type { BranchRef, CommitNode, SecretScanReport } from '../core/types';
import type { ShortcutMode } from '../hooks/useKeyboardShortcuts';
import { BranchIcon } from './Icons';

interface BranchGraphProps {
  commits: CommitNode[];
  branches: BranchRef[];
  headSha: string;
  selectedSha: string;
  shortcutMode: ShortcutMode;
  onSelectCommit: (sha: string, options?: { keepMobilePane?: boolean }) => void;
  onRunCliGraph: () => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

const LANE_WIDTH = 16;
const ROW_HEIGHT = 56;

export const BranchGraph = memo(function BranchGraph({
  commits,
  branches,
  headSha,
  selectedSha,
  shortcutMode,
  onSelectCommit,
  onRunCliGraph,
  loading = false,
  error = null,
  onRetry
}: BranchGraphProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const { rows, maxLaneCount, svgWidth } = useMemo(() => {
    const computedRows = computeGraphLanes(commits);
    const computedMaxLaneCount = Math.max(2, ...computedRows.map((r) => r.maxLanes));
    const computedSvgWidth = computedMaxLaneCount * LANE_WIDTH + 10;
    return {
      rows: computedRows,
      maxLaneCount: computedMaxLaneCount,
      svgWidth: computedSvgWidth
    };
  }, [commits]);

  const secretScansBySha = useMemo(() => {
    const map = new Map<string, SecretScanReport>();
    for (const commit of commits) {
      map.set(commit.sha, analyzeSecretRisk(commit.files, { commitSha: commit.shortSha }));
    }
    return map;
  }, [commits]);

  const navHint =
    shortcutMode === 'single-key'
      ? 'j/k · ↑/↓ nav'
      : shortcutMode === 'modifier-only'
        ? 'Alt+Shift+J/K · ↑/↓'
        : '↑/↓ nav';

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (rows.length === 0) return;
    e.preventDefault();
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const rowElements = listRef.current
      ? Array.from(listRef.current.querySelectorAll<HTMLElement>('.hg-graph-row'))
      : [];
    const activeEl = document.activeElement as HTMLElement | null;
    const focusedIdx = activeEl ? rowElements.indexOf(activeEl) : -1;
    const selectedIdx = rows.findIndex((r) => r.commit.sha === selectedSha);
    const currentIdx = focusedIdx !== -1 ? focusedIdx : Math.max(0, selectedIdx);
    const nextIdx = Math.max(0, Math.min(rows.length - 1, currentIdx + delta));
    onSelectCommit(rows[nextIdx].commit.sha, { keepMobilePane: true });
    rowElements[nextIdx]?.focus();
  };

  return (
    <div className="hg-pane">
      <div className="hg-pane-header">
        <span className="hg-pane-title">
          <BranchIcon size={13} />
          Commit DAG
          <span className="hg-lane-pill mono">{maxLaneCount} lanes</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
            {navHint}
          </span>
          <button
            type="button"
            className="hg-pill-btn"
            style={{ height: 22, padding: '0 7px', fontSize: 11 }}
            onClick={onRunCliGraph}
            title="Inspect DAG via hypergit graph CLI / MCP"
          >
            CLI/MCP
          </button>
        </div>
      </div>

      <div className="hg-branch-strip">
        {branches.map((b) => {
          const isSelected = b.sha === selectedSha;
          const color = GRAPH_COLORS[(b.laneColorIndex ?? 0) % GRAPH_COLORS.length];
          return (
            <button
              key={b.name}
              type="button"
              className={`hg-ref-chip ${isSelected ? 'active' : ''}`}
              onClick={() => onSelectCommit(b.sha)}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: color,
                  boxShadow: b.isHead ? `0 0 8px ${color}` : undefined
                }}
              />
              <span>{b.name}</span>
              {b.ahead ? (
                <span style={{ color: 'var(--hg-emerald)', fontSize: 10 }}>+{b.ahead}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div ref={listRef} className="hg-pane-body" onKeyDown={handleListKeyDown}>
        {rows.length === 0 && loading ? (
          <div
            role="status"
            aria-live="polite"
            className="mono"
            style={{
              padding: 24,
              color: 'var(--hg-cyan)',
              textAlign: 'center',
              fontSize: 12
            }}
          >
            Loading repository commits from GitHub…
          </div>
        ) : rows.length === 0 && error ? (
          <div
            role="alert"
            style={{
              margin: 12,
              padding: '10px 12px',
              borderRadius: 6,
              background: 'var(--hg-rose-soft)',
              border: '1px solid rgba(251, 113, 133, 0.35)',
              color: '#fecdd3',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10
            }}
          >
            <span>{error}</span>
            {onRetry && (
              <button
                type="button"
                className="hg-pill-btn danger"
                style={{ height: 24, fontSize: 11, flexShrink: 0 }}
                onClick={onRetry}
              >
                Retry
              </button>
            )}
          </div>
        ) : null}
        {rows.map((row) => {
          const isSelected = row.commit.sha === selectedSha;
          const isHead = row.commit.sha === headSha;
          const nodeColor = GRAPH_COLORS[row.colorIndex];
          const secretScan = secretScansBySha.get(row.commit.sha);
          const cx = row.lane * LANE_WIDTH + 12;
          const cy = ROW_HEIGHT / 2;

          return (
            <div
              key={row.commit.sha}
              role="button"
              tabIndex={0}
              className={`hg-graph-row ${isSelected ? 'selected' : ''}`}
              onClick={() => onSelectCommit(row.commit.sha)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectCommit(row.commit.sha);
                }
              }}
            >
              <div className="hg-graph-svg-cell" style={{ width: svgWidth }}>
                <svg width={svgWidth} height={ROW_HEIGHT} viewBox={`0 0 ${svgWidth} ${ROW_HEIGHT}`}>
                  {/* Active vertical rails passing through */}
                  {row.activeLanes.map((tipSha, laneIdx) => {
                    if (!tipSha) return null;
                    const x = laneIdx * LANE_WIDTH + 12;
                    return (
                      <line
                        key={`${row.commit.sha}-rail-${laneIdx}`}
                        x1={x}
                        y1={laneIdx === row.lane ? cy : 0}
                        x2={x}
                        y2={ROW_HEIGHT}
                        stroke={GRAPH_COLORS[laneIdx % GRAPH_COLORS.length]}
                        strokeWidth={1.75}
                        strokeOpacity={0.55}
                      />
                    );
                  })}

                  {/* Incoming line from above if not first row */}
                  {row.row > 0 && (
                    <line
                      x1={cx}
                      y1={0}
                      x2={cx}
                      y2={cy}
                      stroke={nodeColor}
                      strokeWidth={1.75}
                      strokeOpacity={0.55}
                    />
                  )}

                  {/* Merge / parent curves */}
                  {row.edges.map((edge) => {
                    if (!edge.isMerge && edge.fromLane === edge.toLane) return null;
                    const x1 = edge.fromLane * LANE_WIDTH + 12;
                    const x2 = edge.toLane * LANE_WIDTH + 12;
                    const edgeColor = GRAPH_COLORS[edge.colorIndex];
                    return (
                      <path
                        key={`${edge.fromSha}-${edge.toSha}`}
                        d={`M ${x1} ${cy} C ${x1} ${ROW_HEIGHT * 0.78}, ${x2} ${ROW_HEIGHT * 0.78}, ${x2} ${ROW_HEIGHT}`}
                        fill="none"
                        stroke={edgeColor}
                        strokeWidth={1.75}
                        strokeDasharray={edge.isMerge ? '3 2' : undefined}
                        strokeOpacity={0.85}
                      />
                    );
                  })}

                  {/* Commit Node */}
                  {isHead && (
                    <circle
                      cx={cx}
                      cy={cy}
                      r={7.5}
                      fill="none"
                      stroke={nodeColor}
                      strokeWidth={1.2}
                      strokeOpacity={0.45}
                    />
                  )}
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isHead ? 4.5 : 3.8}
                    fill={isSelected || isHead ? nodeColor : '#090b0f'}
                    stroke={nodeColor}
                    strokeWidth={2}
                  />
                </svg>
              </div>

              <div className="hg-commit-meta">
                <div className="hg-commit-top">
                  <span className="hg-sha">{row.commit.shortSha}</span>
                  <span className="hg-commit-subject">{row.commit.subject}</span>
                </div>
                <div className="hg-commit-bottom">
                  <span className="hg-avatar-chip mono">
                    {row.commit.authorHandle.replace(/^@/, '').slice(0, 2).toUpperCase()}
                  </span>
                  <span>{row.commit.authorHandle}</span>
                  <span>·</span>
                  <span>{row.commit.relativeTime}</span>
                  <span className="mono" style={{ color: 'var(--hg-emerald)' }}>
                    +{row.commit.totalAdditions}
                  </span>
                  <span className="mono" style={{ color: 'var(--hg-rose)' }}>
                    -{row.commit.totalDeletions}
                  </span>
                  {secretScan && !secretScan.passed && (
                    <span
                      className="hg-badge-count alert"
                      title={`${secretScan.criticalCount + secretScan.highCount} secret alert(s)`}
                    >
                      !secret
                    </span>
                  )}
                  {row.commit.refs.map((refName) => (
                    <span
                      key={refName}
                      className={`hg-ref-badge ${refName.includes('HEAD') ? 'head' : ''}`}
                    >
                      {refName}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
