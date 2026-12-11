import { useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { HyperActionName, RepoSnapshot } from '../core/types';
import { TerminalIcon } from './Icons';
import { Button, Input, Panel } from './ui';

interface TuiMirrorProps {
  repo: RepoSnapshot;
  selectedSha: string;
  onExitTui: () => void;
}

const TUI_TABS: { key: string; action: HyperActionName; cmd: string }[] = [
  { key: '1', action: 'branch_graph', cmd: ':graph' },
  { key: '2', action: 'visual_diff', cmd: ':diff' },
  { key: '3', action: 'inspect_repo', cmd: ':inspect' },
  { key: '4', action: 'pr_review', cmd: ':pr' },
  { key: '5', action: 'secret_check', cmd: ':secret' }
];

export function TuiMirror({ repo, selectedSha, onExitTui }: TuiMirrorProps) {
  const [action, setAction] = useState<HyperActionName>('branch_graph');
  const [promptInput, setPromptInput] = useState('');

  const result = useMemo(
    () => executeHyperAction(repo, action, { rev: selectedSha.slice(0, 7) }),
    [repo, action, selectedSha]
  );

  const runPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = promptInput.trim().toLowerCase();
    if (raw === ':gui' || raw === ':q' || raw === 'exit') {
      onExitTui();
      return;
    }
    const matched = TUI_TABS.find((t) => t.cmd === raw || raw.includes(t.action.split('_')[0]));
    if (matched) setAction(matched.action);
    setPromptInput('');
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--hg-bg-void)',
        padding: 12,
        gap: 10
      }}
    >
      <Panel
        variant="inset"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: '8px 10px',
          borderColor: 'var(--hg-border-default)',
          background: 'var(--hg-bg-base)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <TerminalIcon size={14} />
          <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-cyan)' }}>
            TUI MIRROR
          </span>
          {TUI_TABS.map((tab) => (
            <Button
              key={tab.action}
              size="sm"
              variant={action === tab.action ? 'active' : 'default'}
              onClick={() => setAction(tab.action)}
            >
              [{tab.key}] {tab.cmd}
            </Button>
          ))}
        </div>

        <Button onClick={onExitTui}>Return to Workbench (t)</Button>
      </Panel>

      <pre
        className="hg-pre-terminal"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          fontSize: 12.5,
          lineHeight: 1.55,
          color: 'var(--hg-text-primary)'
        }}
      >
        {result.tuiText}
      </pre>

      <form
        onSubmit={runPrompt}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 10px',
          borderRadius: 'var(--hg-radius-sm)',
          border: '1px solid var(--hg-border-default)',
          background: 'var(--hg-bg-base)'
        }}
      >
        <span className="mono" style={{ color: 'var(--hg-cyan)', fontWeight: 700 }}>
          hypergit&gt;
        </span>
        <Input
          variant="ghost"
          mono
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
          placeholder="Type :graph, :diff, :inspect, :pr, :secret, or :gui"
        />
        <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
          {result.cliCommand}
        </span>
      </form>
    </div>
  );
}
