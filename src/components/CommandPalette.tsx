import { useEffect, useMemo, useRef, useState } from 'react';
import { SearchIcon } from './Icons';

export interface PaletteCommand {
  id: string;
  label: string;
  category: string;
  hint?: string;
  shortcut?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
}

export function CommandPalette({ open, onClose, commands }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.category.toLowerCase().includes(q) ||
        (cmd.hint?.toLowerCase().includes(q) ?? false),
    );
  }, [commands, query]);

  if (!open) return null;

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    cmd.run();
    onClose();
  };

  return (
    <div
      className="hg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="hypergit Command Palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="hg-palette">
        <div className="hg-palette-input-row">
          <SearchIcon size={16} />
          <input
            ref={inputRef}
            className="hg-palette-input"
            placeholder="Run hypergit command, jump to commit, or invoke MCP tool…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIndex((i) =>
                  filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(filtered[selectedIndex]);
              }
            }}
          />
          <span className="hg-kbd">ESC</span>
        </div>

        <div className="hg-palette-list">
          {filtered.length === 0 ? (
            <div style={{ padding: 18, color: 'var(--hg-text-muted)', textAlign: 'center' }}>
              No matching hypergit command or commit.
            </div>
          ) : (
            filtered.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                className={`hg-palette-item ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => execute(cmd)}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10,
                        padding: '1px 5px',
                        borderRadius: 3,
                        background: 'var(--hg-bg-void)',
                        color: 'var(--hg-cyan)',
                        border: '1px solid var(--hg-border-subtle)',
                      }}
                    >
                      {cmd.category}
                    </span>
                    <span style={{ fontWeight: 500, color: 'var(--hg-text-primary)' }}>
                      {cmd.label}
                    </span>
                  </div>
                  {cmd.hint && (
                    <div
                      className="mono"
                      style={{
                        fontSize: 11,
                        color: 'var(--hg-text-muted)',
                        marginTop: 2,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {cmd.hint}
                    </div>
                  )}
                </div>
                {cmd.shortcut && <span className="hg-kbd">{cmd.shortcut}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
