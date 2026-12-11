import { useId, useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode } from '../core/types';
import { ShieldIcon } from './Icons';

interface SecretCheckViewProps {
  commit: CommitNode;
  onRunCliSecretCheck: () => void;
}

export function SecretCheckView({ commit, onRunCliSecretCheck }: SecretCheckViewProps) {
  const [probeInput, setProbeInput] = useState(
    'const HYPERGIT_ENV = process.env.HYPERGIT_TOKEN;\n// Paste a config line or key snippet here to test Shannon entropy + rule matching.'
  );
  const probeTextareaId = useId();

  const commitReport = useMemo(
    () => analyzeSecretRisk(commit.files, { commitSha: commit.shortSha }),
    [commit]
  );

  const probeReport = useMemo(
    () => analyzeSecretRisk([], { rawSnippet: probeInput }),
    [probeInput]
  );

  const injectSampleLeak = () => {
    const sample = ['ghp_', 'TestEntropyProbe2026XyZ9911'].join('');
    setProbeInput(`const DEV_API_KEY = "${sample}";\nconst SAFE_URL = "https://superhypersource.org";`);
  };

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
              style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            >
              <ShieldIcon size={16} />
              <span>Secret &amp; Shannon Entropy Gate ({commit.shortSha})</span>
            </h1>
            <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 4 }}>
              Runs deterministic rule + Shannon entropy scanning locally with zero network egress.
              Shared with <span className="mono">hypergit secret-check</span> and MCP{' '}
              <span className="mono">hypergit_secret_check</span>.
            </div>
          </div>
          <button type="button" className="hg-pill-btn" onClick={onRunCliSecretCheck}>
            Run CLI / MCP
          </button>
        </div>

        <div className="hg-card-grid">
          <div className="hg-card">
            <div className="hg-metric-label">Gate Status</div>
            <div
              className="hg-metric-value"
              style={{ color: commitReport.passed ? 'var(--hg-emerald)' : 'var(--hg-rose)' }}
            >
              {commitReport.passed ? 'PASS' : 'BLOCKED'}
            </div>
          </div>
          <div className="hg-card">
            <div className="hg-metric-label">Critical / High</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-rose)' }}>
              {commitReport.criticalCount} / {commitReport.highCount}
            </div>
          </div>
          <div className="hg-card">
            <div className="hg-metric-label">Lines Inspected</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-cyan)' }}>
              {commitReport.scannedLines}
            </div>
          </div>
        </div>

        <div className="hg-two-col">
          <div className="hg-card">
            <h2 className="hg-pane-title" style={{ marginBottom: 10 }}>
              Revision Findings ({commitReport.findings.length})
            </h2>
            {commitReport.findings.length === 0 ? (
              <div
                style={{
                  padding: 16,
                  borderRadius: 6,
                  background: 'var(--hg-emerald-soft)',
                  border: '1px solid rgba(52, 211, 153, 0.3)',
                  color: 'var(--hg-emerald)'
                }}
              >
                Zero leaked credentials or high-entropy secrets detected in {commit.shortSha}.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {commitReport.findings.map((f) => (
                  <div
                    key={f.id}
                    style={{
                      padding: 12,
                      borderRadius: 6,
                      background: 'var(--hg-bg-void)',
                      border: '1px solid rgba(251, 113, 133, 0.35)'
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8
                      }}
                    >
                      <span className="mono" style={{ color: 'var(--hg-rose)', fontWeight: 700 }}>
                        [{f.severity}] {f.ruleId} · {f.title}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--hg-amber)' }}>
                        H = {f.entropy} bits
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                      {f.file}:{f.line} → <span style={{ color: 'var(--hg-cyan)' }}>{f.redactedPreview}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 6 }}>
                      Remediation: {f.remediation}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="hg-card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 10
              }}
            >
              <h2 className="hg-pane-title">Interactive Secret Probe</h2>
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={injectSampleLeak}
              >
                Test Sample Key
              </button>
            </div>
            <label htmlFor={probeTextareaId} className="hg-sr-only">
              Code or configuration snippet to scan for secrets
            </label>
            <textarea
              id={probeTextareaId}
              rows={5}
              value={probeInput}
              onChange={(e) => setProbeInput(e.target.value)}
              className="mono"
              style={{
                width: '100%',
                padding: 10,
                borderRadius: 6,
                background: 'var(--hg-bg-void)',
                border: '1px solid var(--hg-border-default)',
                fontSize: 12,
                outline: 'none'
              }}
            />
            <div role="status" aria-live="polite" style={{ marginTop: 10 }}>
              {probeReport.findings.length === 0 ? (
                <div className="mono" style={{ fontSize: 11.5, color: 'var(--hg-emerald)' }}>
                  ✓ Probe clean ({probeReport.scannedLines} lines checked)
                </div>
              ) : (
                probeReport.findings.map((hit) => (
                  <div
                    key={hit.id}
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      color: 'var(--hg-rose)',
                      padding: '6px 8px',
                      background: 'var(--hg-rose-soft)',
                      borderRadius: 4,
                      marginTop: 6
                    }}
                  >
                    [{hit.severity}] {hit.ruleId} line {hit.line}: {hit.redactedPreview} (H={hit.entropy})
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
