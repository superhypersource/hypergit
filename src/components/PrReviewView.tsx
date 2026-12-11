import { useId, useMemo, useState } from 'react';
import { analyzeSecretRisk, evaluatePrReview } from '../core/engine';
import type { CommitNode, PrReviewComment, RepoSnapshot } from '../core/types';
import { PrIcon, ShieldIcon } from './Icons';

interface PrReviewViewProps {
  repo: RepoSnapshot;
  headCommit: CommitNode;
  secretRemediated: boolean;
  onToggleSecretRemediation: () => void;
  onRunCliPrReview: () => void;
}

export function PrReviewView({
  repo,
  headCommit,
  secretRemediated,
  onToggleSecretRemediation,
  onRunCliPrReview
}: PrReviewViewProps) {
  const [comments, setComments] = useState<PrReviewComment[]>(repo.pr.comments);
  const [draftBody, setDraftBody] = useState('');
  const [draftFile, setDraftFile] = useState(headCommit.files[0]?.path ?? 'src/core/engine.ts');
  const [decision, setDecision] = useState<'pending' | 'approved' | 'changes'>('pending');
  const fileSelectId = useId();
  const commentTextareaId = useId();

  const effectiveCommit = useMemo(() => {
    if (!secretRemediated) return headCommit;
    return {
      ...headCommit,
      files: headCommit.files.map((f) => ({
        ...f,
        hunks: f.hunks.map((h) => ({
          ...h,
          lines: h.lines.filter((l) => !l.content.includes('DEV_RELAY_TOKEN'))
        }))
      }))
    };
  }, [headCommit, secretRemediated]);

  const secretReport = useMemo(
    () => analyzeSecretRisk(effectiveCommit.files, { commitSha: effectiveCommit.shortSha }),
    [effectiveCommit]
  );

  const report = useMemo(
    () => evaluatePrReview(repo, effectiveCommit, secretReport),
    [repo, effectiveCommit, secretReport]
  );

  const submitComment = () => {
    const body = draftBody.trim();
    if (!body) return;
    setComments((prev) => [
      {
        id: `c-user-${Date.now()}`,
        author: 'reviewer',
        role: 'human',
        file: draftFile,
        line: 1,
        severity: 'note',
        body,
        timestamp: 'just now'
      },
      ...prev
    ]);
    setDraftBody('');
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
            <h1
              className="hg-view-title"
              style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <PrIcon size={16} />
              <span className="mono" style={{ color: 'var(--hg-cyan)', fontWeight: 700 }}>
                PR #{report.number}
              </span>{' '}
              <span style={{ fontSize: 15, fontWeight: 600 }}>{report.title}</span>
            </h1>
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
              onClick={() => setDecision('approved')}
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
            <h2 className="hg-pane-title" style={{ marginBottom: 10 }}>
              Automated PR Gates
            </h2>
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
            <h2 className="hg-pane-title" style={{ marginBottom: 10 }}>
              Agent &amp; Reviewer Thread ({comments.length})
            </h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
              <label htmlFor={fileSelectId} className="hg-sr-only">
                Target file for review comment
              </label>
              <select
                id={fileSelectId}
                value={draftFile}
                onChange={(e) => setDraftFile(e.target.value)}
                className="hg-repo-select"
                style={{ maxWidth: '100%' }}
              >
                {headCommit.files.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                  </option>
                ))}
              </select>
              <label htmlFor={commentTextareaId} className="hg-sr-only">
                PR review comment
              </label>
              <textarea
                id={commentTextareaId}
                rows={2}
                placeholder="Add inline PR review note or agent directive…"
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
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
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--hg-text-dim)', marginTop: 2 }}>
                    {c.file}:{c.line}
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
