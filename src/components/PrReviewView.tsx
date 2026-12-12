import { useEffect, useMemo, useState } from 'react';
import {
  analyzeSecretRisk,
  DEFAULT_AGENT_MAX_ITERATIONS,
  evaluatePrReview,
  redactSensitiveText,
  runBoundedAgentReview
} from '../core/engine';
import type {
  AgentReviewDirectiveResponse,
  CommitNode,
  ExecutionTrace,
  PrReviewComment,
  PrReviewReport,
  RepoSnapshot
} from '../core/types';
import { PrIcon, ShieldIcon } from './Icons';

interface PrReviewViewProps {
  repo: RepoSnapshot;
  headCommit: CommitNode;
  secretRemediated: boolean;
  onToggleSecretRemediation: () => void;
  onRunCliPrReview: () => void;
  bridgeUrl?: string | null;
  onBridgeStatusChange?: (status: 'live' | 'error') => void;
  onUpdateCheckResults?: (checkResults: RepoSnapshot['checkResults']) => void;
}

export function PrReviewView({
  repo,
  headCommit,
  secretRemediated,
  onToggleSecretRemediation,
  onRunCliPrReview,
  bridgeUrl,
  onBridgeStatusChange,
  onUpdateCheckResults
}: PrReviewViewProps) {
  const [comments, setComments] = useState<PrReviewComment[]>(repo.pr.comments);
  const [draftBody, setDraftBody] = useState('');
  const [draftFile, setDraftFile] = useState(headCommit.files[0]?.path ?? 'src/core/engine.ts');
  const [decision, setDecision] = useState<'pending' | 'approved'>('pending');
  const [agentRunning, setAgentRunning] = useState(false);
  const [latestTrace, setLatestTrace] = useState<ExecutionTrace | null>(null);
  const [redactionNotice, setRedactionNotice] = useState<string | null>(null);
  const [refreshedReport, setRefreshedReport] = useState<PrReviewReport | null>(null);

  useEffect(() => {
    setComments(repo.pr.comments);
    setLatestTrace(null);
    setRedactionNotice(null);
    setRefreshedReport(null);
    setDecision('pending');
  }, [repo.id, repo.pr.comments]);

  useEffect(() => {
    if (headCommit.files.length > 0 && !headCommit.files.some((f) => f.path === draftFile)) {
      setDraftFile(headCommit.files[0].path);
    }
  }, [draftFile, headCommit.files]);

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

  const computedReport = useMemo(
    () => evaluatePrReview(repo, effectiveCommit, secretReport),
    [repo, effectiveCommit, secretReport]
  );

  const report = refreshedReport ?? computedReport;

  const submitComment = async () => {
    const rawBody = draftBody.trim();
    if (!rawBody || agentRunning) return;

    // Pre-egress secret redaction before any local or bridge agent directive call
    const directiveRedaction = redactSensitiveText(rawBody);
    const sanitizedDirective = directiveRedaction.sanitizedText;

    const humanComment: PrReviewComment = {
      id: `c-user-${Date.now()}`,
      author: 'reviewer',
      role: 'human',
      file: draftFile,
      line: 1,
      severity: 'note',
      body: sanitizedDirective,
      timestamp: 'just now'
    };

    setComments((prev) => [humanComment, ...prev]);
    setDraftBody('');
    setAgentRunning(true);

    try {
      let agentResponse: AgentReviewDirectiveResponse;

      if (bridgeUrl) {
        try {
          const res = await fetch(`${bridgeUrl}/api/agent/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              directive: sanitizedDirective,
              file: draftFile,
              rev: effectiveCommit.shortSha,
              maxIterations: DEFAULT_AGENT_MAX_ITERATIONS,
              verify: true
            })
          });
          if (!res.ok) {
            throw new Error(`Bridge returned HTTP ${res.status}`);
          }
          agentResponse = (await res.json()) as AgentReviewDirectiveResponse;
          onBridgeStatusChange?.('live');
        } catch {
          onBridgeStatusChange?.('error');
          const effectiveRepo: RepoSnapshot = {
            ...repo,
            commits: [effectiveCommit, ...repo.commits.slice(1)]
          };
          agentResponse = runBoundedAgentReview(effectiveRepo, {
            directive: sanitizedDirective,
            file: draftFile,
            rev: effectiveCommit.shortSha,
            maxIterations: DEFAULT_AGENT_MAX_ITERATIONS
          });
        }
      } else {
        const effectiveRepo: RepoSnapshot = {
          ...repo,
          commits: [effectiveCommit, ...repo.commits.slice(1)]
        };
        agentResponse = runBoundedAgentReview(effectiveRepo, {
          directive: sanitizedDirective,
          file: draftFile,
          rev: effectiveCommit.shortSha,
          maxIterations: DEFAULT_AGENT_MAX_ITERATIONS
        });
      }

      const totalRedacted = directiveRedaction.redactedCount + agentResponse.redactedCount;
      setRedactionNotice(
        totalRedacted > 0
          ? `Pre-egress secret gate redacted ${totalRedacted} HIGH/CRITICAL secret match(es) before agent dispatch.`
          : null
      );
      setLatestTrace(agentResponse.trace);
      if (agentResponse.checkResults) {
        onUpdateCheckResults?.(agentResponse.checkResults);
      }
      if (agentResponse.prReport) {
        setRefreshedReport(agentResponse.prReport);
      }
      if (agentResponse.comments.length > 0) {
        setComments((prev) => [...[...agentResponse.comments].reverse(), ...prev]);
      }
    } finally {
      setAgentRunning(false);
    }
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
                onClick={() => {
                  setRefreshedReport(null);
                  onToggleSecretRemediation();
                }}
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
                const statusLabel =
                  gate.status === 'skip' && gate.skipReason
                    ? `SKIP (${gate.skipReason.toUpperCase()})`
                    : gate.status.toUpperCase();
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
                        {statusLabel}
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
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 10,
                gap: 8
              }}
            >
              <div className="hg-pane-title">Agent &amp; Reviewer Thread ({comments.length})</div>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--hg-text-muted)' }}>
                {bridgeUrl ? 'Bridge:live · max 3 turns' : 'Local:sim · max 3 turns'}
              </span>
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
              <textarea
                rows={2}
                placeholder="Add inline PR review note or bounded agent directive (secrets auto-redacted)…"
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
                disabled={agentRunning || !draftBody.trim()}
                onClick={() => void submitComment()}
              >
                {agentRunning ? 'Running Agent Loop…' : 'Run Agent Directive'}
              </button>
            </div>

            {redactionNotice && (
              <div
                style={{
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'var(--hg-rose-soft)',
                  border: '1px solid rgba(251, 113, 133, 0.35)',
                  color: '#fecdd3',
                  fontSize: 11.5,
                  marginBottom: 10
                }}
              >
                {redactionNotice}
              </div>
            )}

            {latestTrace && (
              <div
                className="mono"
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-subtle)',
                  marginBottom: 10,
                  fontSize: 11
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    color: 'var(--hg-text-muted)',
                    marginBottom: 4
                  }}
                >
                  <span>
                    Trace <strong style={{ color: 'var(--hg-cyan)' }}>{latestTrace.traceId}</strong>
                  </span>
                  <span>
                    Turns: {latestTrace.iteration}/{latestTrace.maxIterations}
                  </span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {latestTrace.spans.map((s, idx) => (
                    <span
                      key={`${s.name}-${idx}`}
                      style={{
                        padding: '2px 6px',
                        borderRadius: 4,
                        background: 'rgba(255, 255, 255, 0.04)',
                        color:
                          s.status === 'ok'
                            ? 'var(--hg-emerald)'
                            : s.status === 'error'
                              ? 'var(--hg-rose)'
                              : 'var(--hg-text-muted)'
                      }}
                    >
                      {s.name} ({s.durationMs}ms)
                    </span>
                  ))}
                </div>
              </div>
            )}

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
                    <span>
                      {c.traceId ? `${c.traceId} · ` : ''}
                      {c.timestamp}
                    </span>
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
