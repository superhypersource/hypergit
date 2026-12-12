import { useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode, DiffFile, DiffHunk, DiffLine } from '../core/types';
import { DiffIcon, ShieldIcon } from './Icons';
import { Badge, Button, Input, Panel } from './ui';

interface DiffViewerProps {
  commit: CommitNode;
  diffMode: 'split' | 'unified';
  onToggleDiffMode: () => void;
  selectedFile: string | null;
  onSelectFile: (path: string | null) => void;
  onInspectSecrets: () => void;
  onRunCliDiff: () => void;
  onOpenPrGate?: () => void;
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
  loading = false,
  loadingMessage,
  error = null,
  onRetry
}: DiffViewerProps) {
  const [filterQuery, setFilterQuery] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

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
    <Panel variant="pane">
      <div className="hg-pane-header">
        <span className="hg-pane-title">
          <DiffIcon size={13} />
          <span>Diff · {commit.shortSha}</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Input
            type="search"
            size="sm"
            className="hg-diff-filter-input"
            aria-label="Filter changed files"
            placeholder="Filter…"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            style={{ width: 118 }}
          />
          <Button
            size="sm"
            variant={diffMode === 'split' ? 'active' : 'default'}
            onClick={onToggleDiffMode}
            title="Toggle Split / Unified diff (d)"
          >
            {diffMode === 'split' ? 'Split' : 'Unified'}
          </Button>
          <Button size="sm" variant="violet" onClick={onRunCliDiff}>
            Open in MCP
          </Button>
          {onOpenPrGate && (
            <Button size="sm" variant="active" onClick={onOpenPrGate}>
              PR Gate
            </Button>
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
              <span style={{ color: 'var(--hg-emerald)' }}>+{commit.totalAdditions}</span>{' '}
              <span style={{ color: 'var(--hg-rose)' }}>-{commit.totalDeletions}</span>
            </span>
          </div>
        </div>

        {secretReport.findings.length > 0 && (
          <Button
            variant="danger"
            onClick={onInspectSecrets}
            title="Inspect secret findings in this commit"
          >
            <ShieldIcon size={13} />
            {secretReport.findings.length} Secret Alert(s)
          </Button>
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
        {loading ? (
          <div
            role="status"
            aria-live="polite"
            className="mono"
            style={{
              padding: 28,
              color: 'var(--hg-cyan)',
              textAlign: 'center',
              fontSize: 12.5
            }}
          >
            {loadingMessage ?? `Loading diff for ${commit.shortSha} from GitHub…`}
          </div>
        ) : error ? (
          <Panel
            variant="alert"
            role="alert"
            style={{
              margin: 16,
              padding: '12px 14px',
              fontSize: 12.5,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12
            }}
          >
            <span>{error}</span>
            {onRetry && (
              <Button
                size="sm"
                variant="danger"
                style={{ fontSize: 11.5, flexShrink: 0 }}
                onClick={onRetry}
              >
                Retry
              </Button>
            )}
          </Panel>
        ) : visibleFiles.length === 0 ? (
          <div style={{ padding: 24, color: 'var(--hg-text-muted)', textAlign: 'center' }}>
            No changed files match the active filter.
          </div>
        ) : (
          visibleFiles.map((file) => {
            const fileSecrets = secretReport.findings.filter((s) => s.file === file.path);
            return (
              <div key={file.path} className="hg-diff-file-card">
                <div className="hg-diff-file-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Badge
                      variant={
                        file.status === 'added'
                          ? 'emerald'
                          : file.status === 'deleted'
                            ? 'rose'
                            : 'cyan'
                      }
                      style={{ textTransform: 'uppercase' }}
                    >
                      {file.status}
                    </Badge>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {file.path}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <span style={{ color: 'var(--hg-emerald)' }}>+{file.additions}</span>
                    <span style={{ color: 'var(--hg-rose)' }}>-{file.deletions}</span>
                    <Button size="xs" onClick={() => copyCliDiff(file)}>
                      {copiedPath === file.path ? 'Copied' : 'Copy CLI'}
                    </Button>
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
                    <Button size="xs" variant="danger" onClick={onInspectSecrets}>
                      Open Secret Gate
                    </Button>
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
    </Panel>
  );
}
