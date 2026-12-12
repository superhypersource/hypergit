import { useCallback, useEffect, useMemo, useState } from 'react';
import { DEMO_REPOS } from './core/demoRepo';
import { analyzeSecretRisk, evaluatePrReview } from './core/engine';
import { connectGitHubRepo, fetchGitHubCommitDetail } from './core/gitBrowserConnector';
import type { CommitNode, HyperActionName, RepoSnapshot } from './core/types';
import {
  formatShortcutHint,
  readShortcutMode,
  shortcutModeLabel,
  useKeyboardShortcuts,
  writeShortcutMode,
  type ShortcutMode
} from './hooks/useKeyboardShortcuts';
import { BranchGraph } from './components/BranchGraph';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ConnectGitModal } from './components/ConnectGitModal';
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
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutMode, setShortcutModeState] = useState<ShortcutMode>(() => readShortcutMode());
  const [mcpAction, setMcpAction] = useState<HyperActionName>('inspect_repo');
  const [secretRemediated, setSecretRemediated] = useState(false);
  const [hydratingRepoId, setHydratingRepoId] = useState<string | null>(null);
  const [loadingCommitKey, setLoadingCommitKey] = useState<string | null>(null);
  const [hydrationError, setHydrationError] = useState<{ key: string; message: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [ghToken, setGhToken] = useState<string | undefined>(undefined);

  const handleSetShortcutMode = useCallback((nextMode: ShortcutMode) => {
    setShortcutModeState(nextMode);
    writeShortcutMode(nextMode);
  }, []);

  const handleSelectRepo = useCallback(
    (nextId: string) => {
      const found = allRepos.find((r) => r.id === nextId) ?? allRepos[0];
      setRepoId(found.id);
      setSelectedSha(found.commits[0]?.sha ?? '');
      setSelectedFile(null);
      setSecretRemediated(false);
      setHydrationError(null);
    },
    [allRepos]
  );

  const handleRepoConnected = useCallback((connectedList: RepoSnapshot[], token?: string) => {
    if (connectedList.length === 0) return;
    if (connectedList[0].id.startsWith('gh:')) {
      setGhToken(token);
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
    setTuiMode(false);
    setView('workbench');
  }, []);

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

  const openActionInMcp = useCallback((action: HyperActionName) => {
    setMcpAction(action);
    setTuiMode(false);
    setView('mcp');
  }, []);

  const handleSelectCommit = useCallback((sha: string, options?: { keepMobilePane?: boolean }) => {
    setSelectedSha(sha);
    setSelectedFile(null);
    setHydrationError(null);
    if (!options?.keepMobilePane) {
      setMobilePane('diff');
    }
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

  const handleTogglePalette = useCallback(() => setPaletteOpen((v) => !v), []);
  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleToggleShortcuts = useCallback(() => setShortcutsOpen((v) => !v), []);
  const handleCloseModals = useCallback(() => {
    setPaletteOpen(false);
    setConnectOpen(false);
    setShortcutsOpen(false);
  }, []);
  const handleSelectView = useCallback((nextView: PrimaryView) => {
    setTuiMode(false);
    setView(nextView);
  }, []);
  const handleToggleDiffMode = useCallback(
    () => setDiffMode((m) => (m === 'split' ? 'unified' : 'split')),
    []
  );
  const handleToggleTuiMode = useCallback(() => setTuiMode((v) => !v), []);

  useKeyboardShortcuts({
    mode: shortcutMode,
    tuiMode,
    onTogglePalette: handleTogglePalette,
    onOpenPalette: handleOpenPalette,
    onToggleShortcuts: handleToggleShortcuts,
    onCloseModals: handleCloseModals,
    onSelectView: handleSelectView,
    onToggleDiffMode: handleToggleDiffMode,
    onToggleTuiMode: handleToggleTuiMode,
    onStepCommit: stepCommit
  });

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
        shortcut: formatShortcutHint('2', shortcutMode),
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
        shortcut: formatShortcutHint('3', shortcutMode),
        run: () => {
          setTuiMode(false);
          setView('secrets');
        }
      },
      {
        id: 'view-workbench',
        category: 'View',
        label: 'Switch to Graph & Instant Diff Workbench',
        shortcut: formatShortcutHint('1', shortcutMode),
        run: () => {
          setTuiMode(false);
          setView('workbench');
        }
      },
      {
        id: 'toggle-diff',
        category: 'Diff',
        label: `Toggle Diff Layout (Current: ${diffMode})`,
        shortcut: formatShortcutHint('d', shortcutMode),
        run: () => setDiffMode((m) => (m === 'split' ? 'unified' : 'split'))
      },
      {
        id: 'toggle-tui',
        category: 'TUI',
        label: tuiMode ? 'Exit TUI Mirror to Web Workbench' : 'Enter TUI Terminal Mirror',
        shortcut: formatShortcutHint('t', shortcutMode),
        run: () => setTuiMode((v) => !v)
      },
      {
        id: 'shortcuts-mode-single',
        category: 'Accessibility',
        label: `Keyboard Shortcuts: Single-key${shortcutMode === 'single-key' ? ' (Active)' : ''}`,
        hint: 'Enable single-character shortcuts (/, ?, 1-4, d, t, j, k)',
        run: () => handleSetShortcutMode('single-key')
      },
      {
        id: 'shortcuts-mode-modifier',
        category: 'Accessibility',
        label: `Keyboard Shortcuts: Modifier only (Alt+Shift)${shortcutMode === 'modifier-only' ? ' (Active)' : ''}`,
        hint: 'Require Alt+Shift for character shortcuts; ⌘K and Esc stay active',
        run: () => handleSetShortcutMode('modifier-only')
      },
      {
        id: 'shortcuts-mode-off',
        category: 'Accessibility',
        label: `Keyboard Shortcuts: Off${shortcutMode === 'off' ? ' (Active)' : ''}`,
        hint: 'Disable character shortcuts for speech input; ⌘K and Esc stay active',
        run: () => handleSetShortcutMode('off')
      },
      {
        id: 'open-shortcuts-map',
        category: 'Accessibility',
        label: `Open Keyboard Map & Shortcut Settings (Current: ${shortcutModeLabel(shortcutMode)})`,
        shortcut: formatShortcutHint('?', shortcutMode),
        run: () => setShortcutsOpen(true)
      },
      {
        id: 'connect-git',
        category: 'Git',
        label: 'Connect Live Git Repository (GitHub / Local .git / Bridge)',
        hint: 'Load real commits, branches, diffs, and secret checks',
        run: () => setConnectOpen(true)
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
    allRepos,
    diffMode,
    effectiveSelectedCommit.shortSha,
    handleSelectRepo,
    handleSetShortcutMode,
    openActionInMcp,
    repo,
    shortcutMode,
    tuiMode
  ]);

  const tuiHint = formatShortcutHint('t', shortcutMode);
  const helpHint = formatShortcutHint('?', shortcutMode);
  const nav1Hint = formatShortcutHint('1', shortcutMode);
  const nav2Hint = formatShortcutHint('2', shortcutMode);
  const nav3Hint = formatShortcutHint('3', shortcutMode);
  const nav4Hint = formatShortcutHint('4', shortcutMode);

  const statusShortcutSummary = tuiMode
    ? shortcutMode === 'single-key'
      ? '1-5 TUI Tabs · t Exit TUI · ⌘K Palette'
      : shortcutMode === 'modifier-only'
        ? 'Alt+Shift+1-5 TUI Tabs · Alt+Shift+T Exit TUI · ⌘K Palette'
        : '⌘K Palette · Shortcuts: Off'
    : shortcutMode === 'single-key'
      ? '⌘K Palette · j/k Commits · d Diff · t TUI'
      : shortcutMode === 'modifier-only'
        ? '⌘K Palette · Alt+Shift+J/K Commits · Alt+Shift+D Diff · Alt+Shift+T TUI'
        : '⌘K Palette · Shortcuts: Off';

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
            title={tuiHint ? `Toggle TUI Terminal Mirror (${tuiHint})` : 'Toggle TUI Terminal Mirror'}
          >
            <TerminalIcon size={13} />
            <span className="hg-hide-tablet">TUI</span>
          </button>
          <button
            type="button"
            className="hg-pill-btn hg-hide-mobile"
            onClick={() => setShortcutsOpen(true)}
            aria-label="Keyboard shortcuts"
            title={helpHint ? `Keyboard shortcuts (${helpHint})` : 'Keyboard shortcuts'}
          >
            <span className="mono">?</span>
          </button>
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
            {nav1Hint && (
              <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>{nav1Hint}</span>
            )}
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
            {nav2Hint && (
              <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>{nav2Hint}</span>
            )}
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
            {nav3Hint && (
              <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>{nav3Hint}</span>
            )}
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
            {nav4Hint && (
              <span className={`hg-kbd hg-hide-mobile ${tuiMode ? 'dimmed' : ''}`}>{nav4Hint}</span>
            )}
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
            shortcutMode={shortcutMode}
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
                shortcutMode={shortcutMode}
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
                shortcutMode={shortcutMode}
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
          <span className="hg-hide-mobile">{statusShortcutSummary}</span>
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
      />

      {shortcutsOpen && (
        <div
          className="hg-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="hypergit Keyboard Map"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShortcutsOpen(false);
          }}
        >
          <div className="hg-palette" style={{ maxWidth: 480, padding: 16 }}>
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

            <div style={{ marginBottom: 12 }}>
              <div className="hg-metric-label" style={{ marginBottom: 6 }}>
                Character Shortcut Mode
              </div>
              <div
                className="hg-shortcut-mode-group"
                role="radiogroup"
                aria-label="Character shortcut mode"
              >
                {(
                  [
                    {
                      value: 'single-key',
                      label: 'Single-key',
                      desc: 'Default keys'
                    },
                    {
                      value: 'modifier-only',
                      label: 'Modifier only',
                      desc: 'Alt+Shift+key'
                    },
                    {
                      value: 'off',
                      label: 'Off',
                      desc: 'Speech-safe'
                    }
                  ] as const
                ).map((option) => {
                  const active = shortcutMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`hg-shortcut-mode-btn ${active ? 'active' : ''}`}
                      onClick={() => handleSetShortcutMode(option.value)}
                    >
                      <span style={{ fontWeight: 600, fontSize: 12 }}>{option.label}</span>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--hg-text-muted)' }}>
                        {option.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--hg-text-muted)' }}>
                <span className="mono">⌘K / Ctrl+K</span> and <span className="mono">Esc</span>{' '}
                always remain active in every mode.
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
              {[
                [
                  shortcutMode === 'single-key'
                    ? '⌘K / /'
                    : shortcutMode === 'modifier-only'
                      ? '⌘K / Alt+Shift+/'
                      : '⌘K',
                  'Open Command Palette'
                ],
                [
                  shortcutMode === 'single-key'
                    ? '1 – 4'
                    : shortcutMode === 'modifier-only'
                      ? 'Alt+Shift+1–4'
                      : 'Off',
                  'Switch Graph&Diff / PR / Secrets / MCP (Web)'
                ],
                [
                  shortcutMode === 'single-key'
                    ? '1 – 5'
                    : shortcutMode === 'modifier-only'
                      ? 'Alt+Shift+1–5'
                      : 'Off',
                  'Switch :graph / :diff / :inspect / :pr / :secret (TUI)'
                ],
                [
                  shortcutMode === 'single-key'
                    ? 'j / k'
                    : shortcutMode === 'modifier-only'
                      ? 'Alt+Shift+J / K'
                      : 'Off',
                  'Select next / previous commit'
                ],
                ['↑ / ↓', 'Step commits (when Commit DAG focused)'],
                [
                  formatShortcutHint('d', shortcutMode) ?? 'Off',
                  'Toggle Split vs Unified diff'
                ],
                [
                  formatShortcutHint('t', shortcutMode) ?? 'Off',
                  'Toggle TUI Terminal Mirror'
                ],
                [
                  formatShortcutHint('?', shortcutMode) ?? 'Off',
                  'Toggle this keyboard reference'
                ]
              ].map(([key, label]) => (
                <div
                  key={label}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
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
