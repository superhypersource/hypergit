import { useEffect, useMemo, useRef, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { ActionParams, HyperActionName, HyperActionResult, RepoSnapshot } from '../core/types';
import { CopyCodeBlock, formatCliCommand } from './CopyCodeBlock';
import { McpIcon } from './Icons';

interface McpConsoleViewProps {
  repo: RepoSnapshot;
  selectedAction: HyperActionName;
  onSelectAction: (action: HyperActionName) => void;
  selectedSha: string;
  bridgeUrl?: string | null;
  bridgeToken?: string;
  onBridgeStatusChange?: (status: 'live' | 'error') => void;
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
  onBridgeStatusChange
}: McpConsoleViewProps) {
  const [outputTab, setOutputTab] = useState<'tui' | 'mcp' | 'agents'>('mcp');
  const [agentTarget, setAgentTarget] = useState<'opencode' | 'REA' | 'Gemini CLI'>('opencode');
  const requestSeqRef = useRef(0);
  const [requestId, setRequestId] = useState(1);
  const [runNonce, setRunNonce] = useState(0);
  const [liveResult, setLiveResult] = useState<HyperActionResult | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);

  const actionParams = useMemo<ActionParams>(() => {
    const rev = selectedSha.slice(0, 7);
    if (selectedAction === 'visual_diff' || selectedAction === 'secret_check') {
      return rev ? { rev } : {};
    }
    return {};
  }, [selectedAction, selectedSha]);

  const localResult = useMemo(
    () => executeHyperAction(repo, selectedAction, actionParams),
    [repo, selectedAction, actionParams]
  );

  useEffect(() => {
    requestSeqRef.current += 1;
    setRequestId(requestSeqRef.current);

    if (!bridgeUrl) {
      setLiveResult(null);
      setLiveLoading(false);
      setBridgeError(null);
      return;
    }

    const controller = new AbortController();
    setLiveLoading(true);
    setBridgeError(null);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (bridgeToken) {
      headers.Authorization = `Bearer ${bridgeToken}`;
    }

    void fetch(`${bridgeUrl}/api/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: selectedAction, params: actionParams }),
      signal: controller.signal
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Bridge returned HTTP ${res.status}`);
        }
        return (await res.json()) as HyperActionResult;
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setLiveResult(payload);
        setLiveLoading(false);
        onBridgeStatusChange?.('live');
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLiveResult(null);
        setLiveLoading(false);
        setBridgeError((err as Error).message || 'Failed to reach local bridge');
        onBridgeStatusChange?.('error');
      });

    return () => {
      controller.abort();
    };
  }, [actionParams, bridgeToken, bridgeUrl, onBridgeStatusChange, repo.id, runNonce, selectedAction]);

  const result = bridgeUrl && liveResult ? liveResult : localResult;
  const isLiveBridge = Boolean(bridgeUrl && liveResult && !bridgeError);

  const mcpRequestJson = useMemo(() => {
    const args: Record<string, unknown> = { ...actionParams };
    if (!isLiveBridge) {
      args.demo = true;
    }
    return JSON.stringify(
      {
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/call',
        params: {
          name: result.mcpTool,
          arguments: args
        }
      },
      null,
      2
    );
  }, [actionParams, isLiveBridge, requestId, result.mcpTool]);

  const mcpResponseJson = useMemo(
    () =>
      JSON.stringify(
        {
          jsonrpc: '2.0',
          id: requestId,
          result: {
            content: [{ type: 'text', text: result.tuiText }],
            structuredContent: result.data,
            trace: result.trace
          }
        },
        null,
        2
      ),
    [requestId, result]
  );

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
    () => formatCliCommand(result.cliCommand),
    [result.cliCommand]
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
              Every Git action executes through the shared HyperGit engine—identical across the
              Web UI, Node CLI, and stdio MCP server for{' '}
              <span className="mono">opencode</span>, <span className="mono">REA</span>, and{' '}
              <span className="mono">Gemini CLI</span>.
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={`hg-badge-count ${isLiveBridge ? 'ok' : ''}`}>
              {liveLoading
                ? 'Bridge:running…'
                : isLiveBridge
                  ? 'Bridge:live (POST /api/action)'
                  : 'Local:sim'}
            </span>
            <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
              req #{requestId} · {result.executionMs}ms
            </span>
            {bridgeUrl && (
              <button
                type="button"
                className="hg-pill-btn"
                disabled={liveLoading}
                onClick={() => setRunNonce((n) => n + 1)}
              >
                {liveLoading ? 'Executing…' : 'Re-run Live'}
              </button>
            )}
          </div>
        </div>

        {bridgeError && (
          <div
            className="hg-card"
            style={{
              background: 'var(--hg-rose-soft)',
              borderColor: 'rgba(251, 113, 133, 0.35)',
              color: '#fecdd3',
              fontSize: 12
            }}
          >
            Bridge call failed ({bridgeError}) — displaying local simulation output.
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

            {result.trace && (
              <div
                style={{
                  padding: '9px 11px',
                  borderRadius: 6,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6
                }}
              >
                <div
                  className="mono"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    fontSize: 11,
                    color: 'var(--hg-text-muted)'
                  }}
                >
                  <span>
                    ExecutionTrace <strong style={{ color: 'var(--hg-cyan)' }}>{result.trace.traceId}</strong>
                  </span>
                  <span>
                    iter {result.trace.iteration}/{result.trace.maxIterations}
                    {result.trace.truncated ? ' · TRUNCATED' : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {result.trace.spans.map((span, idx) => {
                    const statusColor =
                      span.status === 'ok'
                        ? 'var(--hg-emerald)'
                        : span.status === 'error'
                          ? 'var(--hg-rose)'
                          : 'var(--hg-amber)';
                    return (
                      <div
                        key={`${span.name}-${idx}`}
                        className="mono"
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 8,
                          fontSize: 11,
                          padding: '4px 6px',
                          borderRadius: 4,
                          background: 'rgba(255, 255, 255, 0.02)'
                        }}
                      >
                        <span style={{ color: 'var(--hg-text-primary)' }}>
                          <span style={{ color: statusColor, marginRight: 6 }}>
                            [{span.status.toUpperCase()}]
                          </span>
                          {span.name}
                          {span.detail ? (
                            <span style={{ color: 'var(--hg-text-secondary)', marginLeft: 6 }}>
                              — {span.detail}
                            </span>
                          ) : null}
                        </span>
                        <span style={{ color: 'var(--hg-text-dim)', flexShrink: 0 }}>
                          {span.durationMs}ms
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {outputTab === 'tui' && (
              <CopyCodeBlock label="CLI / TUI Output" text={result.tuiText} />
            )}

            {outputTab === 'mcp' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <CopyCodeBlock
                  label={
                    isLiveBridge
                      ? `Live Request (POST ${bridgeUrl}/api/action · id=${requestId})`
                      : `Request (stdin → hypergit mcp · id=${requestId})`
                  }
                  text={mcpRequestJson}
                />
                <CopyCodeBlock
                  label="Response (stdout structuredContent + trace)"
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
