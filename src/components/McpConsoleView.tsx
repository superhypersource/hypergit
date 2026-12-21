import { useCallback, useEffect, useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import { executeBridgeAction } from '../core/gitBrowserConnector';
import type { HyperActionName, HyperActionResult, RepoSnapshot } from '../core/types';
import { CopyCodeBlock, formatCliCommand } from './CopyCodeBlock';
import { McpIcon } from './Icons';

export type BridgeConnectionStatus = 'probing' | 'connected' | 'offline';

interface McpConsoleViewProps {
  repo: RepoSnapshot;
  selectedAction: HyperActionName;
  onSelectAction: (action: HyperActionName) => void;
  selectedSha: string;
  bridgeUrl: string;
  bridgeToken?: string;
  bridgeStatus: BridgeConnectionStatus;
  bridgeError: string | null;
  demoMode: boolean;
  onEnableDemoMode: () => void;
  onRetryBridge: () => void;
  onBridgeError?: (message: string) => void;
}

const ACTION_CATALOG: { id: HyperActionName; cli: string; mcp: string; desc: string }[] = [
  {
    id: 'inspect_repo',
    cli: 'hypergit inspect --json',
    mcp: 'hypergit_inspect_repo',
    desc: 'HEAD, branches, license, and working tree status'
  },
  {
    id: 'visual_diff',
    cli: 'hypergit diff <rev> --tui',
    mcp: 'hypergit_visual_diff',
    desc: 'Structured hunk diff and file statistics'
  },
  {
    id: 'branch_graph',
    cli: 'hypergit graph --tui',
    mcp: 'hypergit_branch_graph',
    desc: 'Deterministic topological DAG lane graph'
  },
  {
    id: 'pr_review',
    cli: 'hypergit pr-review --json',
    mcp: 'hypergit_pr_review',
    desc: 'Risk matrix, blast radius, and automated PR gates'
  },
  {
    id: 'secret_check',
    cli: 'hypergit secret-check --json',
    mcp: 'hypergit_secret_check',
    desc: 'Shannon entropy and pattern leak scanner'
  }
];

export function McpConsoleView({
  repo,
  selectedAction,
  onSelectAction,
  selectedSha,
  bridgeUrl,
  bridgeToken,
  bridgeStatus,
  bridgeError,
  demoMode,
  onEnableDemoMode,
  onRetryBridge,
  onBridgeError
}: McpConsoleViewProps) {
  const [outputTab, setOutputTab] = useState<'tui' | 'mcp' | 'agents'>('mcp');
  const [agentTarget, setAgentTarget] = useState<'opencode' | 'REA' | 'Gemini CLI'>('opencode');
  const [liveResult, setLiveResult] = useState<HyperActionResult | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [runNonce, setRunNonce] = useState(0);

  const isLiveBridge = bridgeStatus === 'connected' && !demoMode;

  const actionParams = useMemo(() => {
    const shortRev = selectedSha ? selectedSha.slice(0, 7) : undefined;
    if (selectedAction === 'visual_diff' || selectedAction === 'secret_check') {
      return shortRev ? { rev: shortRev } : {};
    }
    return {};
  }, [selectedAction, selectedSha]);

  const demoResult = useMemo(
    () => (demoMode ? executeHyperAction(repo, selectedAction, actionParams) : null),
    [demoMode, repo, selectedAction, actionParams]
  );

  const triggerRerun = useCallback(() => {
    setRunNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!isLiveBridge) {
      setLiveResult(null);
      setLiveError(null);
      setLiveLoading(false);
      return;
    }

    const controller = new AbortController();
    setLiveLoading(true);
    setLiveError(null);

    void executeBridgeAction(bridgeUrl, selectedAction, actionParams, {
      token: bridgeToken,
      signal: controller.signal
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setLiveResult(res);
          setLiveLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        setLiveResult(null);
        setLiveError(message);
        setLiveLoading(false);
        onBridgeError?.(message);
      });

    return () => controller.abort();
  }, [isLiveBridge, bridgeUrl, bridgeToken, selectedAction, actionParams, runNonce, onBridgeError]);

  const activeCatalogItem = useMemo(
    () => ACTION_CATALOG.find((item) => item.id === selectedAction) ?? ACTION_CATALOG[0],
    [selectedAction]
  );

  const result = isLiveBridge ? liveResult : demoMode ? demoResult : null;

  const mcpRequestJson = useMemo(() => {
    const args: Record<string, unknown> = { ...actionParams };
    if (demoMode) {
      args.demo = true;
    }
    return JSON.stringify(
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: result?.mcpTool ?? activeCatalogItem.mcp,
          arguments: args
        }
      },
      null,
      2
    );
  }, [actionParams, activeCatalogItem.mcp, demoMode, result?.mcpTool]);

  const mcpResponseJson = useMemo(() => {
    if (liveLoading) {
      return '// Executing via POST /api/action on local hypergit bridge…';
    }
    if (liveError) {
      return JSON.stringify(
        {
          jsonrpc: '2.0',
          id: 42,
          error: {
            code: -32603,
            message: liveError
          }
        },
        null,
        2
      );
    }
    if (!result) {
      return JSON.stringify(
        {
          jsonrpc: '2.0',
          id: 42,
          error: {
            code: -32000,
            message:
              bridgeError ??
              'Local hypergit bridge is offline. Start `hypergit bridge --repo .` or enable Demo Mode explicitly.'
          }
        },
        null,
        2
      );
    }
    return JSON.stringify(
      {
        jsonrpc: '2.0',
        id: 42,
        result: {
          content: [{ type: 'text', text: result.tuiText }],
          structuredContent: result.data,
          ...(demoMode ? { simulation: 'offline-demo' } : { transport: 'bridge-http-action' })
        }
      },
      null,
      2
    );
  }, [bridgeError, demoMode, liveError, liveLoading, result]);

  const agentConfigSnippet = useMemo(() => {
    const serverEntry = {
      command: 'npx',
      args: ['@superhypersource/hypergit', 'mcp', '--repo', '.']
    };
    if (agentTarget === 'opencode') {
      return JSON.stringify({ mcp: { hypergit: { type: 'local', ...serverEntry } } }, null, 2);
    }
    if (agentTarget === 'REA') {
      return JSON.stringify({ tools: { mcpServers: { hypergit: serverEntry } } }, null, 2);
    }
    return JSON.stringify({ mcpServers: { hypergit: serverEntry } }, null, 2);
  }, [agentTarget]);

  const publicCliCommand = useMemo(
    () => formatCliCommand(result?.cliCommand ?? activeCatalogItem.cli),
    [activeCatalogItem.cli, result?.cliCommand]
  );

  return (
    <div className="hg-panel-scroll">
      <div className="hg-container">
        <div
          className="hg-card"
          style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12 }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <McpIcon size={16} />
              <span style={{ fontSize: 15, fontWeight: 600 }}>
                Agent &amp; MCP Native Parity Console
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 4 }}>
              Every Git action executes through the shared HyperGit engine—routed via{' '}
              <span className="mono">POST /api/action</span> when the local bridge is live, or via
              explicit offline Demo Mode for static preview—identical across the Web UI, Node CLI,
              and stdio MCP server for <span className="mono">opencode</span>,{' '}
              <span className="mono">REA</span>, and <span className="mono">Gemini CLI</span>.
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {isLiveBridge ? (
              <>
                <span className="hg-badge-count ok">Bridge POST /api/action · live</span>
                <button type="button" className="hg-pill-btn" onClick={triggerRerun} disabled={liveLoading}>
                  {liveLoading ? 'Running…' : 'Re-run'}
                </button>
              </>
            ) : demoMode ? (
              <span
                className="hg-badge-count"
                style={{
                  background: 'rgba(251, 191, 36, 0.14)',
                  color: 'var(--hg-amber)',
                  border: '1px solid rgba(251, 191, 36, 0.35)'
                }}
              >
                Offline Demo Simulation
              </span>
            ) : (
              <>
                <span className="hg-badge-count alert">
                  {bridgeStatus === 'probing' ? 'Bridge: probing…' : 'Bridge: offline'}
                </span>
                <button type="button" className="hg-pill-btn" onClick={onRetryBridge}>
                  Retry Bridge
                </button>
                <button type="button" className="hg-pill-btn" onClick={onEnableDemoMode}>
                  Enable Demo Mode
                </button>
              </>
            )}
            {result && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
                {result.executionMs}ms
              </span>
            )}
          </div>
        </div>

        {!isLiveBridge && !demoMode && (
          <div
            className="hg-card"
            role="status"
            style={{
              borderColor: 'rgba(251, 113, 133, 0.4)',
              background: 'rgba(251, 113, 133, 0.08)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10
            }}
          >
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-primary)' }}>
              <strong style={{ color: 'var(--hg-rose)' }}>Live bridge disconnected.</strong>{' '}
              Start <span className="mono">node dist-cli/cli/hypergit.js bridge --repo .</span> to execute live
              actions via <span className="mono">POST {bridgeUrl}/api/action</span>, or explicitly switch to
              Demo Mode for offline simulation.
              {bridgeError && (
                <div className="mono" style={{ fontSize: 11, color: 'var(--hg-rose)', marginTop: 4 }}>
                  {bridgeError}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="hg-pill-btn" onClick={onRetryBridge}>
                Retry Now
              </button>
              <button type="button" className="hg-pill-btn active" onClick={onEnableDemoMode}>
                Switch to Demo Mode
              </button>
            </div>
          </div>
        )}

        {liveError && isLiveBridge && (
          <div
            className="hg-card"
            role="alert"
            style={{
              borderColor: 'rgba(251, 113, 133, 0.4)',
              background: 'rgba(251, 113, 133, 0.08)',
              fontSize: 12.5,
              color: 'var(--hg-rose)'
            }}
          >
            Bridge action error: {liveError}
          </div>
        )}

        <div className="hg-two-col">
          <div className="hg-card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              5 Native Git Actions
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ACTION_CATALOG.map((item) => {
                const active = item.id === selectedAction;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectAction(item.id)}
                    style={{
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: 6,
                      background: active ? 'var(--hg-cyan-soft)' : 'var(--hg-bg-void)',
                      border: `1px solid ${active ? 'var(--hg-cyan)' : 'var(--hg-border-subtle)'}`
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap'
                      }}
                    >
                      <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-cyan)' }}>
                        {item.mcp}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
                        $ {item.cli}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 4 }}>
                      {item.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="hg-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8
              }}
            >
              <div className="hg-nav-tabs">
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'mcp' ? 'active' : ''}`}
                  onClick={() => setOutputTab('mcp')}
                >
                  MCP JSON-RPC
                </button>
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'tui' ? 'active' : ''}`}
                  onClick={() => setOutputTab('tui')}
                >
                  CLI / TUI Output
                </button>
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'agents' ? 'active' : ''}`}
                  onClick={() => setOutputTab('agents')}
                >
                  Agent Configs
                </button>
              </div>
              <CopyCodeBlock
                variant="inline"
                text={publicCliCommand}
                label="CLI command"
              />
            </div>

            {outputTab === 'tui' && (
              <CopyCodeBlock
                label="CLI / TUI Output"
                text={
                  liveLoading
                    ? 'Executing via POST /api/action…'
                    : result
                      ? result.tuiText
                      : liveError
                        ? `Bridge action error: ${liveError}`
                        : 'Bridge offline. Start `hypergit bridge --repo .` or enable Demo Mode to run actions.'
                }
              />
            )}

            {outputTab === 'mcp' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <CopyCodeBlock
                  label={
                    isLiveBridge
                      ? `Request (POST ${bridgeUrl}/api/action)`
                      : demoMode
                        ? 'Request (Offline Demo Simulation)'
                        : 'Request (Bridge Offline)'
                  }
                  text={mcpRequestJson}
                />
                <CopyCodeBlock
                  label={
                    isLiveBridge
                      ? 'Response (live bridge structuredContent)'
                      : demoMode
                        ? 'Response (offline demo simulation)'
                        : 'Response (offline error)'
                  }
                  text={mcpResponseJson}
                  maxHeight={280}
                />
              </div>
            )}

            {outputTab === 'agents' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(['opencode', 'REA', 'Gemini CLI'] as const).map((agent) => (
                    <button
                      key={agent}
                      type="button"
                      className={`hg-pill-btn ${agentTarget === agent ? 'active' : ''}`}
                      onClick={() => setAgentTarget(agent)}
                    >
                      {agent}
                    </button>
                  ))}
                </div>
                <CopyCodeBlock
                  label={`${agentTarget} MCP Config`}
                  text={agentConfigSnippet}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
