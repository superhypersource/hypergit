import { useEffect, useRef, useState } from 'react';
import {
  connectGitHubOrg,
  connectGitHubRepo,
  connectLocalBridge,
  connectLocalGitFiles,
  parseGitHubOrg,
  parseGitHubSlug,
  readDirectoryPickerGitEntries,
  type LocalFileEntry
} from '../core/gitBrowserConnector';
import type { RepoSnapshot } from '../core/types';
import { CopyCodeBlock } from './CopyCodeBlock';
import { BranchIcon } from './Icons';

interface ConnectGitModalProps {
  open: boolean;
  onClose: () => void;
  onConnected: (repos: RepoSnapshot[], token?: string) => void;
}

type ConnectTab = 'github' | 'local' | 'bridge';

export function ConnectGitModal({ open, onClose, onConnected }: ConnectGitModalProps) {
  const [tab, setTab] = useState<ConnectTab>('github');
  const [ghInput, setGhInput] = useState('https://github.com/superhypersource');
  const [ghToken, setGhToken] = useState('');
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [bridgeUrl, setBridgeUrl] = useState('http://127.0.0.1:7420');
  const [bridgeToken, setBridgeToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  // Track the last focused element outside the modal so focus can be restored on close.
  useEffect(() => {
    const handleFocusIn = (event: FocusEvent) => {
      if (openRef.current) return;
      const target = event.target as HTMLElement | null;
      if (!target || target === document.body || target === document.documentElement) return;
      if (panelRef.current?.contains(target)) return;
      previouslyFocusedRef.current = target;
    };
    document.addEventListener('focusin', handleFocusIn);
    return () => document.removeEventListener('focusin', handleFocusIn);
  }, []);

  // Move focus into the modal on open and restore focus to the trigger on close.
  useEffect(() => {
    if (!open) return;

    if (
      !previouslyFocusedRef.current &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement
    ) {
      previouslyFocusedRef.current = document.activeElement;
    }

    const timer = window.setTimeout(() => {
      if (panelRef.current?.contains(document.activeElement)) return;
      const firstFocusable = panelRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      firstFocusable?.focus();
    }, 0);

    return () => {
      window.clearTimeout(timer);
      const restoreTo = previouslyFocusedRef.current;
      if (restoreTo && restoreTo.isConnected) {
        restoreTo.focus?.();
      }
    };
  }, [open]);

  // Escape dismissal and Tab / Shift+Tab focus trapping.
  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      if (e.key !== 'Tab' || !panelRef.current) return;

      const focusables = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.style.display !== 'none' && el.offsetParent !== null);

      if (focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (!active || !panelRef.current.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }

      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleGitHubConnect = async (targetOverride?: string) => {
    const target = (targetOverride ?? ghInput).trim();
    const token = ghToken.trim() || undefined;
    setError(null);
    setLoading(true);
    try {
      if (parseGitHubSlug(target)) {
        const snapshot = await connectGitHubRepo(target, token);
        onConnected([snapshot], token);
      } else if (parseGitHubOrg(target)) {
        const snapshots = await connectGitHubOrg(target, token);
        onConnected(snapshots, token);
      } else {
        throw new Error('Enter a GitHub org URL (e.g. https://github.com/superhypersource) or owner/repo.');
      }
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleDirectoryPicker = async () => {
    setError(null);
    const picker = (
      window as unknown as {
        showDirectoryPicker?: (opts?: { mode?: 'read' }) => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker;

    if (!picker) {
      folderInputRef.current?.click();
      return;
    }

    setLoading(true);
    try {
      const dirHandle = await picker({ mode: 'read' });
      const entries = await readDirectoryPickerGitEntries(dirHandle);
      const snapshot = await connectLocalGitFiles(entries, dirHandle.name);
      onConnected([snapshot]);
      onClose();
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setError((err as Error).message);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleFallbackFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    setLoading(true);
    try {
      const firstRel = fileList[0].webkitRelativePath || 'local-repo';
      const folderName = firstRel.split('/')[0] || 'local-repo';
      const entries: LocalFileEntry[] = [];
      for (let i = 0; i < fileList.length; i++) {
        const f = fileList[i];
        const rel = f.webkitRelativePath || f.name;
        if (!rel.includes('.git/')) continue;
        entries.push({
          path: rel,
          readBytes: async () => new Uint8Array(await f.arrayBuffer())
        });
      }
      const snapshot = await connectLocalGitFiles(entries, folderName);
      onConnected([snapshot]);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleBridgeConnect = async () => {
    setError(null);
    setLoading(true);
    try {
      const snapshot = await connectLocalBridge(bridgeUrl, bridgeToken);
      onConnected([snapshot]);
      onClose();
    } catch (err) {
      setError(
        `Could not reach hypergit bridge (${(err as Error).message}). Start it with: npx @superhypersource/hypergit bridge --repo /path/to/your/repo and paste the printed Bridge token.`
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="hg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Connect Git Repository"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={panelRef} className="hg-palette" style={{ maxWidth: 560, padding: 16, gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BranchIcon size={15} />
            <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-cyan)' }}>
              Connect Live Git Repository
            </span>
          </div>
          <button type="button" className="hg-kbd" onClick={onClose}>
            ESC
          </button>
        </div>

        <div className="hg-nav-tabs" style={{ borderBottom: '1px solid var(--hg-border-subtle)', paddingBottom: 8 }}>
          <button
            type="button"
            className={`hg-nav-tab ${tab === 'github' ? 'active' : ''}`}
            onClick={() => {
              setTab('github');
              setError(null);
            }}
          >
            GitHub Live
          </button>
          <button
            type="button"
            className={`hg-nav-tab ${tab === 'local' ? 'active' : ''}`}
            onClick={() => {
              setTab('local');
              setError(null);
            }}
          >
            Local .git Folder
          </button>
          <button
            type="button"
            className={`hg-nav-tab ${tab === 'bridge' ? 'active' : ''}`}
            onClick={() => {
              setTab('bridge');
              setError(null);
            }}
          >
            Local CLI Bridge
          </button>
        </div>

        {tab === 'github' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Connect to any GitHub organization (<span className="mono">https://github.com/superhypersource</span>) or repository (<span className="mono">owner/repo</span>) to inspect live branches, commit graph, diffs, PRs, and secrets.
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="mono"
                value={ghInput}
                onChange={(e) => setGhInput(e.target.value)}
                placeholder="https://github.com/superhypersource or owner/repo"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleGitHubConnect();
                }}
                style={{
                  flex: 1,
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 6,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-default)',
                  fontSize: 12.5
                }}
              />
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ height: 34, padding: '0 14px' }}
                disabled={loading}
                onClick={() => void handleGitHubConnect()}
              >
                {loading ? 'Connecting…' : 'Connect'}
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>Quick connect:</span>
              {[
                { label: 'superhypersource (Org)', value: 'https://github.com/superhypersource' },
                { label: 'superhypersource/super-cli', value: 'superhypersource/super-cli' },
                { label: 'superhypersource/.github', value: 'superhypersource/.github' },
                { label: 'vitejs/vite', value: 'vitejs/vite' }
              ].map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className="hg-ref-chip"
                  disabled={loading}
                  onClick={() => {
                    setGhInput(preset.value);
                    void handleGitHubConnect(preset.value);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div
              style={{
                borderTop: '1px solid var(--hg-border-subtle)',
                paddingTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8
              }}
            >
              <button
                type="button"
                aria-expanded={showTokenInput}
                onClick={() => setShowTokenInput((v) => !v)}
                style={{
                  alignSelf: 'flex-start',
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  color: ghToken.trim() ? 'var(--hg-emerald)' : 'var(--hg-text-muted)'
                }}
              >
                <span className="mono">{showTokenInput ? '▾' : '▸'}</span>
                <span>
                  Optional GitHub Token (5,000 req/hr)
                  {ghToken.trim() ? ' · active in memory' : ''}
                </span>
              </button>
              {showTokenInput && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="password"
                      className="mono"
                      aria-label="Optional GitHub Personal Access Token"
                      value={ghToken}
                      onChange={(e) => setGhToken(e.target.value)}
                      placeholder="Personal access token (in-memory only)"
                      autoComplete="off"
                      spellCheck={false}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleGitHubConnect();
                      }}
                      style={{
                        flex: 1,
                        height: 32,
                        padding: '0 10px',
                        borderRadius: 6,
                        background: 'var(--hg-bg-void)',
                        border: '1px solid var(--hg-border-default)',
                        fontSize: 12
                      }}
                    />
                    {ghToken && (
                      <button
                        type="button"
                        className="hg-pill-btn"
                        style={{ height: 32, padding: '0 10px', fontSize: 11.5 }}
                        onClick={() => setGhToken('')}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--hg-text-muted)', lineHeight: 1.45 }}>
                    Stays strictly in browser memory for this session—never persisted to{' '}
                    <span className="mono">localStorage</span>, URL parameters, or console logs. Raises
                    the GitHub REST API limit from 60 to 5,000 requests/hour.
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'local' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Pick any local Git folder from your computer. <span className="mono">hypergit</span> reads <span className="mono">.git/HEAD</span>, branches, and Git objects directly in your browser—zero files leave your device.
            </div>
            <input
              ref={folderInputRef}
              type="file"
              style={{ display: 'none' }}
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              onChange={(e) => void handleFallbackFiles(e.target.files)}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ height: 34, padding: '0 14px' }}
                disabled={loading}
                onClick={() => void handleDirectoryPicker()}
              >
                {loading ? 'Reading .git…' : 'Choose Local Git Folder'}
              </button>
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 34, padding: '0 12px' }}
                disabled={loading}
                onClick={() => folderInputRef.current?.click()}
              >
                Fallback Folder Picker
              </button>
            </div>
          </div>
        )}

        {tab === 'bridge' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Run the local <span className="mono">hypergit</span> CLI bridge inside any repository for full native <span className="mono">git</span> binary speed (packed objects, working tree status, and staged diffs):
            </div>
            <CopyCodeBlock
              label="Local CLI Bridge Command"
              text="npx @superhypersource/hypergit bridge --repo /path/to/your/repo"
              fontSize={11.5}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="mono"
                aria-label="Bridge URL"
                value={bridgeUrl}
                onChange={(e) => setBridgeUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleBridgeConnect();
                }}
                style={{
                  flex: 1,
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 6,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-default)',
                  fontSize: 12.5
                }}
              />
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ height: 34, padding: '0 14px' }}
                disabled={loading}
                onClick={() => void handleBridgeConnect()}
              >
                {loading ? 'Connecting…' : 'Connect Bridge'}
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="password"
                className="mono"
                aria-label="Bridge Bearer Token"
                value={bridgeToken}
                onChange={(e) => setBridgeToken(e.target.value)}
                placeholder="Paste Bridge token printed on startup"
                autoComplete="off"
                spellCheck={false}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleBridgeConnect();
                }}
                style={{
                  flex: 1,
                  height: 32,
                  padding: '0 10px',
                  borderRadius: 6,
                  background: 'var(--hg-bg-void)',
                  border: '1px solid var(--hg-border-default)',
                  fontSize: 12
                }}
              />
              {bridgeToken && (
                <button
                  type="button"
                  className="hg-pill-btn"
                  style={{ height: 32, padding: '0 10px', fontSize: 11.5 }}
                  onClick={() => setBridgeToken('')}
                >
                  Clear
                </button>
              )}
            </div>
            <div style={{ fontSize: 11, color: 'var(--hg-text-muted)', lineHeight: 1.45 }}>
              Paste the per-session bearer token printed when <span className="mono">hypergit bridge</span> starts.
              If serving this workbench from a custom origin, pass{' '}
              <span className="mono">--allow-origin &lt;origin&gt;</span>.
            </div>
          </div>
        )}

        {error && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              background: 'var(--hg-rose-soft)',
              border: '1px solid rgba(251, 113, 133, 0.35)',
              color: '#fecdd3',
              fontSize: 12
            }}
          >
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
