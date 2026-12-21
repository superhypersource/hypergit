import { useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode } from '../core/types';
import { DEFAULT_SECRET_PROBE_INPUT } from '../core/workbenchState';
import { ShieldIcon } from './Icons';

interface SecretCheckViewProps {
  commit: CommitNode;
  onRunCliSecretCheck: () => void;
  probeInput?: string;
  onProbeInputChange?: (value: string) => void;
  onOpenFileInDiff?: (filePath: string) => void;
}

export function SecretCheckView({
  commit,
  onRunCliSecretCheck,
  probeInput: controlledProbeInput,
  onProbeInputChange,
  onOpenFileInDiff
}: SecretCheckViewProps) {
  const [localProbeInput, setLocalProbeInput] = useState(DEFAULT_SECRET_PROBE_INPUT);
  const probeInput = controlledProbeInput ?? localProbeInput;
  const setProbeInput = onProbeInputChange ?? setLocalProbeInput;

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
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldIcon size={16} />
              <span style={{ fontSize: 15, fontWeight: 600 }}>
                Secret &amp; Shannon Entropy Gate ({commit.shortSha})
              </span>
            </div>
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
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Revision Findings ({commitReport.findings.length})
            </div>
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
                      {onOpenFileInDiff ? (
                        <button
                          type="button"
                          className="mono hg-file-link"
                          style={{ fontSize: 11.5 }}
                          onClick={() => onOpenFileInDiff(f.file)}
                          title={`Open ${f.file} in Diff Viewer`}
                        >
                          {f.file}:{f.line}
                        </button>
                      ) : (
                        <span>
                          {f.file}:{f.line}
                        </span>
                      )}{' '}
                      → <span style={{ color: 'var(--hg-cyan)' }}>{f.redactedPreview}</span>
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
              <span className="hg-pane-title">Interactive Secret Probe</span>
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={injectSampleLeak}
              >
                Test Sample Key
              </button>
            </div>
            <textarea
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
            <div style={{ marginTop: 10 }}>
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
