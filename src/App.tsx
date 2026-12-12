import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEMO_REPOS } from './core/demoRepo';
import { analyzeSecretRisk, evaluatePrReview } from './core/engine';
import { connectGitHubRepo, fetchGitHubCommitDetail } from './core/gitBrowserConnector';
import type { CommitNode, HyperActionName, RepoSnapshot } from './core/types';
import { BranchGraph } from './components/BranchGraph';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ConnectGitModal } from './components/ConnectGitModal';
import { DiffViewer } from './components/DiffViewer';
import {
  BranchIcon,
  HypergitLogo,
  McpIcon,
  PrIcon,
  RefreshIcon,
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
  diffStatus: 'loaded',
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
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mcpAction, setMcpAction] = useState<HyperActionName>('inspect_repo');
  const [secretRemediated, setSecretRemediated] = useState(false);
  const [ghToken, setGhToken] = useState('');
  const [isRefreshingRepo, setIsRefreshingRepo] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [hydratingRepoId, setHydratingRepoId] = useState<string | null>(null);
  const [hydrationError, setHydrationError] = useState<{ key: string; message: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const diffRequestIdRef = useRef(0);
  const refreshRequestIdRef = useRef(0);

  const handleSelectRepo = useCallback(
    (nextId: string) => {
      const found = allRepos.find((r) => r.id === nextId) ?? allRepos[0];
      setRepoId(found.id);
      setSelectedSha(found.commits[0]?.sha ?? '');
      setSelectedFile(null);
      setSecretRemediated(false);
      setRefreshError(null);
      setHydrationError(null);
    },
    [allRepos]
  );

  const handleRepoConnected = useCallback((connectedList: RepoSnapshot[], token?: string) => {
    if (connectedList.length === 0) return;
    if (connectedList[0].id.startsWith('gh:') && token !== undefined) {
      setGhToken(token);
    }
    const ids = new Set(connectedList.map((r) => r.id));
    setCustomRepos((prev) => [...connectedList, ...prev.filter((r) => !ids.has(r.id))]);
    const primary = connectedList[0];
    setRepoId(primary.id);
    setSelectedSha(primary.commits[0]?.sha ?? '');
    setSelectedFile(null);
    setSecretRemediated(false);
    setRefreshError(null);
    setHydratingRepoId(null);
    setHydrationError(null);
    setTuiMode(false);
    setView('workbench');
  }, []);

  const updateCommitInCustomRepos = useCallback(
    (targetRepoId: string, targetSha: string, updater: (commit: CommitNode) => CommitNode) => {
      setCustomRepos((prev) =>
        prev.map((r) => {
          if (r.id !== targetRepoId) return r;
          let changed = false;
          const nextCommits = r.commits.map((c) => {
            if (c.sha !== targetSha) return c;
            changed = true;
            return updater(c);
          });
          return changed ? { ...r, commits: nextCommits } : r;
        })
      );
    },
    []
  );

  const loadCommitDiff = useCallback(
    async (targetRepoId: string, repoFullName: string, targetSha: string) => {
      const requestId = ++diffRequestIdRef.current;
      updateCommitInCustomRepos(targetRepoId, targetSha, (c) => ({
        ...c,
        diffStatus: 'loading',
        diffError: undefined
      }));

      try {
        const payload = await fetchGitHubCommitDetail(
          repoFullName,
          targetSha,
          ghToken.trim() || undefined
        );
        if (diffRequestIdRef.current !== requestId) {
          updateCommitInCustomRepos(targetRepoId, targetSha, (c) =>
            c.diffStatus === 'loading' ? { ...c, diffStatus: 'unloaded' } : c
          );
          return;
        }
        updateCommitInCustomRepos(targetRepoId, targetSha, (c) => ({
          ...c,
          files: payload.files,
          totalAdditions: payload.totalAdditions,
          totalDeletions: payload.totalDeletions,
          diffStatus: 'loaded',
          diffError: undefined,
          detailsLoaded: true
        }));
      } catch (err) {
        if (diffRequestIdRef.current !== requestId) {
          updateCommitInCustomRepos(targetRepoId, targetSha, (c) =>
            c.diffStatus === 'loading' ? { ...c, diffStatus: 'unloaded' } : c
          );
          return;
        }
        updateCommitInCustomRepos(targetRepoId, targetSha, (c) => ({
          ...c,
          diffStatus: 'error',
          diffError: (err as Error).message || 'Failed to load commit diff from GitHub.'
        }));
      }
    },
    [ghToken, updateCommitInCustomRepos]
  );

  const handleRefreshGitHubRepo = useCallback(async () => {
    if (!repo.id.startsWith('gh:') || isRefreshingRepo) return;
    const targetRepoId = repo.id;
    const targetFullName = repo.fullName;
    const reqId = ++refreshRequestIdRef.current;
    setIsRefreshingRepo(true);
    setRefreshError(null);
    try {
      const refreshed = await connectGitHubRepo(targetFullName, ghToken.trim() || undefined, {
        forceRefresh: true
      });
      setCustomRepos((prev) => {
        const exists = prev.some((r) => r.id === refreshed.id);
        if (!exists) return [refreshed, ...prev];
        return prev.map((r) => (r.id === refreshed.id ? refreshed : r));
      });
      if (refreshRequestIdRef.current === reqId) {
        setSelectedSha((prevSha) =>
          refreshed.commits.some((c) => c.sha === prevSha)
            ? prevSha
            : (refreshed.commits[0]?.sha ?? '')
        );
        setSelectedFile(null);
      }
    } catch (err) {
      if (refreshRequestIdRef.current === reqId && repoId === targetRepoId) {
        setRefreshError((err as Error).message || 'Failed to refresh GitHub repository.');
      }
    } finally {
      if (refreshRequestIdRef.current === reqId) {
        setIsRefreshingRepo(false);
      }
    }
  }, [ghToken, isRefreshingRepo, repo.fullName, repo.id, repoId]);

  const selectedCommit = useMemo(
    () => repo.commits.find((c) => c.sha === selectedSha) ?? repo.commits[0] ?? EMPTY_COMMIT_PLACEHOLDER,
    [repo.commits, selectedSha]
  );

  useEffect(() => {
    return () => {
      diffRequestIdRef.current += 1;
    };
  }, [repo.id, selectedSha]);

  useEffect(() => {
    if (!repo.id.startsWith('gh:') || repo.hydrated === false) return;
    if (!selectedCommit?.sha || selectedCommit.diffStatus !== 'unloaded') return;
    void loadCommitDiff(repo.id, repo.fullName, selectedCommit.sha);
  }, [repo.id, repo.fullName, repo.hydrated, selectedCommit?.sha, selectedCommit?.diffStatus, loadCommitDiff]);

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

  // Hydrate an unloaded GitHub organization repository on first selection
  useEffect(() => {
    if (!repo.id.startsWith('gh:') || repo.hydrated !== false) return;
    if (hydrationError?.key === repoErrorKey) return;

    let cancelled = false;
    setHydratingRepoId(repo.id);

    void connectGitHubRepo(repo.fullName, ghToken.trim() || undefined)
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

  const handleRetryHydration = useCallback(() => {
    setHydrationError(null);
    setRetryNonce((n) => n + 1);
  }, []);

  const isRepoHydrating =
    repo.id.startsWith('gh:') &&
    repo.hydrated === false &&
    (hydratingRepoId === repo.id || hydrationError?.key !== repoErrorKey);
  const activeRepoError = hydrationError?.key === repoErrorKey ? hydrationError.message : null;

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
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '1') {
        setView('workbench');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '2') {
        setView('pr');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '3') {
        setView('secrets');
      } else if (!tuiMode && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '4') {
        setView('mcp');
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
  }, [stepCommit, tuiMode]);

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
        id: 'connect-git',
        category: 'Git',
        label: 'Connect Live Git Repository (GitHub / Local .git / Bridge)',
        hint: 'Load real commits, branches, diffs, and secret checks',
        run: () => setConnectOpen(true)
      },
      ...(repo.id.startsWith('gh:')
        ? [
            {
              id: 'refresh-github-repo',
              category: 'Git',
              label: `Refresh Active GitHub Repository (${repo.fullName})`,
              hint: 'Re-fetch commits, branches, and PR metadata in place',
              run: () => void handleRefreshGitHubRepo()
            }
          ]
        : []),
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
    allRepos,
    diffMode,
    effectiveSelectedCommit.shortSha,
    handleRefreshGitHubRepo,
    handleSelectRepo,
    openActionInMcp,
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
          {repo.id.startsWith('gh:') && (
            <button
              type="button"
              className="hg-pill-btn"
              onClick={() => void handleRefreshGitHubRepo()}
              disabled={isRefreshingRepo}
              title={`Refresh ${repo.fullName} from GitHub`}
              aria-label="Refresh GitHub repository"
            >
              <RefreshIcon size={13} className={isRefreshingRepo ? 'hg-spin' : undefined} />
              <span className="hg-hide-mobile">{isRefreshingRepo ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          )}
          <button
            type="button"
            className={`hg-pill-btn hg-connect-cta ${repo.id.includes(':') ? 'success' : ''}`}
            onClick={() => setConnectOpen(true)}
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

      {refreshError && (
        <div className="hg-refresh-error-bar" role="alert">
          <span>Refresh failed: {refreshError}</span>
          <button
            type="button"
            className="hg-pill-btn"
            style={{ height: 22, padding: '0 8px', fontSize: 11 }}
            onClick={() => setRefreshError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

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

          <button
            type="button"
            className="hg-kpi-card"
            onClick={() => setView('workbench')}
          >
            <div className="hg-kpi-copy">
              <span className="hg-kpi-label">Ahead / Behind</span>
              <div className="hg-kpi-value-row mono">
                <span className="hg-kpi-value" style={{ color: 'var(--hg-cyan)' }}>
                  ↑{aheadCount}
                </span>
                <span style={{ color: 'var(--hg-text-dim)' }}>/</span>
                <span className="hg-kpi-delta">↓{behindCount}</span>
                <span className="hg-kpi-meta">dirty:{repo.dirtyCount}</span>
              </div>
            </div>
            <span className="hg-kpi-icon muted">
              <TerminalIcon size={15} />
            </span>
          </button>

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
                repoId={repo.id}
                repoFullName={repo.fullName}
                isGitHubRepo={repo.id.startsWith('gh:')}
                commit={effectiveSelectedCommit}
                diffMode={diffMode}
                onToggleDiffMode={() => setDiffMode((m) => (m === 'split' ? 'unified' : 'split'))}
                selectedFile={selectedFile}
                onSelectFile={setSelectedFile}
                onInspectSecrets={() => setView('secrets')}
                onRunCliDiff={() => openActionInMcp('visual_diff')}
                onOpenPrGate={() => setView('pr')}
                onLoadCommitDiff={
                  repo.id.startsWith('gh:') && repo.hydrated !== false && effectiveSelectedCommit.sha
                    ? () => void loadCommitDiff(repo.id, repo.fullName, effectiveSelectedCommit.sha)
                    : undefined
                }
                loading={isRepoHydrating}
                loadingMessage={
                  isRepoHydrating ? `Loading ${repo.fullName} from GitHub…` : undefined
                }
                error={activeRepoError}
                onRetry={activeRepoError ? handleRetryHydration : undefined}
              />
            </div>
          </div>
        ) : view === 'pr' ? (
          <PrReviewView
            key={repo.id}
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
        onClose={() => setConnectOpen(false)}
        onConnected={handleRepoConnected}
        ghToken={ghToken}
        onGhTokenChange={setGhToken}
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
