import { useId, useRef, useState, type KeyboardEvent } from 'react';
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
import { ModalDialog } from './ModalDialog';

interface ConnectGitModalProps {
  open: boolean;
  onClose: () => void;
  onConnected: (repos: RepoSnapshot[], token?: string) => void;
}

type ConnectTab = 'github' | 'local' | 'bridge';

const CONNECT_TABS: { id: ConnectTab; label: string }[] = [
  { id: 'github', label: 'GitHub Live' },
  { id: 'local', label: 'Local .git Folder' },
  { id: 'bridge', label: 'Local CLI Bridge' }
];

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
  const tabRefs = useRef<Record<ConnectTab, HTMLButtonElement | null>>({
    github: null,
    local: null,
    bridge: null
  });
  const idPrefix = useId();
  const ghInputId = `${idPrefix}-gh-input`;
  const ghTokenId = `${idPrefix}-gh-token`;
  const bridgeUrlId = `${idPrefix}-bridge-url`;

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % CONNECT_TABS.length;
    } else if (e.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + CONNECT_TABS.length) % CONNECT_TABS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = CONNECT_TABS.length - 1;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      const nextTab = CONNECT_TABS[nextIdx].id;
      setTab(nextTab);
      setError(null);
      tabRefs.current[nextTab]?.focus();
    }
  };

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
    <ModalDialog
      open={open}
      onClose={onClose}
      title="Connect Live Git Repository"
      titleIcon={<BranchIcon size={15} />}
      maxWidth={560}
    >
      <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
        <div
          className="hg-nav-tabs"
          role="tablist"
          aria-label="Git connection methods"
          style={{ borderBottom: '1px solid var(--hg-border-subtle)', paddingBottom: 8 }}
        >
          {CONNECT_TABS.map((item, idx) => {
            const isSelected = tab === item.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[item.id] = el;
                }}
                id={`${idPrefix}-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`${idPrefix}-panel-${item.id}`}
                tabIndex={isSelected ? 0 : -1}
                className={`hg-nav-tab ${isSelected ? 'active' : ''}`}
                onClick={() => {
                  setTab(item.id);
                  setError(null);
                }}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {tab === 'github' && (
          <div
            id={`${idPrefix}-panel-github`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-github`}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Connect to any GitHub organization (<span className="mono">https://github.com/superhypersource</span>) or repository (<span className="mono">owner/repo</span>) to inspect live branches, commit graph, diffs, PRs, and secrets.
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <label htmlFor={ghInputId} className="hg-sr-only">
                GitHub organization URL or owner/repo
              </label>
              <input
                id={ghInputId}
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
                  fontSize: 12.5,
                  outline: 'none'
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
                    <label htmlFor={ghTokenId} className="hg-sr-only">
                      Optional GitHub Personal Access Token
                    </label>
                    <input
                      id={ghTokenId}
                      type="password"
                      className="mono"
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
                        fontSize: 12,
                        outline: 'none'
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
          <div
            id={`${idPrefix}-panel-local`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-local`}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Pick any local Git folder from your computer. <span className="mono">hypergit</span> reads <span className="mono">.git/HEAD</span>, branches, and Git objects directly in your browser—zero files leave your device.
            </div>
            <input
              ref={folderInputRef}
              type="file"
              aria-label="Choose local Git folder"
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
          <div
            id={`${idPrefix}-panel-bridge`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-bridge`}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)' }}>
              Run the local <span className="mono">hypergit</span> CLI bridge inside any repository for full native <span className="mono">git</span> binary speed (packed objects, working tree status, and staged diffs):
            </div>
            <CopyCodeBlock
              label="Local CLI Bridge Command"
              text="npx @superhypersource/hypergit bridge --repo /path/to/your/repo"
              fontSize={11.5}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <label htmlFor={bridgeUrlId} className="hg-sr-only">
                Local CLI bridge URL
              </label>
              <input
                id={bridgeUrlId}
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
                  fontSize: 12.5,
                  outline: 'none'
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
                  fontSize: 12,
                  outline: 'none'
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
            role="alert"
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
    </ModalDialog>
  );
}
