import { useMemo, useState } from 'react';
import { analyzeSecretRisk, evaluatePrReview } from '../core/engine';
import type { CommitNode, PrReviewComment, RepoSnapshot } from '../core/types';
import { PrIcon, ShieldIcon } from './Icons';
import { Badge, Button, Panel, Textarea } from './ui';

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
        <Panel
          variant="card"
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
              <Button
                variant={secretRemediated ? 'success' : 'danger'}
                onClick={onToggleSecretRemediation}
              >
                <ShieldIcon size={13} />
                {secretRemediated ? 'Secret Remediated (Undo)' : 'Simulate Env Secret Fix'}
              </Button>
            ) : null}
            <Button onClick={onRunCliPrReview}>Run CLI / MCP</Button>
            <Button
              variant={decision === 'approved' ? 'success' : 'default'}
              disabled={!report.mergeable}
              onClick={() => setDecision('approved')}
            >
              {decision === 'approved' ? 'Approved' : 'Approve Merge'}
            </Button>
          </div>
        </Panel>

        <div className="hg-card-grid">
          <Panel variant="card">
            <div className="hg-metric-label">Merge Readiness</div>
            <div className="hg-metric-value" style={{ color: riskColor }}>
              {report.mergeable ? 'READY' : 'BLOCKED'}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              Risk level: {report.riskLevel} ({report.riskScore}/100)
            </div>
          </Panel>

          <Panel variant="card">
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
          </Panel>

          <Panel variant="card">
            <div className="hg-metric-label">Blast Radius</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-cyan)' }}>
              {report.blastRadius.length} MODULE(S)
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)', marginTop: 4 }}>
              {report.blastRadius.map((b) => `${b.scope} (${b.files})`).join(' · ')}
            </div>
          </Panel>
        </div>

        <div className="hg-two-col">
          <Panel variant="card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Automated PR Gates
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {report.gates.map((gate) => {
                const badgeVariant =
                  gate.status === 'pass'
                    ? 'emerald'
                    : gate.status === 'fail'
                      ? 'rose'
                      : gate.status === 'skip'
                        ? 'muted'
                        : 'amber';
                return (
                  <Panel
                    key={gate.id}
                    variant="inset"
                    style={{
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
                      <Badge variant={badgeVariant}>{gate.status.toUpperCase()}</Badge>
                      <div style={{ color: 'var(--hg-text-dim)', fontSize: 10.5, marginTop: 3 }}>
                        {gate.durationMs}ms
                      </div>
                    </div>
                  </Panel>
                );
              })}
            </div>
          </Panel>

          <Panel variant="card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Agent &amp; Reviewer Thread ({comments.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
              <select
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
              <Textarea
                rows={2}
                placeholder="Add inline PR review note or agent directive…"
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
              />
              <Button variant="active" style={{ alignSelf: 'flex-end' }} onClick={submitComment}>
                Post Review Note
              </Button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {comments.map((c) => (
                <Panel key={c.id} variant="inset">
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
                </Panel>
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
