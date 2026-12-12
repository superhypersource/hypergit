import { useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode } from '../core/types';
import { ShieldIcon } from './Icons';
import { Badge, Button, Panel, Textarea } from './ui';

interface SecretCheckViewProps {
  commit: CommitNode;
  onRunCliSecretCheck: () => void;
}

export function SecretCheckView({ commit, onRunCliSecretCheck }: SecretCheckViewProps) {
  const [probeInput, setProbeInput] = useState(
    'const HYPERGIT_ENV = process.env.HYPERGIT_TOKEN;\n// Paste a config line or key snippet here to test Shannon entropy + rule matching.'
  );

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
        <Panel
          variant="card"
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
          <Button onClick={onRunCliSecretCheck}>Run CLI / MCP</Button>
        </Panel>

        <div className="hg-card-grid">
          <Panel variant="card">
            <div className="hg-metric-label">Gate Status</div>
            <div
              className="hg-metric-value"
              style={{ color: commitReport.passed ? 'var(--hg-emerald)' : 'var(--hg-rose)' }}
            >
              {commitReport.passed ? 'PASS' : 'BLOCKED'}
            </div>
          </Panel>
          <Panel variant="card">
            <div className="hg-metric-label">Critical / High</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-rose)' }}>
              {commitReport.criticalCount} / {commitReport.highCount}
            </div>
          </Panel>
          <Panel variant="card">
            <div className="hg-metric-label">Lines Inspected</div>
            <div className="hg-metric-value" style={{ color: 'var(--hg-cyan)' }}>
              {commitReport.scannedLines}
            </div>
          </Panel>
        </div>

        <div className="hg-two-col">
          <Panel variant="card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              Revision Findings ({commitReport.findings.length})
            </div>
            {commitReport.findings.length === 0 ? (
              <Panel variant="success">
                Zero leaked credentials or high-entropy secrets detected in {commit.shortSha}.
              </Panel>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {commitReport.findings.map((f) => (
                  <Panel
                    key={f.id}
                    variant="inset"
                    style={{ padding: 12, borderColor: 'var(--hg-rose-border)' }}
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
                      <Badge variant="amber">H = {f.entropy} bits</Badge>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                      {f.file}:{f.line} → <span style={{ color: 'var(--hg-cyan)' }}>{f.redactedPreview}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 6 }}>
                      Remediation: {f.remediation}
                    </div>
                  </Panel>
                ))}
              </div>
            )}
          </Panel>

          <Panel variant="card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 10
              }}
            >
              <span className="hg-pane-title">Interactive Secret Probe</span>
              <Button size="sm" onClick={injectSampleLeak}>
                Test Sample Key
              </Button>
            </div>
            <Textarea
              rows={5}
              mono
              value={probeInput}
              onChange={(e) => setProbeInput(e.target.value)}
            />
            <div style={{ marginTop: 10 }}>
              {probeReport.findings.length === 0 ? (
                <div className="mono" style={{ fontSize: 11.5, color: 'var(--hg-emerald)' }}>
                  ✓ Probe clean ({probeReport.scannedLines} lines checked)
                </div>
              ) : (
                probeReport.findings.map((hit) => (
                  <Panel
                    key={hit.id}
                    variant="alert"
                    padding="sm"
                    className="mono"
                    style={{ fontSize: 11.5, color: 'var(--hg-rose)', marginTop: 6 }}
                  >
                    [{hit.severity}] {hit.ruleId} line {hit.line}: {hit.redactedPreview} (H={hit.entropy})
                  </Panel>
                ))
              )}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
