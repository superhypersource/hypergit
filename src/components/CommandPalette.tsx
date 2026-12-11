import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { SearchIcon } from './Icons';
import { ModalDialog } from './ModalDialog';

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
  const inputId = useId();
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

  const activeOptionId =
    filtered.length > 0 ? `${listboxId}-option-${selectedIndex}` : undefined;

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    cmd.run();
    onClose();
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="hypergit Command Palette"
      titleIcon={<SearchIcon size={14} />}
      initialFocusRef={inputRef}
    >
      <div className="hg-palette-input-row">
        <SearchIcon size={16} />
        <label htmlFor={inputId} className="hg-sr-only">
          Search commands, commits, and MCP tools
        </label>
        <input
          id={inputId}
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={true}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          className="hg-palette-input"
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
              execute(filtered[selectedIndex]);
            }
          }}
        />
      </div>

      <div
        id={listboxId}
        role="listbox"
        aria-label="Command results"
        className="hg-palette-list"
      >
        {filtered.length === 0 ? (
          <div style={{ padding: 18, color: 'var(--hg-text-muted)', textAlign: 'center' }}>
            No matching hypergit command or commit.
          </div>
        ) : (
          filtered.map((cmd, idx) => (
            <div
              key={cmd.id}
              id={`${listboxId}-option-${idx}`}
              role="option"
              aria-selected={idx === selectedIndex}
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
            </div>
          ))
        )}
      </div>
    </ModalDialog>
  );
}
