import { useEffect } from 'react';

export type ShortcutMode = 'single-key' | 'modifier-only' | 'off';

export const SHORTCUT_MODE_STORAGE_KEY = 'hypergit:shortcutMode';

const VALID_MODES = new Set<ShortcutMode>(['single-key', 'modifier-only', 'off']);

export function readShortcutMode(): ShortcutMode {
  try {
    const raw = window.localStorage.getItem(SHORTCUT_MODE_STORAGE_KEY);
    if (raw && VALID_MODES.has(raw as ShortcutMode)) {
      return raw as ShortcutMode;
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return 'single-key';
}

export function writeShortcutMode(mode: ShortcutMode): void {
  try {
    window.localStorage.setItem(SHORTCUT_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export function formatShortcutHint(key: string, mode: ShortcutMode): string | undefined {
  if (mode === 'off') return undefined;
  if (mode === 'modifier-only') {
    const displayKey = key.length === 1 && /[a-z]/.test(key) ? key.toUpperCase() : key;
    return `Alt+Shift+${displayKey}`;
  }
  return key;
}

export function shortcutModeLabel(mode: ShortcutMode): string {
  switch (mode) {
    case 'single-key':
      return 'Single-key';
    case 'modifier-only':
      return 'Modifier only';
    case 'off':
      return 'Off';
  }
}

export interface KeyboardShortcutHandlers {
  mode: ShortcutMode;
  tuiMode?: boolean;
  onTogglePalette: () => void;
  onOpenPalette: () => void;
  onToggleShortcuts: () => void;
  onCloseModals: () => void;
  onSelectView: (view: 'workbench' | 'pr' | 'secrets' | 'mcp') => void;
  onToggleDiffMode: () => void;
  onToggleTuiMode: () => void;
  onStepCommit: (delta: number) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

export function useKeyboardShortcuts({
  mode,
  tuiMode = false,
  onTogglePalette,
  onOpenPalette,
  onToggleShortcuts,
  onCloseModals,
  onSelectView,
  onToggleDiffMode,
  onToggleTuiMode,
  onStepCommit
}: KeyboardShortcutHandlers): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Cmd/Ctrl+K is always active in all modes, including inside text inputs
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        onTogglePalette();
        return;
      }

      // Escape is always active in all modes
      if (e.key === 'Escape') {
        onCloseModals();
        return;
      }

      if (mode === 'off') return;
      if (isEditableTarget(e.target)) return;

      if (mode === 'single-key') {
        if (e.ctrlKey || e.metaKey || e.altKey) return;

        if (e.key === '/') {
          e.preventDefault();
          onOpenPalette();
        } else if (e.key === '?') {
          e.preventDefault();
          onToggleShortcuts();
        } else if (!tuiMode && e.key === '1') {
          onSelectView('workbench');
        } else if (!tuiMode && e.key === '2') {
          onSelectView('pr');
        } else if (!tuiMode && e.key === '3') {
          onSelectView('secrets');
        } else if (!tuiMode && e.key === '4') {
          onSelectView('mcp');
        } else if (e.key.toLowerCase() === 'd') {
          onToggleDiffMode();
        } else if (e.key.toLowerCase() === 't') {
          onToggleTuiMode();
        } else if (e.key.toLowerCase() === 'j') {
          e.preventDefault();
          onStepCommit(1);
        } else if (e.key.toLowerCase() === 'k') {
          e.preventDefault();
          onStepCommit(-1);
        }
        return;
      }

      // modifier-only mode: require Alt+Shift+<key> matched by event.code (with key fallback)
      // to avoid macOS Option dead-key character mismatches.
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;

      const code = e.code;
      const keyLower = e.key.toLowerCase();

      if (e.key === '/') {
        e.preventDefault();
        onOpenPalette();
      } else if (code === 'Slash' || e.key === '?') {
        e.preventDefault();
        onToggleShortcuts();
      } else if (!tuiMode && (code === 'Digit1' || (!code && keyLower === '1'))) {
        e.preventDefault();
        onSelectView('workbench');
      } else if (!tuiMode && (code === 'Digit2' || (!code && keyLower === '2'))) {
        e.preventDefault();
        onSelectView('pr');
      } else if (!tuiMode && (code === 'Digit3' || (!code && keyLower === '3'))) {
        e.preventDefault();
        onSelectView('secrets');
      } else if (!tuiMode && (code === 'Digit4' || (!code && keyLower === '4'))) {
        e.preventDefault();
        onSelectView('mcp');
      } else if (code === 'KeyD' || (!code && keyLower === 'd')) {
        e.preventDefault();
        onToggleDiffMode();
      } else if (code === 'KeyT' || (!code && keyLower === 't')) {
        e.preventDefault();
        onToggleTuiMode();
      } else if (code === 'KeyJ' || (!code && keyLower === 'j')) {
        e.preventDefault();
        onStepCommit(1);
      } else if (code === 'KeyK' || (!code && keyLower === 'k')) {
        e.preventDefault();
        onStepCommit(-1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    mode,
    tuiMode,
    onCloseModals,
    onOpenPalette,
    onSelectView,
    onStepCommit,
    onToggleDiffMode,
    onTogglePalette,
    onToggleShortcuts,
    onToggleTuiMode
  ]);
}
