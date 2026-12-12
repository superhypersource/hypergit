import { useMemo, useRef, useState } from 'react';
import {
  clearHostToken,
  connectGitOrg,
  connectGitRepo,
  connectLocalBridge,
  connectLocalGitFiles,
  getHostToken,
  parseGitNamespaceUrl,
  parseGitRemoteUrl,
  readDirectoryPickerGitEntries,
  setHostToken,
  type LocalFileEntry
} from '../core/gitBrowserConnector';
import type { RepoSnapshot } from '../core/types';
import { BranchIcon } from './Icons';

interface ConnectGitModalProps {
  open: boolean;
  onClose: () => void;
  onConnected: (repos: RepoSnapshot[]) => void;
}

type ConnectTab = 'github' | 'local' | 'bridge';

export function ConnectGitModal({ open, onClose, onConnected }: ConnectGitModalProps) {
  const [tab, setTab] = useState<ConnectTab>('github');
  const [ghInput, setGhInput] = useState('https://github.com/superhypersource');
  const [tokenVersion, setTokenVersion] = useState(0);
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [bridgeUrl, setBridgeUrl] = useState('http://127.0.0.1:7420');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const detectedHostOrigin = useMemo(() => {
    const remote = parseGitRemoteUrl(ghInput);
    if (remote) return remote.origin;
    const ns = parseGitNamespaceUrl(ghInput);
    if (ns) return ns.origin;
    return 'https://github.com';
  }, [ghInput]);

  const activeHostToken = useMemo(() => {
    void tokenVersion;
    return getHostToken(detectedHostOrigin) ?? '';
  }, [detectedHostOrigin, tokenVersion]);

  if (!open) return null;

  const handleGitHostConnect = async (targetOverride?: string) => {
    const target = (targetOverride ?? ghInput).trim();
    setError(null);
    setLoading(true);
    try {
      const remote = parseGitRemoteUrl(target);
      const ns = !remote ? parseGitNamespaceUrl(target) : null;
      const targetOrigin = remote?.origin ?? ns?.origin ?? detectedHostOrigin;
      const token = getHostToken(targetOrigin);

      if (remote) {
        const snapshot = await connectGitRepo(target, token);
        onConnected([snapshot]);
      } else if (ns) {
        const snapshots = await connectGitOrg(target, token);
        onConnected(snapshots);
      } else {
        throw new Error(
          'Enter a GitHub, GitLab, Forgejo, or Gitea repository/org URL (or owner/repo).'
        );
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
      const snapshot = await connectLocalBridge(bridgeUrl);
      onConnected([snapshot]);
      onClose();
    } catch (err) {
      setError(
        `Could not reach hypergit bridge (${(err as Error).message}). Start it with: node dist-cli/cli/hypergit.js bridge --repo .`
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
      <div className="hg-palette" style={{ maxWidth: 560, padding: 16, gap: 12 }}>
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
            Git Host Live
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
              Connect to any GitHub, GitLab, Forgejo, or Gitea organization/group or repository URL (or <span className="mono">owner/repo</span>) to inspect live branches, commit graph, diffs, PRs/MRs, and secrets.
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="mono"
                value={ghInput}
                onChange={(e) => setGhInput(e.target.value)}
                placeholder="https://github.com/org, https://gitlab.com/group/repo, https://codeberg.org/org/repo, or owner/repo"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleGitHostConnect();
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
                onClick={() => void handleGitHostConnect()}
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
                    void handleGitHostConnect(preset.value);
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
                  color: activeHostToken.trim() ? 'var(--hg-emerald)' : 'var(--hg-text-muted)'
                }}
              >
                <span className="mono">{showTokenInput ? '▾' : '▸'}</span>
                <span>
                  Optional Host Token ({detectedHostOrigin})
                  {activeHostToken.trim() ? ' · active in memory' : ''}
                </span>
              </button>
              {showTokenInput && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="password"
                      className="mono"
                      aria-label={`Optional Personal Access Token for ${detectedHostOrigin}`}
                      value={activeHostToken}
                      onChange={(e) => {
                        setHostToken(detectedHostOrigin, e.target.value);
                        setTokenVersion((v) => v + 1);
                      }}
                      placeholder={`Access token scoped to ${detectedHostOrigin} (in-memory only)`}
                      autoComplete="off"
                      spellCheck={false}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleGitHostConnect();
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
                    {activeHostToken && (
                      <button
                        type="button"
                        className="hg-pill-btn"
                        style={{ height: 32, padding: '0 10px', fontSize: 11.5 }}
                        onClick={() => {
                          clearHostToken(detectedHostOrigin);
                          setTokenVersion((v) => v + 1);
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--hg-text-muted)', lineHeight: 1.45 }}>
                    Stays strictly in browser memory for this session and is scoped exclusively to{' '}
                    <span className="mono">{detectedHostOrigin}</span>—never persisted to{' '}
                    <span className="mono">localStorage</span> or sent to any other host.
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
            <pre className="hg-pre-terminal" style={{ fontSize: 11.5 }}>
              node dist-cli/cli/hypergit.js bridge --repo /path/to/your/repo
            </pre>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="mono"
                value={bridgeUrl}
                onChange={(e) => setBridgeUrl(e.target.value)}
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
