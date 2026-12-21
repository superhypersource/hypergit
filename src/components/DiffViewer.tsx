import { useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode, DiffFile, DiffHunk, DiffLine } from '../core/types';
import { DiffIcon, ShieldIcon } from './Icons';

interface DiffViewerProps {
  commit: CommitNode;
  diffMode: 'split' | 'unified';
  onToggleDiffMode: () => void;
  selectedFile: string | null;
  onSelectFile: (path: string | null) => void;
  onInspectSecrets: () => void;
  onRunCliDiff: () => void;
  onOpenPrGate?: () => void;
  onRetryDiff?: () => void;
  loading?: boolean;
  loadingMessage?: string;
  error?: string | null;
  onRetry?: () => void;
}

interface SplitPair {
  left: DiffLine | null;
  right: DiffLine | null;
}

function pairHunkLines(hunk: DiffHunk): SplitPair[] {
  const pairs: SplitPair[] = [];
  let i = 0;
  while (i < hunk.lines.length) {
    const line = hunk.lines[i];
    if (line.type === 'context') {
      pairs.push({ left: line, right: line });
      i++;
      continue;
    }

    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < hunk.lines.length && hunk.lines[i].type === 'del') {
      dels.push(hunk.lines[i]);
      i++;
    }
    while (i < hunk.lines.length && hunk.lines[i].type === 'add') {
      adds.push(hunk.lines[i]);
      i++;
    }

    const max = Math.max(dels.length, adds.length);
    for (let k = 0; k < max; k++) {
      pairs.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null
      });
    }
  }
  return pairs;
}

