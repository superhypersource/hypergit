import type {
  CommitNode,
  PrReviewComment,
  PrReviewReport,
  RepoSnapshot,
  SecretScanReport
} from '../core/types';
import type { PrReviewRepoState } from '../core/workbenchState';
import { PrIcon, ShieldIcon } from './Icons';

interface PrReviewViewProps {
  repo: RepoSnapshot;
  headCommit: CommitNode;
  secretReport: SecretScanReport;
  report: PrReviewReport;
  secretRemediated: boolean;
  onToggleSecretRemediation: () => void;
  onRunCliPrReview: () => void;
  state: PrReviewRepoState;
  onStateChange: (updater: (prev: PrReviewRepoState) => PrReviewRepoState) => void;
  onOpenFileInDiff?: (filePath: string) => void;
}

export function PrReviewView({
  repo,
  headCommit,
  secretReport,
  report,
  secretRemediated,
  onToggleSecretRemediation,
  onRunCliPrReview,
  state,
  onStateChange,
  onOpenFileInDiff
}: PrReviewViewProps) {
  const { comments, draftBody, draftFile, decision } = state;
  const effectiveDraftFile =
    headCommit.files.some((f) => f.path === draftFile)
      ? draftFile
      : (headCommit.files[0]?.path ?? draftFile);

  const submitComment = () => {
    const body = draftBody.trim();
    if (!body) return;
    const nextComment: PrReviewComment = {
      id: `c-user-${Date.now()}`,
      author: 'reviewer',
      role: 'human',
      file: effectiveDraftFile,
      line: 1,
      severity: 'note',
      body,
      timestamp: 'just now'
    };
    onStateChange((prev) => ({
      ...prev,
      comments: [nextComment, ...prev.comments],
      draftBody: ''
    }));
  };

  const riskColor =
    report.riskLevel === 'BLOCKED'
      ? 'var(--hg-rose)'
      : report.riskLevel === 'ELEVATED'
        ? 'var(--hg-amber)'
        : 'var(--hg-emerald)';

  return (
    <div className="hg-panel-scroll">
      <div className="hg-container">
        <div
          className="hg-card"
          style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12 }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <PrIcon size={16} />
              <span className="mono" style={{ color: 'var(--hg-cyan)', fontWeight: 700 }}>
                PR #{report.number}
              </span>
              <span style={{ fontSize: 15, fontWeight: 600 }}>{report.title}</span>
            </div>
            <div
              className="mono"
              style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 6 }}
            >
              {report.headRef} → {report.baseRef} · {report.filesChanged} files ·{' '}
              <span style={{ color: 'var(--hg-emerald)' }}>+{report.additions}</span>{' '}
              <span style={{ color: 'var(--hg-rose)' }}>-{report.deletions}</span>
            </div>
            <p style={{ margin: '8px 0 0', color: 'var(--hg-text-secondary)', fontSize: 12.5 }}>
              {repo.pr.summary}
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {!secretReport.passed || secretRemediated ? (
              <button
                type="button"
                className={`hg-pill-btn ${secretRemediated ? 'success' : 'danger'}`}
                onClick={onToggleSecretRemediation}
              >
                <ShieldIcon size={13} />
                {secretRemediated ? 'Secret Remediated (Undo)' : 'Simulate Env Secret Fix'}
              </button>
            ) : null}
            <button type="button" className="hg-pill-btn" onClick={onRunCliPrReview}>
              Run CLI / MCP
            </button>
            <button
              type="button"
              className={`hg-pill-btn ${decision === 'approved' ? 'success' : ''}`}
              disabled={!report.mergeable}
              style={{ opacity: report.mergeable ? 1 : 0.45 }}
              onClick={() => onStateChange((prev) => ({ ...prev, decision: 'approved' }))}
            >
              {decision === 'approved' ? 'Approved' : 'Approve Merge'}
            </button>
          </div>
        </div>

        <div className="hg-card-grid">
          <div className="hg-card">
            <div className="hg-metric-label">Merge Readiness</div>
            <div className="hg-metric-value" style={{ color: riskColor }}>
              {report.mergeable ? 'READY' : 'BLOCKED'}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              Risk level: {report.riskLevel} ({report.riskScore}/100)
            </div>
          </div>

          <div className="hg-card">
            <div className="hg-metric-label">Secret Gate</div>
            <div
              className="hg-metric-value"
              style={{ color: secretReport.passed ? 'var(--hg-emerald)' : 'var(--hg-rose)' }}
            >
              {secretReport.passed ? '0 LEAKS' : `${secretReport.findings.length} ALERT`}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              Scanned {secretReport.scannedLines} diff line(s)
            </div>
          </div>

          <div className="hg-card">
            <div className="hg-metric-label">Blast Radius</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-cyan)' }}>
              {report.blastRadius.length} MODULE(S)
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              {report.blastRadius.map((b) => `${b.scope} (${b.files})`).join(' · ')}
            </div>
          </div>
        </div>

        <div className="hg-two-col">
          <div className="hg-card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Automated PR Gates
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {report.gates.map((gate) => {
                const badgeColor =
                  gate.status === 'pass'
                    ? 'var(--hg-emerald)'
                    : gate.status === 'fail'
                      ? 'var(--hg-rose)'
                      : gate.status === 'skip'
                        ? 'var(--hg-text-muted)'
                        : 'var(--hg-amber)';
                return (
                  <div
                    key={gate.id}
                    style={{
                      padding: '9px 11px',
                      borderRadius: 6,
                      background: 'var(--hg-bg-void)',
                      border: '1px solid var(--hg-border-subtle)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 12.5 }}>{gate.label}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--hg-text-secondary)', marginTop: 2 }}>
                        {gate.detail}
                      </div>
                    </div>
                    <div className="mono" style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div style={{ color: badgeColor, fontWeight: 700, fontSize: 11 }}>
                        {gate.status.toUpperCase()}
                      </div>
                      <div style={{ color: 'var(--hg-text-dim)', fontSize: 10.5 }}>
                        {gate.durationMs}ms
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="hg-card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Agent &amp; Reviewer Thread ({comments.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
              <select
                value={effectiveDraftFile}
                onChange={(e) => {
                  const nextFile = e.target.value;
                  onStateChange((prev) => ({ ...prev, draftFile: nextFile }));
                }}
                className="hg-repo-select"
                style={{ maxWidth: '100%' }}
              >
                {headCommit.files.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                  </option>
                ))}
              </select>
              <textarea
                rows={2}
                placeholder="Add inline PR review note or agent directive…"
                value={draftBody}
                onChange={(e) => {
                  const nextBody = e.target.value;
                  onStateChange((prev) => ({ ...prev, draftBody: nextBody }));
                }}
                style={{
                  width: '100%',
                  padding: 8,
                  borderRadius: 5,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-default)',
                  fontSize: 12,
                  resize: 'vertical'
                }}
              />
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ alignSelf: 'flex-end' }}
                onClick={submitComment}
              >
                Post Review Note
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {comments.map((c) => (
                <div
                  key={c.id}
                  style={{
                    padding: '9px 10px',
                    borderRadius: 6,
                    background: 'var(--hg-bg-void)',
                    border: '1px solid var(--hg-border-subtle)'
                  }}
                >
                  <div
                    className="mono"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      color: 'var(--hg-text-muted)'
                    }}
                  >
                    <span style={{ color: c.role === 'agent' ? 'var(--hg-cyan)' : 'var(--hg-violet)' }}>
                      {c.author} ({c.role})
                    </span>
                    <span>{c.timestamp}</span>
                  </div>
                  <div style={{ marginTop: 2 }}>
                    {onOpenFileInDiff ? (
                      <button
                        type="button"
                        className="mono hg-file-link"
                        style={{ fontSize: 10.5 }}
                        onClick={() => onOpenFileInDiff(c.file)}
                        title={`Open ${c.file} in Diff Viewer`}
                      >
                        {c.file}:{c.line}
                      </button>
                    ) : (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--hg-text-dim)' }}>
                        {c.file}:{c.line}
                      </span>
                    )}
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--hg-text-primary)' }}>
                    {c.body}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
