import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEMO_REPOS } from './core/demoRepo';
import { analyzeSecretRisk, evaluatePrReview, resolveAdaptiveSyncAction } from './core/engine';
import {
  connectGitHubRepo,
  connectLocalBridge,
  executeBridgeAction,
  fetchGitHubCommitDetail,
  type BridgeConnection
} from './core/gitBrowserConnector';
import type {
  CommitNode,
  HyperActionName,
  RemoteSyncActionResult,
  RemoteSyncOperation,
  RepoSnapshot
} from './core/types';
import { BranchGraph } from './components/BranchGraph';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ConnectGitModal, type ConnectTab } from './components/ConnectGitModal';
import { DiffViewer } from './components/DiffViewer';
import {
  BranchIcon,
  HypergitLogo,
  McpIcon,
  PrIcon,
  SearchIcon,
  ShieldIcon,
  TerminalIcon
} from './components/Icons';
import { McpConsoleView } from './components/McpConsoleView';
import { PrReviewView } from './components/PrReviewView';
import { SecretCheckView } from './components/SecretCheckView';
import { TuiMirror } from './components/TuiMirror';

type PrimaryView = 'workbench' | 'pr' | 'secrets' | 'mcp';

const EMPTY_COMMIT_PLACEHOLDER: CommitNode = {
  sha: '',
  shortSha: '-------',
  parents: [],
  author: 'GitHub',
  authorHandle: '@github',
  timestamp: '',
  relativeTime: 'pending',
  subject: 'Loading repository snapshot…',
  refs: [],
  signed: false,
  files: [],
  totalAdditions: 0,
  totalDeletions: 0,
  detailsLoaded: true
};

