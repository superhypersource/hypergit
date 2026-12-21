import { useEffect, useId, useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { HyperActionName, RepoSnapshot } from '../core/types';
import { CopyCodeBlock, formatCliCommand } from './CopyCodeBlock';
import { TerminalIcon } from './Icons';

interface TuiMirrorProps {
  repo: RepoSnapshot;
  selectedSha: string;
  onExitTui: () => void;
  shortcutsDisabled?: boolean;
}

const TUI_TABS: { key: string; action: HyperActionName; cmd: string }[] = [
  { key: '1', action: 'branch_graph', cmd: ':graph' },
  { key: '2', action: 'visual_diff', cmd: ':diff' },
  { key: '3', action: 'inspect_repo', cmd: ':inspect' },
  { key: '4', action: 'pr_review', cmd: ':pr' },
  { key: '5', action: 'secret_check', cmd: ':secret' }
];

export function TuiMirror({
  repo,
  selectedSha,
  onExitTui,
  shortcutsDisabled = false
}: TuiMirrorProps) {
  const [action, setAction] = useState<HyperActionName>('branch_graph');
  const [promptInput, setPromptInput] = useState('');
  const [promptError, setPromptError] = useState<string | null>(null);
  const promptInputId = useId();

  const result = useMemo(
    () => executeHyperAction(repo, action, { rev: selectedSha.slice(0, 7) }),
    [repo, action, selectedSha]
  );

  const publicCliCommand = useMemo(
    () => formatCliCommand(result.cliCommand),
    [result.cliCommand]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (shortcutsDisabled || isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

      const matched = TUI_TABS.find((t) => t.key === e.key);
      if (matched) {
        e.preventDefault();
        setAction(matched.action);
        setPromptError(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcutsDisabled]);

  const runPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = promptInput.trim();
    if (!trimmed) {
      setPromptError(null);
      return;
    }

    const raw = trimmed.toLowerCase();
    if (raw === ':gui' || raw === ':q' || raw === 'exit') {
      setPromptError(null);
      onExitTui();
      return;
    }

    const matched = TUI_TABS.find(
      (t) => t.cmd === raw || t.cmd.slice(1) === raw || t.key === raw || t.action === raw
    );
    if (matched) {
      setAction(matched.action);
      setPromptError(null);
      setPromptInput('');
      return;
    }

    setPromptError(
      `Unknown command "${trimmed}". Try :graph, :diff, :inspect, :pr, :secret, or :gui`
    );
    setPromptInput('');
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: '#030406',
        padding: 12,
        gap: 10
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: '8px 10px',
          border: '1px solid var(--hg-border-default)',
          borderRadius: 6,
          background: 'var(--hg-bg-base)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <TerminalIcon size={14} />
          <h1
            className="mono"
            style={{ margin: 0, fontSize: 13, fontWeight: 700, color: 'var(--hg-cyan)' }}
          >
            TUI MIRROR
          </h1>
          {TUI_TABS.map((tab) => (
            <button
              key={tab.action}
              type="button"
              className={`hg-pill-btn ${action === tab.action ? 'active' : ''}`}
              style={{ height: 24, fontSize: 11 }}
              onClick={() => {
                setAction(tab.action);
                setPromptError(null);
              }}
            >
              [{tab.key}] {tab.cmd}
            </button>
          ))}
        </div>

        <button type="button" className="hg-pill-btn" onClick={onExitTui}>
          Return to Workbench (t)
        </button>
      </div>

      <h2 className="hg-sr-only">Terminal Output</h2>
      <pre
        className="hg-pre-terminal"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          fontSize: 12.5,
          lineHeight: 1.55,
          color: '#dbeafe'
        }}
      >
        {result.tuiText}
      </pre>

      {promptError && (
        <div className="hg-tui-validation" role="alert">
          {promptError}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: '6px 10px',
          borderRadius: 6,
          border: '1px solid var(--hg-border-default)',
          background: 'var(--hg-bg-base)'
        }}
      >
        <form
          onSubmit={runPrompt}
          style={{
            flex: '1 1 260px',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            minWidth: 0
          }}
        >
          <label
            htmlFor={promptInputId}
            className="mono"
            style={{ color: 'var(--hg-cyan)', fontWeight: 700 }}
          >
            hypergit&gt;<span className="hg-sr-only"> TUI command</span>
          </label>
          <input
            id={promptInputId}
            className="mono"
            value={promptInput}
            onChange={(e) => {
              setPromptInput(e.target.value);
              if (promptError) setPromptError(null);
            }}
            placeholder="Type :graph, :diff, :inspect, :pr, :secret, or :gui"
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 12
            }}
          />
        </form>
        <CopyCodeBlock
          variant="inline"
          text={publicCliCommand}
          label="TUI CLI command"
        />
      </div>
    </div>
  );
}
