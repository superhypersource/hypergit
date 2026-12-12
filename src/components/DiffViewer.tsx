import { useEffect, useMemo, useRef, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode, DiffFile, DiffHunk, DiffLine } from '../core/types';
import { DiffIcon, FileDiffCardIcon, RefreshIcon, ShieldIcon } from './Icons';

interface DiffViewerProps {
  repoId?: string;
  repoFullName?: string;
  isGitHubRepo?: boolean;
  commit: CommitNode;
  diffMode: 'split' | 'unified';
  onToggleDiffMode: () => void;
  selectedFile: string | null;
  onSelectFile: (path: string | null) => void;
  onInspectSecrets: () => void;
  onRunCliDiff: () => void;
  onOpenPrGate?: () => void;
  onLoadCommitDiff?: () => void;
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
  repoId,
  repoFullName,
  isGitHubRepo,
  commit,
  diffMode,
  onToggleDiffMode,
  selectedFile,
  onSelectFile,
  onInspectSecrets,
  onRunCliDiff,
  onOpenPrGate,
  onLoadCommitDiff,
  loading = false,
  loadingMessage,
  error = null,
  onRetry
}: DiffViewerProps) {
  const [filterQuery, setFilterQuery] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setFilterQuery('');
  }, [repoId, commit.sha]);

  const rawDiffStatus =
    commit.diffStatus ?? (commit.detailsLoaded === false ? 'unloaded' : 'loaded');
  const diffStatus = loading ? 'loading' : error ? 'error' : rawDiffStatus;
  const effectiveDiffError = error ?? commit.diffError;
  const effectiveLoadAction = error ? (onRetry ?? onLoadCommitDiff) : (onLoadCommitDiff ?? onRetry);
  const isDiffPendingOrError =
    diffStatus === 'unloaded' || diffStatus === 'loading' || diffStatus === 'error';
  const githubCommitUrl =
    isGitHubRepo && repoFullName && commit.sha
      ? `https://github.com/${repoFullName}/commit/${commit.sha}`
      : null;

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
          <div className="hg-diff-filter-wrap">
            <input
              ref={filterInputRef}
              type="text"
              className="hg-diff-filter-input"
              aria-label="Filter changed files"
              placeholder="Filter…"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
            />
            {filterQuery.length > 0 && (
              <button
                type="button"
                className="hg-diff-filter-clear"
                aria-label="Clear filter"
                title="Clear filter"
                onClick={() => {
                  setFilterQuery('');
                  filterInputRef.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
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
            {diffStatus === 'unloaded' ? (
              <span style={{ fontStyle: 'italic', color: 'var(--hg-text-dim)' }}>
                diff not loaded yet
              </span>
            ) : diffStatus === 'loading' ? (
              <span style={{ color: 'var(--hg-cyan)' }}>loading diff…</span>
            ) : diffStatus === 'error' ? (
              <span style={{ color: 'var(--hg-rose)' }}>diff failed to load</span>
            ) : (
              <span style={{ whiteSpace: 'nowrap' }}>
                <span style={{ color: 'var(--hg-emerald)' }}>+{commit.totalAdditions}</span>{' '}
                <span style={{ color: 'var(--hg-rose)' }}>-{commit.totalDeletions}</span>
              </span>
            )}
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
          All files ({commit.files.length})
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
        {isDiffPendingOrError ? (
          <div
            className="hg-diff-state-wrap"
            role={diffStatus === 'error' ? 'alert' : diffStatus === 'loading' ? 'status' : undefined}
            aria-live={diffStatus === 'loading' ? 'polite' : undefined}
          >
            <div className="hg-diff-state-card">
              <div
                className={`hg-diff-state-icon ${diffStatus === 'error' ? 'error' : ''}`}
                aria-hidden="true"
              >
                {diffStatus === 'loading' ? (
                  <RefreshIcon size={18} className="hg-spin" />
                ) : (
                  <FileDiffCardIcon size={19} />
                )}
              </div>
              <h3 className="hg-diff-state-title">
                {diffStatus === 'loading'
                  ? 'Loading commit diff…'
                  : diffStatus === 'error'
                    ? 'Unable to load commit diff'
                    : 'Commit diff not loaded yet'}
              </h3>
              <p className="hg-diff-state-desc">
                {diffStatus === 'loading'
                  ? (loadingMessage ?? `Fetching changed files and patch hunks for ${commit.shortSha} from GitHub.`)
                  : diffStatus === 'error'
                    ? effectiveDiffError || 'Failed to fetch commit diff from GitHub.'
                    : 'HyperGit loads non-HEAD GitHub commit patches on demand to preserve API quota.'}
              </p>
              <div className="hg-diff-state-actions">
                {diffStatus === 'loading' ? (
                  <button
                    type="button"
                    className="hg-btn-primary-cyan"
                    disabled
                  >
                    Loading diff…
                  </button>
                ) : effectiveLoadAction ? (
                  <button
                    type="button"
                    className="hg-btn-primary-cyan"
                    onClick={effectiveLoadAction}
                  >
                    {diffStatus === 'error' ? 'Retry' : 'Load commit diff'}
                  </button>
                ) : null}
                {githubCommitUrl && (
                  <a
                    href={githubCommitUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="hg-diff-state-link"
                  >
                    Open on GitHub
                  </a>
                )}
              </div>
            </div>
          </div>
        ) : commit.files.length === 0 ? (
          <div className="hg-diff-state-wrap">
            <div className="hg-diff-state-card">
              <div className="hg-diff-state-icon muted" aria-hidden="true">
                <FileDiffCardIcon size={19} />
              </div>
              <h3 className="hg-diff-state-title">No file changes in this commit</h3>
              <p className="hg-diff-state-desc">
                This commit does not modify any tracked files (for example, an empty or metadata-only commit).
              </p>
            </div>
          </div>
        ) : visibleFiles.length === 0 ? (
          <div className="hg-diff-state-wrap">
            <div className="hg-diff-state-card">
              <h3 className="hg-diff-state-title">No changed files match the active filter</h3>
              <p className="hg-diff-state-desc">
                {filterQuery.trim()
                  ? `No files in ${commit.shortSha} match "${filterQuery.trim()}".`
                  : `No files match the current file selection in ${commit.shortSha}.`}
              </p>
              <div className="hg-diff-state-actions">
                <button
                  type="button"
                  className="hg-pill-btn active"
                  onClick={() => {
                    setFilterQuery('');
                    onSelectFile(null);
                  }}
                >
                  Clear Filter
                </button>
              </div>
            </div>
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