export function App() {
  const [customRepos, setCustomRepos] = useState<RepoSnapshot[]>([]);
  const allRepos = useMemo(() => [...customRepos, ...DEMO_REPOS], [customRepos]);
  const [repoId, setRepoId] = useState(DEMO_REPOS[0].id);
  const repo = useMemo(
    () => allRepos.find((r) => r.id === repoId) ?? allRepos[0],
    [allRepos, repoId]
  );

  const [selectedSha, setSelectedSha] = useState(() => repo.commits[0]?.sha ?? '');
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [view, setView] = useState<PrimaryView>('workbench');
  const [mobilePane, setMobilePane] = useState<'graph' | 'diff'>('graph');
  const [diffMode, setDiffMode] = useState<'split' | 'unified'>('split');
  const [tuiMode, setTuiMode] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectInitialTab, setConnectInitialTab] = useState<ConnectTab | undefined>(undefined);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mcpAction, setMcpAction] = useState<HyperActionName>('inspect_repo');
  const [secretRemediated, setSecretRemediated] = useState(false);
  const [hydratingRepoId, setHydratingRepoId] = useState<string | null>(null);
  const [loadingCommitKey, setLoadingCommitKey] = useState<string | null>(null);
  const [hydrationError, setHydrationError] = useState<{ key: string; message: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [ghToken, setGhToken] = useState<string | undefined>(undefined);
  const [bridgeConnections, setBridgeConnections] = useState<Record<string, BridgeConnection>>({});
  const [syncBusy, setSyncBusy] = useState<RemoteSyncOperation | null>(null);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{
    kind: 'ok' | 'error' | 'info';
    message: string;
    showBridgeCta?: boolean;
  } | null>(null);
  const syncCardRef = useRef<HTMLDivElement>(null);

  const openConnectModal = useCallback((initialTab?: ConnectTab) => {
    setConnectInitialTab(initialTab);
    setConnectOpen(true);
  }, []);

  const handleSelectRepo = useCallback(
    (nextId: string) => {
      const found = allRepos.find((r) => r.id === nextId) ?? allRepos[0];
      setRepoId(found.id);
      setSelectedSha(found.commits[0]?.sha ?? '');
      setSelectedFile(null);
      setSecretRemediated(false);
      setHydrationError(null);
      setSyncMenuOpen(false);
      setSyncFeedback(null);
    },
    [allRepos]
  );

  const handleRepoConnected = useCallback(
    (connectedList: RepoSnapshot[], token?: string, bridge?: BridgeConnection) => {
      if (connectedList.length === 0) return;
      if (connectedList[0].id.startsWith('gh:')) {
        setGhToken(token);
      }
      if (bridge && connectedList[0].id.startsWith('bridge:')) {
        const primaryId = connectedList[0].id;
        setBridgeConnections((prev) => ({ ...prev, [primaryId]: bridge }));
      }
      const ids = new Set(connectedList.map((r) => r.id));
      setCustomRepos((prev) => [...connectedList, ...prev.filter((r) => !ids.has(r.id))]);
      const primary = connectedList[0];
      setRepoId(primary.id);
      setSelectedSha(primary.commits[0]?.sha ?? '');
      setSelectedFile(null);
      setSecretRemediated(false);
      setHydratingRepoId(null);
      setLoadingCommitKey(null);
      setHydrationError(null);
      setSyncMenuOpen(false);
      setSyncFeedback(null);
      setTuiMode(false);
      setView('workbench');
    },
    []
  );

  const selectedCommit = useMemo(
    () => repo.commits.find((c) => c.sha === selectedSha) ?? repo.commits[0] ?? EMPTY_COMMIT_PLACEHOLDER,
    [repo.commits, selectedSha]
  );

  const headCommit = useMemo(() => {
    const raw = repo.commits[0] ?? EMPTY_COMMIT_PLACEHOLDER;
    if (!secretRemediated) return raw;
    return {
      ...raw,
      files: raw.files.map((f) => ({
        ...f,
        hunks: f.hunks.map((h) => ({
          ...h,
          lines: h.lines.filter((l) => !l.content.includes('DEV_RELAY_TOKEN'))
        }))
      }))
    };
  }, [repo.commits, secretRemediated]);

  const effectiveSelectedCommit =
    selectedCommit.sha === headCommit.sha ? headCommit : selectedCommit;

  const repoErrorKey = `repo:${repo.id}`;
  const activeCommitKey = `commit:${repo.id}@${effectiveSelectedCommit.sha}`;

  // Hydrate an unloaded GitHub organization repository on first selection
  useEffect(() => {
    if (!repo.id.startsWith('gh:') || repo.hydrated !== false) return;
    if (hydrationError?.key === repoErrorKey) return;

    let cancelled = false;
    setHydratingRepoId(repo.id);

    void connectGitHubRepo(repo.fullName, ghToken)
      .then((hydrated) => {
        setCustomRepos((prev) =>
          prev.map((item) =>
            item.id === repo.id || item.fullName.toLowerCase() === hydrated.fullName.toLowerCase()
              ? hydrated
              : item
          )
        );
        if (!cancelled) {
          setSelectedSha(hydrated.commits[0]?.sha ?? '');
          setHydratingRepoId((curr) => (curr === repo.id ? null : curr));
          setHydrationError((curr) => (curr?.key === repoErrorKey ? null : curr));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setHydratingRepoId((curr) => (curr === repo.id ? null : curr));
          setHydrationError({
            key: repoErrorKey,
            message: (err as Error).message || `Failed to load ${repo.fullName}.`
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [ghToken, hydrationError?.key, repo.fullName, repo.hydrated, repo.id, repoErrorKey, retryNonce]);

  // Hydrate non-HEAD GitHub commit diffs on demand when selected
  useEffect(() => {
    if (!repo.id.startsWith('gh:') || repo.hydrated === false) return;
    if (!selectedCommit.sha || selectedCommit.detailsLoaded !== false) {
      setLoadingCommitKey(null);
      return;
    }
    const commitKey = `commit:${repo.id}@${selectedCommit.sha}`;
    if (hydrationError?.key === commitKey) return;

    let cancelled = false;
    const targetRepoId = repo.id;
    const targetSha = selectedCommit.sha;
    setLoadingCommitKey(commitKey);

    void fetchGitHubCommitDetail(repo.fullName, targetSha, ghToken)
      .then((detail) => {
        setCustomRepos((prev) =>
          prev.map((item) => {
            if (item.id !== targetRepoId) return item;
            return {
              ...item,
              commits: item.commits.map((c) =>
                c.sha === targetSha
                  ? {
                      ...c,
                      files: detail.files,
                      totalAdditions: detail.totalAdditions,
                      totalDeletions: detail.totalDeletions,
                      detailsLoaded: true
                    }
                  : c
              )
            };
          })
        );
        if (!cancelled) {
          setLoadingCommitKey((curr) => (curr === commitKey ? null : curr));
          setHydrationError((curr) => (curr?.key === commitKey ? null : curr));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadingCommitKey((curr) => (curr === commitKey ? null : curr));
          setHydrationError({
            key: commitKey,
            message: (err as Error).message || `Failed to load diff for ${targetSha.slice(0, 7)}.`
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    ghToken,
    hydrationError?.key,
    repo.fullName,
    repo.hydrated,
    repo.id,
    retryNonce,
    selectedCommit.detailsLoaded,
    selectedCommit.sha
  ]);

  const handleRetryHydration = useCallback(() => {
    setHydrationError(null);
    setRetryNonce((n) => n + 1);
  }, []);

  const isRepoHydrating =
    repo.id.startsWith('gh:') &&
    repo.hydrated === false &&
    (hydratingRepoId === repo.id || hydrationError?.key !== repoErrorKey);
  const isCommitLoading =
    !isRepoHydrating &&
    repo.id.startsWith('gh:') &&
    effectiveSelectedCommit.detailsLoaded === false &&
    (loadingCommitKey === activeCommitKey || hydrationError?.key !== activeCommitKey);
  const activeRepoError = hydrationError?.key === repoErrorKey ? hydrationError.message : null;
  const activeDiffError =
    hydrationError?.key === repoErrorKey || hydrationError?.key === activeCommitKey
      ? hydrationError.message
      : null;

  const commitSecretReport = useMemo(
    () =>
      analyzeSecretRisk(effectiveSelectedCommit.files, {
        commitSha: effectiveSelectedCommit.shortSha
      }),
    [effectiveSelectedCommit]
  );

  const headSecretReport = useMemo(
    () => analyzeSecretRisk(headCommit.files, { commitSha: headCommit.shortSha }),
    [headCommit]
  );

  const prReviewReport = useMemo(
    () => evaluatePrReview(repo, headCommit, headSecretReport),
    [repo, headCommit, headSecretReport]
  );

  const prReadinessScore = Math.max(0, Math.min(100, 100 - prReviewReport.riskScore));
  const passedGatesCount = prReviewReport.gates.filter((g) => g.status === 'pass').length;
  const activeHeadBranch = repo.branches.find((b) => b.isHead) ?? repo.branches[0];
  const aheadCount = activeHeadBranch?.ahead ?? 0;
  const behindCount = activeHeadBranch?.behind ?? 0;
  const activeBridgeConnection = repo.id.startsWith('bridge:') ? bridgeConnections[repo.id] : undefined;
  const isBridgeConnected = Boolean(activeBridgeConnection);
  const adaptiveSync = useMemo(
    () => resolveAdaptiveSyncAction(activeHeadBranch),
    [activeHeadBranch]
  );

  useEffect(() => {
    if (!syncMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (syncCardRef.current && !syncCardRef.current.contains(e.target as Node)) {
        setSyncMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [syncMenuOpen]);

  const handleRemoteSync = useCallback(
    async (operation: RemoteSyncOperation, opts?: { setUpstream?: boolean }) => {
      setSyncMenuOpen(false);
      if (!activeBridgeConnection) {
        const sourceLabel = repo.id.startsWith('gh:')
          ? 'GitHub Live'
          : repo.id.startsWith('local:')
            ? 'Local .git folder'
            : 'Demo';
        setSyncFeedback({
          kind: 'info',
          message: `Remote ${operation} is unavailable in ${sourceLabel} read-only mode. Connect hypergit bridge for write and remote sync access.`,
          showBridgeCta: true
        });
        return;
      }

      if (syncBusy) return;
      setSyncBusy(operation);
      setSyncFeedback(null);

      const shouldSetUpstream =
        operation === 'push'
          ? opts?.setUpstream ?? !activeHeadBranch?.upstream
          : undefined;

      try {
        const result = await executeBridgeAction(activeBridgeConnection, operation, {
          ...(operation === 'pull' ? { ffOnly: true } : {}),
          ...(shouldSetUpstream ? { setUpstream: true } : {})
        });
        const syncData = result.data as RemoteSyncActionResult | undefined;

        const refreshed = await connectLocalBridge(
          activeBridgeConnection.url,
          activeBridgeConnection.token
        ).catch(() => null);

        if (refreshed) {
          setCustomRepos((prev) => prev.map((item) => (item.id === repo.id ? refreshed : item)));
          if (refreshed.commits[0]?.sha) {
            setSelectedSha(refreshed.commits[0].sha);
          }
        }

        if (syncData && syncData.ok === false) {
          setSyncFeedback({
            kind: 'error',
            message: syncData.error ?? syncData.message ?? `Remote ${operation} failed.`
          });
        } else {
          setSyncFeedback({
            kind: 'ok',
            message: syncData?.message ?? `Remote ${operation} completed.`
          });
        }
      } catch (err) {
        setSyncFeedback({
          kind: 'error',
          message: (err as Error).message || `Remote ${operation} failed.`
        });
      } finally {
        setSyncBusy(null);
      }
    },
    [activeBridgeConnection, activeHeadBranch?.upstream, repo.id, syncBusy]
  );

  const openActionInMcp = useCallback((action: HyperActionName) => {
    setMcpAction(action);
    setTuiMode(false);
    setView('mcp');
  }, []);

  const handleSelectCommit = useCallback((sha: string) => {
    setSelectedSha(sha);
    setSelectedFile(null);
    setHydrationError(null);
    setMobilePane('diff');
  }, []);

  const handleRunCliGraph = useCallback(() => {
    openActionInMcp('branch_graph');
  }, [openActionInMcp]);

  const stepCommit = useCallback(
    (delta: number) => {
      const idx = repo.commits.findIndex((c) => c.sha === selectedSha);
      if (idx === -1) return;
      const nextIdx = Math.max(0, Math.min(repo.commits.length - 1, idx + delta));
      setSelectedSha(repo.commits[nextIdx].sha);
      setSelectedFile(null);
      setHydrationError(null);
    },
    [repo.commits, selectedSha]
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

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }

      if (isTyping) return;

      if (e.key === '/') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setConnectOpen(false);
        setShortcutsOpen(false);
        setSyncMenuOpen(false);
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '1') {
        setView('workbench');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '2') {
        setView('pr');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '3') {
        setView('secrets');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '4') {
        setView('mcp');
      } else if (
        !tuiMode &&
        !paletteOpen &&
        !connectOpen &&
        !shortcutsOpen &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === 'f'
      ) {
        e.preventDefault();
        void handleRemoteSync('fetch');
      } else if (
        !tuiMode &&
        !paletteOpen &&
        !connectOpen &&
        !shortcutsOpen &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === 'p'
      ) {
        e.preventDefault();
        void handleRemoteSync('pull');
      } else if (
        !tuiMode &&
        !paletteOpen &&
        !connectOpen &&
        !shortcutsOpen &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === 'P'
      ) {
        e.preventDefault();
        void handleRemoteSync('push', { setUpstream: !activeHeadBranch?.upstream });
      } else if (e.key.toLowerCase() === 'd') {
        setDiffMode((m) => (m === 'split' ? 'unified' : 'split'));
      } else if (e.key.toLowerCase() === 't') {
        setTuiMode((v) => !v);
      } else if (e.key.toLowerCase() === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepCommit(1);
      } else if (e.key.toLowerCase() === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        stepCommit(-1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeHeadBranch?.upstream,
    connectOpen,
    handleRemoteSync,
    paletteOpen,
    shortcutsOpen,
    stepCommit,
    tuiMode
  ]);

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const base: PaletteCommand[] = [
      {
        id: 'act-inspect',
        category: 'MCP/CLI',
        label: 'Inspect Repository (hypergit_inspect_repo)',
        hint: `hypergit inspect --repo ${repo.fullName} --json`,
        run: () => openActionInMcp('inspect_repo')
      },
      {
        id: 'act-diff',
        category: 'MCP/CLI',
        label: 'Visual Diff Selected Commit (hypergit_visual_diff)',
        hint: `hypergit diff ${effectiveSelectedCommit.shortSha} --tui`,
        run: () => openActionInMcp('visual_diff')
      },
      {
        id: 'act-graph',
        category: 'MCP/CLI',
        label: 'Branch & Commit DAG Graph (hypergit_branch_graph)',
        hint: 'hypergit graph --tui',
        run: () => openActionInMcp('branch_graph')
      },
      {
        id: 'act-pr',
        category: 'MCP/CLI',
        label: `PR #${repo.pr.number} Review & Gates (hypergit_pr_review)`,
        hint: `hypergit pr-review --base ${repo.pr.baseRef} --head ${repo.pr.headRef}`,
        shortcut: '2',
        run: () => {
          setTuiMode(false);
          setView('pr');
        }
      },
      {
        id: 'act-secret',
        category: 'MCP/CLI',
        label: 'Secret & Entropy Gate Check (hypergit_secret_check)',
        hint: 'hypergit secret-check --json',
        shortcut: '3',
        run: () => {
          setTuiMode(false);
          setView('secrets');
        }
      },
      {
        id: 'view-workbench',
        category: 'View',
        label: 'Switch to Graph & Instant Diff Workbench',
        shortcut: '1',
        run: () => {
          setTuiMode(false);
          setView('workbench');
        }
      },
      {
        id: 'toggle-diff',
        category: 'Diff',
        label: `Toggle Diff Layout (Current: ${diffMode})`,
        shortcut: 'd',
        run: () => setDiffMode((m) => (m === 'split' ? 'unified' : 'split'))
      },
      {
        id: 'toggle-tui',
        category: 'TUI',
        label: tuiMode ? 'Exit TUI Mirror to Web Workbench' : 'Enter TUI Terminal Mirror',
        shortcut: 't',
        run: () => setTuiMode((v) => !v)
      },
      {
        id: 'sync-fetch',
        category: 'Remote Sync',
        label: 'Fetch Remote Updates (hypergit_fetch)',
        hint: isBridgeConnected
          ? `hypergit fetch --json`
          : 'Requires hypergit bridge connection (read-only mode)',
        shortcut: 'f',
        run: () => void handleRemoteSync('fetch')
      },
      {
        id: 'sync-pull',
        category: 'Remote Sync',
        label: 'Pull Fast-Forward Updates (hypergit_pull)',
        hint: isBridgeConnected
          ? `hypergit pull --ff-only --json`
          : 'Requires hypergit bridge connection (read-only mode)',
        shortcut: 'p',
        run: () => void handleRemoteSync('pull')
      },
      {
        id: 'sync-push',
        category: 'Remote Sync',
        label: activeHeadBranch?.upstream
          ? 'Push Commits to Remote (hypergit_push)'
          : 'Publish Branch to Remote (hypergit_push --set-upstream)',
        hint: isBridgeConnected
          ? activeHeadBranch?.upstream
            ? 'hypergit push --json'
            : 'hypergit push --set-upstream --json'
          : 'Requires hypergit bridge connection (read-only mode)',
        shortcut: 'P',
        run: () => void handleRemoteSync('push', { setUpstream: !activeHeadBranch?.upstream })
      },
      {
        id: 'connect-git',
        category: 'Git',
        label: 'Connect Live Git Repository (GitHub / Local .git / Bridge)',
        hint: 'Load real commits, branches, diffs, and secret checks',
        run: () => openConnectModal()
      },
      ...allRepos.filter((r) => r.id !== repo.id).map((other) => ({
        id: `repo-${other.id}`,
        category: 'Repo',
        label: `Switch Repository → ${other.fullName}`,
        hint: other.hydrated === false ? `Load on select · ${other.defaultBranch}` : `HEAD: ${other.headBranch}`,
        run: () => handleSelectRepo(other.id)
      })),
      ...repo.commits.map((c) => ({
        id: `commit-${c.sha}`,
        category: 'Commit',
        label: `${c.shortSha} ${c.subject}`,
        hint: `${c.authorHandle} · ${c.relativeTime}`,
        run: () => {
          setTuiMode(false);
          setView('workbench');
          setSelectedSha(c.sha);
          setSelectedFile(null);
          setMobilePane('diff');
        }
      }))
    ];
    return base;
  }, [
    activeHeadBranch?.upstream,
    allRepos,
    diffMode,
    effectiveSelectedCommit.shortSha,
    handleRemoteSync,
    handleSelectRepo,
    isBridgeConnected,
    openActionInMcp,
    openConnectModal,
    repo,
    tuiMode
  ]);

  return (
    <div className="hg-shell">
      {/* Top Hyperbar */}
      <header className="hg-topbar">
        <div className="hg-brand-group">
          <button
            type="button"
            className="hg-brand-btn"
            onClick={() => {
              setTuiMode(false);
              setView('workbench');
            }}
            title="hypergit — superhypersource"
          >
            <span className="hg-brand-mark-wrap">
              <HypergitLogo width={18} height={18} />
            </span>
            <span className="hg-brand-name">hypergit</span>
          </button>

          <span className="hg-topbar-divider hg-hide-mobile" aria-hidden="true" />

          <div className="hg-repo-select-wrap">
            <select
              aria-label="Active repository"
              className="hg-repo-select"
              value={repo.id}
              onChange={(e) => handleSelectRepo(e.target.value)}
            >
              {allRepos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.hydrated === false ? `${r.fullName} (ready to load)` : r.fullName}
                </option>
              ))}
            </select>
          </div>

          <span className="hg-branch-pill hg-hide-tablet">
            <span className="hg-branch-dot" aria-hidden="true" />
            <BranchIcon size={11} />
            {repo.headBranch}
          </span>
        </div>

        <button
          type="button"
          className="hg-cmd-trigger hg-cmd-trigger-desktop"
          onClick={() => setPaletteOpen(true)}
        >
          <span className="hg-cmd-trigger-left">
            <SearchIcon size={13} />
            <span>Search commits, diffs, PR gates, MCP tools…</span>
          </span>
          <span className="hg-kbd">⌘K</span>
        </button>

        <div className="hg-topbar-actions">
          <button
            type="button"
            className={`hg-pill-btn ${tuiMode ? 'active' : ''}`}
            onClick={() => setTuiMode((v) => !v)}
            title="Toggle TUI Terminal Mirror (t)"
          >
            <TerminalIcon size={13} />
            <span className="hg-hide-tablet">TUI</span>
          </button>
          <button
            type="button"
            className="hg-pill-btn hg-hide-mobile"
            onClick={() => setShortcutsOpen(true)}
            title="Keyboard shortcuts (?)"
          >
            <span className="mono">?</span>
          </button>
          <button
            type="button"
            className={`hg-pill-btn hg-connect-cta ${repo.id.includes(':') ? 'success' : ''}`}
            onClick={() => openConnectModal()}
            title="Connect GitHub repo, local .git folder, or local CLI bridge"
          >
            <BranchIcon size={13} />
            <span className="hg-hide-mobile">
              {repo.id.startsWith('gh:')
                ? 'GitHub Live'
                : repo.id.startsWith('local:')
                  ? 'Local .git'
                  : repo.id.startsWith('bridge:')
                    ? 'Git Bridge'
                    : 'Connect Git'}
            </span>
          </button>
        </div>
      </header>

      {/* Navigation Subbar */}
      <nav className="hg-subbar" aria-label="Workbench views">
        <div className="hg-nav-tabs">
          <button
            type="button"
            className={`hg-nav-tab ${!tuiMode && view === 'workbench' ? 'active' : ''}`}
            onClick={() => {
              setTuiMode(false);
              setView('workbench');
            }}
          >
            <BranchIcon size={13} />
            <span>
              Graph<span className="hg-hide-mobile"> &amp; Diff</span>
            </span>
            <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>1</span>
          </button>

          <button
            type="button"
            className={`hg-nav-tab ${!tuiMode && view === 'pr' ? 'active' : ''}`}
            onClick={() => {
              setTuiMode(false);
              setView('pr');
            }}
          >
            <PrIcon size={13} />
            <span>PR #{repo.pr.number}</span>
            <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>2</span>
          </button>

          <button
            type="button"
            className={`hg-nav-tab ${!tuiMode && view === 'secrets' ? 'active' : ''}`}
            onClick={() => {
              setTuiMode(false);
              setView('secrets');
            }}
          >
            <ShieldIcon size={13} />
            <span>Secret Audit</span>
            <span
              className={`hg-badge-count ${commitSecretReport.passed ? 'ok' : 'alert'}`}
            >
              {commitSecretReport.passed ? '0' : commitSecretReport.findings.length}
            </span>
            <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>3</span>
          </button>

          <button
            type="button"
            className={`hg-nav-tab ${!tuiMode && view === 'mcp' ? 'active' : ''}`}
            onClick={() => {
              setTuiMode(false);
              setView('mcp');
            }}
          >
            <McpIcon size={13} />
            <span>
              <span className="hg-hide-mobile">MCP </span>Console
            </span>
            <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>4</span>
          </button>
        </div>

        <div className="hg-subbar-meta hg-hide-tablet">
          <span>HEAD {repo.headSha.slice(0, 7)}</span>
          <span>·</span>
          <span>dirty:{repo.dirtyCount}</span>
          <span>·</span>
          <span className="hg-mcp-ready-pill">
            <span className="hg-mcp-dot" aria-hidden="true" />
            MCP:ready
          </span>
        </div>
      </nav>

      {/* Stitch KPI Telemetry Ribbon */}
      {!tuiMode && (
        <section className="hg-kpi-ribbon" aria-label="Repository telemetry">
          <button
            type="button"
            className="hg-kpi-card"
            onClick={() => setView('workbench')}
          >
            <div className="hg-kpi-copy">
              <span className="hg-kpi-label">Commits</span>
              <div className="hg-kpi-value-row">
                <span className="hg-kpi-value mono">{repo.commits.length}</span>
                <span className="hg-kpi-delta mono" style={{ color: 'var(--hg-emerald)' }}>
                  HEAD {repo.headSha.slice(0, 7)}
                </span>
              </div>
            </div>
            <span className="hg-kpi-icon cyan">
              <BranchIcon size={15} />
            </span>
          </button>

          <div
            ref={syncCardRef}
            className="hg-kpi-card hg-sync-card"
            aria-label="Remote sync status and controls"
          >
            <div className="hg-kpi-copy">
              <span className="hg-kpi-label">
                Ahead / Behind
                {activeHeadBranch?.upstream
                  ? ` · ${activeHeadBranch.upstream}`
                  : isBridgeConnected
                    ? ' · unpublished'
                    : ' · read-only'}
              </span>
              <div className="hg-kpi-value-row mono">
                <span className="hg-kpi-value" style={{ color: 'var(--hg-cyan)' }}>
                  ↑{aheadCount}
                </span>
                <span style={{ color: 'var(--hg-text-dim)' }}>/</span>
                <span className="hg-kpi-delta">↓{behindCount}</span>
                <span className="hg-kpi-meta">dirty:{repo.dirtyCount}</span>
              </div>
            </div>
            <div className="hg-sync-controls">
              <button
                type="button"
                className={`hg-sync-btn ${!isBridgeConnected ? 'readonly' : ''}`}
                disabled={!isBridgeConnected || syncBusy !== null}
                title={
                  isBridgeConnected
                    ? `${adaptiveSync.label} (${adaptiveSync.shortcut})`
                    : 'Remote sync disabled in read-only mode — connect hypergit bridge'
                }
                onClick={() =>
                  void handleRemoteSync(adaptiveSync.operation, {
                    setUpstream: adaptiveSync.setUpstream
                  })
                }
              >
                {syncBusy
                  ? syncBusy === 'fetch'
                    ? 'Fetching…'
                    : syncBusy === 'pull'
                      ? 'Pulling…'
                      : 'Pushing…'
                  : isBridgeConnected
                    ? adaptiveSync.label
                    : 'Read-only'}
              </button>
              <button
                type="button"
                className={`hg-sync-menu-trigger ${!isBridgeConnected ? 'readonly' : ''}`}
                aria-label="Remote sync actions menu"
                aria-expanded={syncMenuOpen}
                aria-haspopup="menu"
                onClick={() => setSyncMenuOpen((v) => !v)}
                title={
                  isBridgeConnected
                    ? 'More sync actions (Fetch, Pull, Push)'
                    : 'Connect hypergit bridge for remote sync'
                }
              >
                ▾
              </button>
            </div>
            {syncMenuOpen && (
              <div className="hg-sync-menu" role="menu" aria-label="Remote sync actions">
                {!isBridgeConnected && (
                  <div className="hg-sync-readonly-note">
                    <span>
                      Remote sync is disabled in read-only mode. Connect{' '}
                      <span className="mono">hypergit bridge</span> for write and remote sync access.
                    </span>
                    <button
                      type="button"
                      className="hg-pill-btn active"
                      style={{ alignSelf: 'flex-start', height: 26, fontSize: 11 }}
                      onClick={() => {
                        setSyncMenuOpen(false);
                        openConnectModal('bridge');
                      }}
                    >
                      Connect hypergit bridge
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="hg-sync-menu-item"
                  disabled={!isBridgeConnected || syncBusy !== null}
                  onClick={() => void handleRemoteSync('fetch')}
                >
                  <span>Fetch remote</span>
                  <span className="hg-kbd">f</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="hg-sync-menu-item"
                  disabled={!isBridgeConnected || syncBusy !== null}
                  onClick={() => void handleRemoteSync('pull')}
                >
                  <span>Pull (--ff-only)</span>
                  <span className="hg-kbd">p</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="hg-sync-menu-item"
                  disabled={!isBridgeConnected || syncBusy !== null}
                  onClick={() =>
                    void handleRemoteSync('push', { setUpstream: !activeHeadBranch?.upstream })
                  }
                >
                  <span>{activeHeadBranch?.upstream ? 'Push branch' : 'Publish branch (-u)'}</span>
                  <span className="hg-kbd">P</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className="hg-kpi-card"
            onClick={() => setView('pr')}
          >
            <div className="hg-kpi-copy">
              <span className="hg-kpi-label">PR #{repo.pr.number} Readiness</span>
              <div className="hg-kpi-value-row">
                <span
                  className="hg-kpi-value mono"
                  style={{
                    color: prReviewReport.mergeable ? 'var(--hg-emerald)' : 'var(--hg-rose)'
                  }}
                >
                  {prReadinessScore}/100
                </span>
                <span className="hg-kpi-meta mono">
                  {passedGatesCount}/{prReviewReport.gates.length} gates
                </span>
              </div>
            </div>
            <div className="hg-ring-wrap" aria-hidden="true">
              <svg className="hg-ring-svg" viewBox="0 0 36 36">
                <circle cx="18" cy="18" r="14" className="hg-ring-track" />
                <circle
                  cx="18"
                  cy="18"
                  r="14"
                  className="hg-ring-fill"
                  style={{
                    stroke: prReviewReport.mergeable ? 'var(--hg-emerald)' : 'var(--hg-rose)',
                    strokeDashoffset: `${88 - (88 * prReadinessScore) / 100}`
                  }}
                />
              </svg>
              <span className="hg-ring-text mono">{prReadinessScore}</span>
            </div>
          </button>

          <button
            type="button"
            className="hg-kpi-card"
            onClick={() => setView('secrets')}
          >
            <div className="hg-kpi-copy">
              <span className="hg-kpi-label">Secret Entropy Gate</span>
              <div className="hg-kpi-value-row">
                {commitSecretReport.passed ? (
                  <span className="hg-kpi-pill ok mono">
                    <span className="hg-dot-sm ok" />
                    0 Flags
                  </span>
                ) : (
                  <span className="hg-kpi-pill alert mono">
                    <span className="hg-dot-sm alert" />
                    {commitSecretReport.findings.length} Flag
                  </span>
                )}
                <span className="hg-kpi-pill clean mono">
                  {commitSecretReport.scannedFiles} Scanned
                </span>
              </div>
            </div>
            <span className={`hg-kpi-icon ${commitSecretReport.passed ? 'emerald' : 'rose'}`}>
              <ShieldIcon size={15} />
            </span>
          </button>
        </section>
      )}

      {!tuiMode && syncFeedback && (
        <div
          className={`hg-sync-banner ${syncFeedback.kind}`}
          role={syncFeedback.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{syncFeedback.message}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {syncFeedback.showBridgeCta && (
              <button
                type="button"
                className="hg-pill-btn active"
                style={{ height: 24, fontSize: 11 }}
                onClick={() => {
                  setSyncFeedback(null);
                  openConnectModal('bridge');
                }}
              >
                Connect Bridge
              </button>
            )}
            <button
              type="button"
              className="hg-kbd"
              aria-label="Dismiss sync notification"
              onClick={() => setSyncFeedback(null)}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="hg-workspace">
        {tuiMode ? (
          <TuiMirror
            repo={repo}
            selectedSha={effectiveSelectedCommit.sha}
            onExitTui={() => setTuiMode(false)}
          />
        ) : view === 'workbench' ? (
          <div className="hg-cockpit">
            <div className="hg-mobile-pane-bar">
              <button
                type="button"
                className={`hg-pill-btn ${mobilePane === 'graph' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => setMobilePane('graph')}
              >
                Branch Graph ({repo.commits.length})
              </button>
              <button
                type="button"
                className={`hg-pill-btn ${mobilePane === 'diff' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => setMobilePane('diff')}
              >
                Diff ({effectiveSelectedCommit.shortSha})
              </button>
            </div>

            <div className={mobilePane === 'graph' ? 'hg-pane' : 'hg-pane hg-pane-hidden-mobile'}>
              <BranchGraph
                commits={repo.commits}
                branches={repo.branches}
                headSha={repo.headSha}
                selectedSha={effectiveSelectedCommit.sha}
                onSelectCommit={handleSelectCommit}
                onRunCliGraph={handleRunCliGraph}
                loading={isRepoHydrating}
                error={activeRepoError}
                onRetry={handleRetryHydration}
              />
            </div>

            <div className={mobilePane === 'diff' ? 'hg-pane' : 'hg-pane hg-pane-hidden-mobile'}>
              <DiffViewer
                commit={effectiveSelectedCommit}
                diffMode={diffMode}
                onToggleDiffMode={() => setDiffMode((m) => (m === 'split' ? 'unified' : 'split'))}
                selectedFile={selectedFile}
                onSelectFile={setSelectedFile}
                onInspectSecrets={() => setView('secrets')}
                onRunCliDiff={() => openActionInMcp('visual_diff')}
                onOpenPrGate={() => setView('pr')}
                loading={isRepoHydrating || isCommitLoading}
                loadingMessage={
                  isRepoHydrating
                    ? `Loading ${repo.fullName} from GitHub…`
                    : `Loading commit diff for ${effectiveSelectedCommit.shortSha} from GitHub…`
                }
                error={activeDiffError}
                onRetry={handleRetryHydration}
              />
            </div>
          </div>
        ) : view === 'pr' ? (
          <PrReviewView
            repo={repo}
            headCommit={headCommit}
            secretReport={headSecretReport}
            report={prReviewReport}
            secretRemediated={secretRemediated}
            onToggleSecretRemediation={() => setSecretRemediated((v) => !v)}
            onRunCliPrReview={() => openActionInMcp('pr_review')}
          />
        ) : view === 'secrets' ? (
          <SecretCheckView
            commit={effectiveSelectedCommit}
            onRunCliSecretCheck={() => openActionInMcp('secret_check')}
          />
        ) : (
          <McpConsoleView
            repo={repo}
            selectedAction={mcpAction}
            onSelectAction={setMcpAction}
            selectedSha={effectiveSelectedCommit.sha}
          />
        )}
      </main>

      {/* Bottom Statusbar */}
      <footer className="hg-statusbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span style={{ color: 'var(--hg-cyan)' }}>{repo.fullName}</span>
          <a
            href="https://github.com/superhypersource"
            target="_blank"
            rel="noreferrer"
            className="hg-hide-mobile"
            style={{ color: 'var(--hg-text-muted)', textDecoration: 'none' }}
          >
            github.com/superhypersource
          </a>
          <span className="hg-hide-mobile">{repo.license}</span>
          <span className="hg-hide-tablet">/design CC-BY-SA-4.0</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="hg-hide-mobile">
            {tuiMode
              ? '1-5 TUI Tabs · t Exit TUI · ⌘K Palette'
              : '⌘K Palette · j/k Commits · d Diff · t TUI'}
          </span>
          <span style={{ color: commitSecretReport.passed ? 'var(--hg-emerald)' : 'var(--hg-rose)' }}>
            {commitSecretReport.passed ? 'SEC:PASS' : 'SEC:ALERT'}
          </span>
        </div>
      </footer>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={paletteCommands}
      />

      <ConnectGitModal
        open={connectOpen}
        initialTab={connectInitialTab}
        onClose={() => setConnectOpen(false)}
        onConnected={handleRepoConnected}
      />

      {shortcutsOpen && (
        <div
          className="hg-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShortcutsOpen(false);
          }}
        >
          <div className="hg-palette" style={{ maxWidth: 460, padding: 16 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 12
              }}
            >
              <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-cyan)' }}>
                hypergit Keyboard Map
              </span>
              <button type="button" className="hg-kbd" onClick={() => setShortcutsOpen(false)}>
                ESC
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
              {[
                ['⌘K / /', 'Open Command Palette'],
                ['1 – 4', 'Switch Graph&Diff / PR / Secrets / MCP (Web)'],
                ['1 – 5', 'Switch :graph / :diff / :inspect / :pr / :secret (TUI)'],
                ['j / k', 'Select next / previous commit'],
                ['f / p / P', 'Fetch / Pull (--ff-only) / Push (bridge repo)'],
                ['d', 'Toggle Split vs Unified diff'],
                ['t', 'Toggle TUI Terminal Mirror'],
                ['?', 'Toggle this keyboard reference']
              ].map(([key, label]) => (
                <div
                  key={key}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    padding: '6px 0',
                    borderBottom: '1px solid var(--hg-border-subtle)'
                  }}
                >
                  <span style={{ color: 'var(--hg-text-secondary)' }}>{label}</span>
                  <span className="hg-kbd">{key}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
