import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog } from './Dialog';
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
  const listboxId = useId();

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.category.toLowerCase().includes(q) ||
        (cmd.hint?.toLowerCase().includes(q) ?? false)
    );
  }, [commands, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activeIndex = filtered.length > 0 ? Math.min(selectedIndex, filtered.length - 1) : -1;
  const activeOptionId = activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    cmd.run();
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel="hypergit Command Palette"
      initialFocusRef={inputRef}
    >
      <div className="hg-palette-input-row">
        <SearchIcon size={16} />
        <input
          ref={inputRef}
          className="hg-palette-input"
          role="combobox"
          aria-label="Search commands"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          placeholder="Run hypergit command, jump to commit, or invoke MCP tool…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSelectedIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSelectedIndex((i) =>
                filtered.length ? (i - 1 + filtered.length) % filtered.length : 0
              );
            } else if (e.key === 'Enter') {
              e.preventDefault();
              execute(filtered[activeIndex]);
            }
          }}
        />
        <span className="hg-kbd">ESC</span>
      </div>

      <div id={listboxId} role="listbox" aria-label="Commands" className="hg-palette-list">
        {filtered.length === 0 ? (
          <div style={{ padding: 18, color: 'var(--hg-text-muted)', textAlign: 'center' }}>
            No matching hypergit command or commit.
          </div>
        ) : (
          filtered.map((cmd, idx) => (
            <button
              key={cmd.id}
              id={`${listboxId}-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              className={`hg-palette-item ${idx === activeIndex ? 'selected' : ''}`}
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
                      border: '1px solid var(--hg-border-subtle)'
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
                      whiteSpace: 'nowrap'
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
    </Dialog>
  );
}