export function DiffViewer({
  commit,
  diffMode,
  onToggleDiffMode,
  selectedFile,
  onSelectFile,
  onInspectSecrets,
  onRunCliDiff,
  onOpenPrGate,
  onRetryDiff,
  loading = false,
  loadingMessage,
  error = null,
  onRetry
}: DiffViewerProps) {
  const [filterQuery, setFilterQuery] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const isDiffLoading =
    loading || commit.diffStatus === 'loading' || commit.diffStatus === 'unloaded';
  const effectiveError =
    error ??
    (commit.diffStatus === 'error'
      ? commit.diffError || 'Failed to load commit diff.'
      : null);
  const isDiffError = !isDiffLoading && Boolean(effectiveError);
  const handleRetry = onRetryDiff ?? onRetry;
  const hasActiveFilter = Boolean(filterQuery.trim() || selectedFile);

  const visibleFiles = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return commit.files.filter((f) => {
      if (selectedFile && f.path !== selectedFile) return false;
      if (!q) return true;
      return f.path.toLowerCase().includes(q);
    });
  }, [commit.files, filterQuery, selectedFile]);

  const secretReport = useMemo(
    () => analyzeSecretRisk(commit.files, { commitSha: commit.shortSha }),
    [commit]
  );

  const copyCliDiff = (file: DiffFile) => {
    const cmd = `hypergit diff ${commit.shortSha} --file ${file.path} --tui`;
    void navigator.clipboard?.writeText(cmd);
    setCopiedPath(file.path);
    setTimeout(() => setCopiedPath(null), 1500);
  };

  return (
    <div className="hg-pane">
      <div className="hg-pane-header">
        <span className="hg-pane-title">
          <DiffIcon size={13} />
          <span>Diff · {commit.shortSha}</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input
            type="search"
            className="hg-diff-filter-input"
            aria-label="Filter changed files"
            placeholder="Filter…"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            style={{
              height: 24,
              width: 118,
              padding: '0 8px',
              borderRadius: 4,
              background: 'var(--hg-bg-void)',
              border: '1px solid var(--hg-border-default)',
              fontSize: 11.5,
              outline: 'none'
            }}
          />
          <button
            type="button"
            className={`hg-pill-btn ${diffMode === 'split' ? 'active' : ''}`}
            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
            onClick={onToggleDiffMode}
            title="Toggle Split / Unified diff (d)"
          >
            {diffMode === 'split' ? 'Split' : 'Unified'}
          </button>
          <button
            type="button"
            className="hg-pill-btn hg-btn-violet"
            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
            onClick={onRunCliDiff}
          >
            Open in MCP
          </button>
          {onOpenPrGate && (
            <button
              type="button"
              className="hg-pill-btn active"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              onClick={onOpenPrGate}
            >
              PR Gate
            </button>
          )}
        </div>
      </div>

      <div className="hg-diff-header-card">
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--hg-text-primary)' }}>
            {commit.subject}
          </div>
          {commit.body && (
            <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 2 }}>
              {commit.body}
            </div>
          )}
          <div
            className="mono"
            style={{
              fontSize: 11,
              color: 'var(--hg-text-muted)',
              marginTop: 4,
              display: 'flex',
              flexWrap: 'wrap',
              gap: 10
            }}
          >
            <span>sha:{commit.sha.slice(0, 12)}</span>
            <span>author:{commit.author}</span>
            <span>{commit.signed ? 'gpg:verified' : 'gpg:unsigned'}</span>
            <span style={{ whiteSpace: 'nowrap' }}>
              {isDiffLoading ? (
                <span style={{ color: 'var(--hg-cyan)' }}>diff:loading…</span>
              ) : isDiffError ? (
                <span style={{ color: 'var(--hg-rose)' }}>diff:unavailable</span>
              ) : (
                <>
                  <span style={{ color: 'var(--hg-emerald)' }}>+{commit.totalAdditions}</span>{' '}
                  <span style={{ color: 'var(--hg-rose)' }}>-{commit.totalDeletions}</span>
                </>
              )}
            </span>
          </div>
        </div>

        {secretReport.findings.length > 0 && (
          <button
            type="button"
            className="hg-pill-btn danger"
            onClick={onInspectSecrets}
            title="Inspect secret findings in this commit"
          >
            <ShieldIcon size={13} />
            {secretReport.findings.length} Secret Alert(s)
          </button>
        )}
      </div>

      <div className="hg-file-rail">
        <button
          type="button"
          className={`hg-file-tab ${selectedFile === null ? 'active' : ''}`}
          onClick={() => onSelectFile(null)}
        >
          All files ({isDiffLoading ? '…' : commit.files.length})
        </button>
        {commit.files.map((f) => (
          <button
            key={f.path}
            type="button"
            className={`hg-file-tab ${selectedFile === f.path ? 'active' : ''}`}
            onClick={() => onSelectFile(selectedFile === f.path ? null : f.path)}
          >
            <span
              style={{
                color:
                  f.status === 'added'
                    ? 'var(--hg-emerald)'
                    : f.status === 'deleted'
                      ? 'var(--hg-rose)'
                      : 'var(--hg-cyan)'
              }}
            >
              {f.status[0].toUpperCase()}
            </span>
            <span>{f.path}</span>
            <span style={{ color: 'var(--hg-emerald)' }}>+{f.additions}</span>
            <span style={{ color: 'var(--hg-rose)' }}>-{f.deletions}</span>
          </button>
        ))}
      </div>

      <div className="hg-pane-body">
        {isDiffLoading ? (
          <div
            role="status"
            aria-live="polite"
            style={{
              padding: 28,
              color: 'var(--hg-text-secondary)',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 6
            }}
          >
            <span className="mono" style={{ color: 'var(--hg-cyan)', fontSize: 12 }}>
              {loadingMessage ?? `Loading commit diff for ${commit.shortSha}…`}
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--hg-text-muted)' }}>
              Fetching changed files and hunks on demand
            </span>
          </div>
        ) : isDiffError ? (
          <div
            role="alert"
            style={{
              margin: 16,
              padding: 16,
              borderRadius: 6,
              background: 'var(--hg-rose-soft)',
              border: '1px solid rgba(251, 113, 133, 0.35)',
              color: '#fecdd3',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              gap: 10
            }}
          >
            <div style={{ fontWeight: 600, fontSize: 12.5 }}>
              Unable to load diff for <span className="mono">{commit.shortSha}</span>
            </div>
            <div style={{ fontSize: 12, maxWidth: 520, lineHeight: 1.5 }}>
              {effectiveError}
            </div>
            {handleRetry && (
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ height: 28, padding: '0 12px', fontSize: 11.5 }}
                onClick={handleRetry}
              >
                Retry
              </button>
            )}
          </div>
        ) : visibleFiles.length === 0 ? (
          <div style={{ padding: 24, color: 'var(--hg-text-muted)', textAlign: 'center' }}>
            {hasActiveFilter
              ? 'No changed files match the active filter.'
              : 'No changed files in this commit.'}
          </div>
        ) : (
          visibleFiles.map((file) => {
            const fileSecrets = secretReport.findings.filter((s) => s.file === file.path);
            return (
              <div key={file.path} className="hg-diff-file-card">
                <div className="hg-diff-file-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        padding: '1px 5px',
                        borderRadius: 3,
                        fontSize: 10,
                        textTransform: 'uppercase',
                        background:
                          file.status === 'added'
                            ? 'var(--hg-emerald-soft)'
                            : file.status === 'deleted'
                              ? 'var(--hg-rose-soft)'
                              : 'var(--hg-cyan-soft)',
                        color:
                          file.status === 'added'
                            ? 'var(--hg-emerald)'
                            : file.status === 'deleted'
                              ? 'var(--hg-rose)'
                              : 'var(--hg-cyan)'
                      }}
                    >
                      {file.status}
                    </span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {file.path}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <span style={{ color: 'var(--hg-emerald)' }}>+{file.additions}</span>
                    <span style={{ color: 'var(--hg-rose)' }}>-{file.deletions}</span>
                    <button
                      type="button"
                      className="hg-pill-btn"
                      style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                      onClick={() => copyCliDiff(file)}
                    >
                      {copiedPath === file.path ? 'Copied' : 'Copy CLI'}
                    </button>
                  </div>
                </div>

                {fileSecrets.map((finding) => (
                  <div key={finding.id} className="hg-inline-secret-alert">
                    <div>
                      <strong className="mono">
                        [{finding.severity}] {finding.ruleId}
                      </strong>{' '}
                      Line {finding.line}: {finding.title} ({finding.redactedPreview}, H={finding.entropy})
                    </div>
                    <button
                      type="button"
                      className="hg-pill-btn danger"
                      style={{ height: 22, fontSize: 11 }}
                      onClick={onInspectSecrets}
                    >
                      Open Secret Gate
                    </button>
                  </div>
                ))}

                {file.hunks.map((hunk, hIdx) => {
                  const useSplit =
                    diffMode === 'split' && file.status !== 'added' && file.status !== 'deleted';
                  return (
                  <div key={`${file.path}-hunk-${hIdx}`}>
                    <div className="hg-hunk-bar">{hunk.header}</div>
                    {!useSplit ? (
                      <div className="hg-diff-scroll">
                        <table className="hg-diff-table">
                          <tbody>
                            {hunk.lines.map((line, lIdx) => (
                              <tr key={lIdx} className={`hg-diff-row ${line.type}`}>
                                <td className="hg-diff-ln">{line.oldLine ?? ''}</td>
                                <td className="hg-diff-ln">{line.newLine ?? ''}</td>
                                <td className="hg-diff-sign">
                                  {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                                </td>
                                <td className="hg-diff-code">{line.content || ' '}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div className="hg-split-grid">
                        <div className="hg-split-col">
                          <table className="hg-diff-table">
                            <tbody>
                              {pairHunkLines(hunk).map((pair, pIdx) => (
                                <tr
                                  key={`L-${pIdx}`}
                                  className={`hg-diff-row ${pair.left?.type ?? 'empty'}`}
                                >
                                  <td className="hg-diff-ln">{pair.left?.oldLine ?? ''}</td>
                                  <td className="hg-diff-sign">
                                    {pair.left?.type === 'del' ? '-' : ' '}
                                  </td>
                                  <td className="hg-diff-code">{pair.left?.content ?? ' '}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <div className="hg-split-col">
                          <table className="hg-diff-table">
                            <tbody>
                              {pairHunkLines(hunk).map((pair, pIdx) => (
                                <tr
                                  key={`R-${pIdx}`}
                                  className={`hg-diff-row ${pair.right?.type ?? 'empty'}`}
                                >
                                  <td className="hg-diff-ln">{pair.right?.newLine ?? ''}</td>
                                  <td className="hg-diff-sign">
                                    {pair.right?.type === 'add' ? '+' : ' '}
                                  </td>
                                  <td className="hg-diff-code">{pair.right?.content ?? ' '}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
