import { useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import type { CommitNode } from '../core/types';
import { ShieldIcon } from './Icons';
import { AlertBanner, Button, Panel, Textarea } from './ui';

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
        <Panel layout="row">
          <div>
            <div className="hg-row">
              <ShieldIcon size={16} />
              <span className="hg-title-lg">
                Secret &amp; Shannon Entropy Gate ({commit.shortSha})
              </span>
            </div>
            <div className="hg-copy-sm hg-mt-4">
              Runs deterministic rule + Shannon entropy scanning locally with zero network egress.
              Shared with <span className="mono">hypergit secret-check</span> and MCP{' '}
              <span className="mono">hypergit_secret_check</span>.
            </div>
          </div>
          <Button onClick={onRunCliSecretCheck}>Run CLI / MCP</Button>
        </Panel>

        <div className="hg-card-grid">
          <Panel>
            <div className="hg-metric-label">Gate Status</div>
            <div
              className={`hg-metric-value ${commitReport.passed ? 'hg-tone-emerald' : 'hg-tone-rose'}`}
            >
              {commitReport.passed ? 'PASS' : 'BLOCKED'}
            </div>
          </Panel>
          <Panel>
            <div className="hg-metric-label">Critical / High</div>
            <div className="hg-metric-value hg-tone-rose">
              {commitReport.criticalCount} / {commitReport.highCount}
            </div>
          </Panel>
          <Panel>
            <div className="hg-metric-label">Lines Inspected</div>
            <div className="hg-metric-value hg-tone-cyan">{commitReport.scannedLines}</div>
          </Panel>
        </div>

        <div className="hg-two-col">
          <Panel>
            <div className="hg-pane-title hg-section-heading">
              Revision Findings ({commitReport.findings.length})
            </div>
            {commitReport.findings.length === 0 ? (
              <AlertBanner variant="success">
                Zero leaked credentials or high-entropy secrets detected in {commit.shortSha}.
              </AlertBanner>
            ) : (
              <div className="hg-stack">
                {commitReport.findings.map((f) => (
                  <Panel key={f.id} variant="danger">
                    <div className="hg-row-between">
                      <span className="mono hg-tone-rose hg-fw-bold">
                        [{f.severity}] {f.ruleId} · {f.title}
                      </span>
                      <span className="mono hg-copy-xs hg-tone-amber">H = {f.entropy} bits</span>
                    </div>
                    <div className="mono hg-meta-line hg-tone-primary hg-mt-6">
                      {f.file}:{f.line} → <span className="hg-tone-cyan">{f.redactedPreview}</span>
                    </div>
                    <div className="hg-copy-sm hg-mt-6">Remediation: {f.remediation}</div>
                  </Panel>
                ))}
              </div>
            )}
          </Panel>

          <Panel>
            <div className="hg-row-between hg-section-heading">
              <span className="hg-pane-title">Interactive Secret Probe</span>
              <Button size="sm" onClick={injectSampleLeak}>
                Test Sample Key
              </Button>
            </div>
            <Textarea
              rows={5}
              mono
              aria-label="Interactive secret probe input"
              value={probeInput}
              onChange={(e) => setProbeInput(e.target.value)}
            />
            <div className="hg-mt-10">
              {probeReport.findings.length === 0 ? (
                <div className="mono hg-meta-line hg-tone-emerald">
                  ✓ Probe clean ({probeReport.scannedLines} lines checked)
                </div>
              ) : (
                probeReport.findings.map((hit) => (
                  <AlertBanner
                    key={hit.id}
                    variant="error"
                    compact
                    className="mono hg-probe-hit"
                  >
                    [{hit.severity}] {hit.ruleId} line {hit.line}: {hit.redactedPreview} (H=
                    {hit.entropy})
                  </AlertBanner>
                ))
              )}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
