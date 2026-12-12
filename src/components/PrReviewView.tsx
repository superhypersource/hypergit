import { useState } from 'react';
import type {
  CommitNode,
  PrReviewComment,
  PrReviewReport,
  RepoSnapshot,
  SecretScanReport
} from '../core/types';
import { PrIcon, ShieldIcon } from './Icons';
import { Badge, Button, Panel, Select, Textarea } from './ui';

interface PrReviewViewProps {
  repo: RepoSnapshot;
  headCommit: CommitNode;
  secretReport: SecretScanReport;
  report: PrReviewReport;
  secretRemediated: boolean;
  onToggleSecretRemediation: () => void;
  onRunCliPrReview: () => void;
}

export function PrReviewView({
  repo,
  headCommit,
  secretReport,
  report,
  secretRemediated,
  onToggleSecretRemediation,
  onRunCliPrReview
}: PrReviewViewProps) {
  const [comments, setComments] = useState<PrReviewComment[]>(repo.pr.comments);
  const [draftBody, setDraftBody] = useState('');
  const [draftFile, setDraftFile] = useState(headCommit.files[0]?.path ?? 'src/core/engine.ts');
  const [decision, setDecision] = useState<'pending' | 'approved'>('pending');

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

  const riskToneClass =
    report.riskLevel === 'BLOCKED'
      ? 'hg-tone-rose'
      : report.riskLevel === 'ELEVATED'
        ? 'hg-tone-amber'
        : 'hg-tone-emerald';

  return (
    <div className="hg-panel-scroll">
      <div className="hg-container">
        <Panel layout="row">
          <div>
            <div className="hg-row hg-row-wrap">
              <PrIcon size={16} />
              <span className="mono hg-tone-cyan hg-fw-bold">PR #{report.number}</span>
              <span className="hg-title-lg">{report.title}</span>
            </div>
            <div className="mono hg-meta-line hg-mt-6">
              {report.headRef} → {report.baseRef} · {report.filesChanged} files ·{' '}
              <span className="hg-tone-emerald">+{report.additions}</span>{' '}
              <span className="hg-tone-rose">-{report.deletions}</span>
            </div>
            <p className="hg-pr-summary">{repo.pr.summary}</p>
          </div>

          <div className="hg-row hg-row-wrap">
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
          <Panel>
            <div className="hg-metric-label">Merge Readiness</div>
            <div className={`hg-metric-value ${riskToneClass}`}>
              {report.mergeable ? 'READY' : 'BLOCKED'}
            </div>
            <div className="hg-meta-line hg-mt-4">
              Risk level: {report.riskLevel} ({report.riskScore}/100)
            </div>
          </Panel>

          <Panel>
            <div className="hg-metric-label">Secret Gate</div>
            <div
              className={`hg-metric-value ${secretReport.passed ? 'hg-tone-emerald' : 'hg-tone-rose'}`}
            >
              {secretReport.passed ? '0 LEAKS' : `${secretReport.findings.length} ALERT`}
            </div>
            <div className="hg-meta-line hg-mt-4">
              Scanned {secretReport.scannedLines} diff line(s)
            </div>
          </Panel>

          <Panel>
            <div className="hg-metric-label">Blast Radius</div>
            <div className="hg-metric-value hg-tone-cyan">
              {report.blastRadius.length} MODULE(S)
            </div>
            <div className="hg-meta-line hg-mt-4">
              {report.blastRadius.map((b) => `${b.scope} (${b.files})`).join(' · ')}
            </div>
          </Panel>
        </div>

        <div className="hg-two-col">
          <Panel>
            <div className="hg-pane-title hg-section-heading">Automated PR Gates</div>
            <div className="hg-stack-md">
              {report.gates.map((gate) => {
                const badgeVariant =
                  gate.status === 'pass'
                    ? 'emerald'
                    : gate.status === 'fail'
                      ? 'rose'
                      : gate.status === 'skip'
                        ? 'neutral'
                        : 'amber';
                return (
                  <Panel key={gate.id} variant="subcard" className="hg-gate-row">
                    <div>
                      <div className="hg-title-sm">{gate.label}</div>
                      <div className="hg-meta-line hg-tone-secondary hg-mt-2">{gate.detail}</div>
                    </div>
                    <div className="mono hg-text-right hg-shrink-0">
                      <Badge variant={badgeVariant} size="xs" uppercase>
                        {gate.status}
                      </Badge>
                      <div className="hg-meta-xs hg-mt-2">{gate.durationMs}ms</div>
                    </div>
                  </Panel>
                );
              })}
            </div>
          </Panel>

          <Panel>
            <div className="hg-pane-title hg-section-heading">
              Agent &amp; Reviewer Thread ({comments.length})
            </div>
            <div className="hg-stack-md hg-mb-12">
              <Select
                fullWidth
                aria-label="Target file for review note"
                value={draftFile}
                onChange={(e) => setDraftFile(e.target.value)}
              >
                {headCommit.files.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                  </option>
                ))}
              </Select>
              <Textarea
                rows={2}
                placeholder="Add inline PR review note or agent directive…"
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
              />
              <Button variant="primary" className="hg-align-end" onClick={submitComment}>
                Post Review Note
              </Button>
            </div>

            <div className="hg-stack-md">
              {comments.map((c) => (
                <Panel key={c.id} variant="subcard">
                  <div className="mono hg-comment-meta">
                    <span className={c.role === 'agent' ? 'hg-tone-cyan' : 'hg-tone-violet'}>
                      {c.author} ({c.role})
                    </span>
                    <span>{c.timestamp}</span>
                  </div>
                  <div className="mono hg-meta-xs hg-mt-2">
                    {c.file}:{c.line}
                  </div>
                  <div className="hg-comment-body">{c.body}</div>
                </Panel>
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
