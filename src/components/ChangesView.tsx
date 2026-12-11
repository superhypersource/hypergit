import { useCallback, useEffect, useMemo, useState } from 'react';
import { analyzeSecretRisk } from '../core/engine';
import {
  bridgeCommitChanges,
  bridgeDiscardFile,
  bridgeStageFiles,
  bridgeUnstageFiles,
  hasBridgeConnection,
  refreshLocalBridge
} from '../core/gitBrowserConnector';
import type { DiffFile, RepoSnapshot, WorkingTreeEntry } from '../core/types';
import { DiffFileCard } from './DiffViewer';
import { DiffIcon, ShieldIcon } from './Icons';

interface ChangesViewProps {
  repo: RepoSnapshot;
  diffMode: 'split' | 'unified';
  onToggleDiffMode: () => void;
  onRepoUpdated: (nextRepo: RepoSnapshot, opts?: { selectHead?: boolean }) => void;
  onOpenConnectBridge: () => void;
  onInspectSecrets: () => void;
}

type ChangeScope = 'staged' | 'unstaged';

interface ChangeItem {
  key: string;
  scope: ChangeScope;
  path: string;
  entry: WorkingTreeEntry;
  badge: string;
  additions: number;
  deletions: number;
  diffFile: DiffFile | null;
}

function getStagedBadge(entry: WorkingTreeEntry): string {
  const code = entry.indexStatus;
  if (code === 'A') return 'A';
  if (code === 'D') return 'D';
  if (code === 'R') return 'R';
  if (code === 'C') return 'C';
  return 'M';
}

function getUnstagedBadge(entry: WorkingTreeEntry): string {
  if (entry.status === 'untracked' || entry.worktreeStatus === '?') return '?';
  if (entry.worktreeStatus === 'D') return 'D';
  return 'M';
}

export function ChangesView({
  repo,
  diffMode,
  onToggleDiffMode,
  onRepoUpdated,
  onOpenConnectBridge,
  onInspectSecrets
}: ChangesViewProps) {
  const canMutate = repo.id.startsWith('bridge:') && hasBridgeConnection(repo.id);

  const stagedFiles = useMemo(() => repo.stagedFiles ?? [], [repo.stagedFiles]);
  const unstagedFiles = useMemo(() => repo.unstagedFiles ?? [], [repo.unstagedFiles]);

  const stagedByPath = useMemo(
    () => new Map(stagedFiles.map((f) => [f.path, f])),
    [stagedFiles]
  );
  const unstagedByPath = useMemo(
    () => new Map(unstagedFiles.map((f) => [f.path, f])),
    [unstagedFiles]
  );

  const stagedItems: ChangeItem[] = useMemo(() => {
    return repo.workingTree
      .filter((entry) => entry.staged ?? entry.status === 'staged')
      .map((entry) => {
        const diffFile = stagedByPath.get(entry.path) ?? null;
        return {
          key: `staged:${entry.path}`,
          scope: 'staged',
          path: entry.path,
          entry,
          badge: getStagedBadge(entry),
          additions: entry.stagedAdditions ?? diffFile?.additions ?? entry.additions,
          deletions: entry.stagedDeletions ?? diffFile?.deletions ?? entry.deletions,
          diffFile
        };
      });
  }, [repo.workingTree, stagedByPath]);

  const unstagedItems: ChangeItem[] = useMemo(() => {
    return repo.workingTree
      .filter((entry) => entry.unstaged ?? entry.status !== 'staged')
      .map((entry) => {
        const diffFile = unstagedByPath.get(entry.path) ?? null;
        return {
          key: `unstaged:${entry.path}`,
          scope: 'unstaged',
          path: entry.path,
          entry,
          badge: getUnstagedBadge(entry),
          additions: entry.unstagedAdditions ?? diffFile?.additions ?? entry.additions,
          deletions: entry.unstagedDeletions ?? diffFile?.deletions ?? entry.deletions,
          diffFile
        };
      });
  }, [repo.workingTree, unstagedByPath]);

  const allItems = useMemo(() => [...stagedItems, ...unstagedItems], [stagedItems, unstagedItems]);

  const [selectedKey, setSelectedKey] = useState<string | null>(() => allItems[0]?.key ?? null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<ChangeItem | null>(null);

  useEffect(() => {
    if (allItems.length === 0) {
      setSelectedKey(null);
      return;
    }
    if (!selectedKey || !allItems.some((item) => item.key === selectedKey)) {
      setSelectedKey(allItems[0].key);
    }
  }, [allItems, selectedKey]);

  const selectedItem = useMemo(
    () => allItems.find((item) => item.key === selectedKey) ?? allItems[0] ?? null,
    [allItems, selectedKey]
  );

  const stagedSecretReport = useMemo(
    () => analyzeSecretRisk(stagedFiles),
    [stagedFiles]
  );

  const selectedFileSecrets = useMemo(() => {
    if (!selectedItem?.diffFile) return [];
    const report = analyzeSecretRisk([selectedItem.diffFile]);
    return report.findings;
  }, [selectedItem]);

  const runMutation = useCallback(
    async (
      fn: () => Promise<{ snapshot: RepoSnapshot; message?: string; selectHead?: boolean }>
    ) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const res = await fn();
        onRepoUpdated(res.snapshot, { selectHead: res.selectHead });
        if (res.message) {
          setNotice(res.message);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onRepoUpdated]
  );

  const handleStageFile = useCallback(
    (filePath: string) => {
      if (!canMutate || busy) return;
      void runMutation(async () => {
        const snapshot = await bridgeStageFiles(repo.id, { paths: [filePath] });
        setSelectedKey(`staged:${filePath}`);
        return { snapshot };
      });
    },
    [busy, canMutate, repo.id, runMutation]
  );

  const handleUnstageFile = useCallback(
    (filePath: string) => {
      if (!canMutate || busy) return;
      void runMutation(async () => {
        const snapshot = await bridgeUnstageFiles(repo.id, { paths: [filePath] });
        setSelectedKey(`unstaged:${filePath}`);
        return { snapshot };
      });
    },
    [busy, canMutate, repo.id, runMutation]
  );

  const handleStageAll = useCallback(() => {
    if (!canMutate || busy || unstagedItems.length === 0) return;
    void runMutation(async () => {
      const snapshot = await bridgeStageFiles(repo.id, { all: true });
      return { snapshot };
    });
  }, [busy, canMutate, repo.id, runMutation, unstagedItems.length]);

  const handleUnstageAll = useCallback(() => {
    if (!canMutate || busy || stagedItems.length === 0) return;
    void runMutation(async () => {
      const snapshot = await bridgeUnstageFiles(repo.id, { all: true });
      return { snapshot };
    });
  }, [busy, canMutate, repo.id, runMutation, stagedItems.length]);

  const handleConfirmDiscard = useCallback(() => {
    if (!canMutate || busy || !discardTarget) return;
    const target = discardTarget;
    setDiscardTarget(null);
    void runMutation(async () => {
      const snapshot = await bridgeDiscardFile(repo.id, target.path);
      return { snapshot, message: `Discarded changes in ${target.path}` };
    });
  }, [busy, canMutate, discardTarget, repo.id, runMutation]);

  const handleRefresh = useCallback(() => {
    if (!canMutate || busy) return;
    void runMutation(async () => {
      const snapshot = await refreshLocalBridge(repo.id);
      return { snapshot, message: 'Refreshed working tree from local bridge' };
    });
  }, [busy, canMutate, repo.id, runMutation]);

  const handleToggleAmend = (checked: boolean) => {
    setAmend(checked);
    if (checked && !subject.trim() && repo.commits[0]?.subject) {
      setSubject(repo.commits[0].subject);
    }
  };

  const canSubmitCommit =
    canMutate && !busy && subject.trim().length > 0 && (stagedItems.length > 0 || amend);

  const handleCommitSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitCommit) return;
    const trimmedSubject = subject.trim();
    const trimmedBody = body.trim();
    void runMutation(async () => {
      const res = await bridgeCommitChanges(repo.id, {
        subject: trimmedSubject,
        body: trimmedBody || undefined,
        amend
      });
      setSubject('');
      setBody('');
      setAmend(false);
      return {
        snapshot: res.snapshot,
        selectHead: true,
        message: `${amend ? 'Amended' : 'Committed'} ${res.shortSha ?? res.snapshot.headSha.slice(0, 7)} on ${res.snapshot.headBranch}`
      };
    });
  };

  // Changes-view shortcuts that never conflict with global 'd' (Split/Unified diff).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape' && discardTarget) {
        e.preventDefault();
        setDiscardTarget(null);
        return;
      }

      if (isTyping || !canMutate || busy || !selectedItem) return;

      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (selectedItem.scope === 'staged') {
          handleUnstageFile(selectedItem.path);
        } else {
          handleStageFile(selectedItem.path);
        }
      } else if (e.key.toLowerCase() === 'x' && selectedItem.scope === 'unstaged') {
        e.preventDefault();
        setDiscardTarget(selectedItem);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, canMutate, discardTarget, handleStageFile, handleUnstageFile, selectedItem]);

  return (
    <div className="hg-cockpit hg-changes-cockpit">
      {/* Left Sidebar: Staged / Unstaged Lists + Commit Composer */}
      <div className="hg-pane">
        <div className="hg-pane-header">
          <span className="hg-pane-title">
            <DiffIcon size={13} />
            <span>Working Tree Changes</span>
            <span className="hg-badge-count">{repo.dirtyCount}</span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {canMutate && (
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                disabled={busy}
                onClick={handleRefresh}
              >
                Refresh
              </button>
            )}
          </div>
        </div>

        {!canMutate && (
          <div className="hg-changes-readonly-banner" role="status">
            <div>
              <strong style={{ color: 'var(--hg-amber)' }}>Read-only snapshot</strong> — Staging,
              discarding, and committing require a live local CLI bridge connection.
            </div>
            <button
              type="button"
              className="hg-pill-btn active"
              style={{ height: 24, padding: '0 8px', fontSize: 11, flexShrink: 0 }}
              onClick={onOpenConnectBridge}
            >
              Connect Bridge
            </button>
          </div>
        )}

        <div className="hg-pane-body hg-changes-lists">
          {/* Staged Changes Section */}
          <section className="hg-changes-section" aria-label="Staged Changes">
            <div className="hg-changes-section-head">
              <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--hg-emerald)' }}>
                STAGED CHANGES ({stagedItems.length})
              </span>
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                disabled={!canMutate || busy || stagedItems.length === 0}
                onClick={handleUnstageAll}
              >
                Unstage All
              </button>
            </div>
            {stagedItems.length === 0 ? (
              <div className="hg-changes-empty-row">No staged files.</div>
            ) : (
              stagedItems.map((item) => (
                <div
                  key={item.key}
                  className={`hg-change-row ${selectedItem?.key === item.key ? 'selected' : ''}`}
                >
                  <button
                    type="button"
                    className="hg-change-select-btn"
                    onClick={() => setSelectedKey(item.key)}
                  >
                    <span className="hg-change-status-badge staged mono">{item.badge}</span>
                    <span className="hg-change-path mono" title={item.path}>
                      {item.path}
                    </span>
                    <span className="hg-change-delta mono">
                      <span style={{ color: 'var(--hg-emerald)' }}>+{item.additions}</span>{' '}
                      <span style={{ color: 'var(--hg-rose)' }}>-{item.deletions}</span>
                    </span>
                  </button>
                  <div className="hg-change-row-actions">
                    <button
                      type="button"
                      className="hg-pill-btn"
                      style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                      disabled={!canMutate || busy}
                      onClick={() => handleUnstageFile(item.path)}
                      title={`Unstage ${item.path} (s)`}
                    >
                      Unstage
                    </button>
                  </div>
                </div>
              ))
            )}
          </section>

          {/* Unstaged Changes Section */}
          <section className="hg-changes-section" aria-label="Unstaged Changes">
            <div className="hg-changes-section-head">
              <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--hg-cyan)' }}>
                UNSTAGED CHANGES ({unstagedItems.length})
              </span>
              <button
                type="button"
                className="hg-pill-btn"
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                disabled={!canMutate || busy || unstagedItems.length === 0}
                onClick={handleStageAll}
              >
                Stage All
              </button>
            </div>
            {unstagedItems.length === 0 ? (
              <div className="hg-changes-empty-row">Working tree has no unstaged changes.</div>
            ) : (
              unstagedItems.map((item) => (
                <div
                  key={item.key}
                  className={`hg-change-row ${selectedItem?.key === item.key ? 'selected' : ''}`}
                >
                  <button
                    type="button"
                    className="hg-change-select-btn"
                    onClick={() => setSelectedKey(item.key)}
                  >
                    <span
                      className={`hg-change-status-badge ${item.badge === '?' ? 'untracked' : 'modified'} mono`}
                    >
                      {item.badge}
                    </span>
                    <span className="hg-change-path mono" title={item.path}>
                      {item.path}
                    </span>
                    <span className="hg-change-delta mono">
                      <span style={{ color: 'var(--hg-emerald)' }}>+{item.additions}</span>{' '}
                      <span style={{ color: 'var(--hg-rose)' }}>-{item.deletions}</span>
                    </span>
                  </button>
                  <div className="hg-change-row-actions">
                    <button
                      type="button"
                      className="hg-pill-btn active"
                      style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                      disabled={!canMutate || busy}
                      onClick={() => handleStageFile(item.path)}
                      title={`Stage ${item.path} (s)`}
                    >
                      Stage
                    </button>
                    <button
                      type="button"
                      className="hg-pill-btn danger"
                      style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                      disabled={!canMutate || busy}
                      onClick={() => setDiscardTarget(item)}
                      title={`Discard changes in ${item.path} (x)`}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              ))
            )}
          </section>
        </div>

        {/* Commit Composer */}
        <form className="hg-commit-composer" onSubmit={handleCommitSubmit}>
          <div className="hg-commit-composer-top">
            <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
              COMMIT TO <strong style={{ color: 'var(--hg-cyan)' }}>{repo.headBranch}</strong>
            </span>
            {stagedSecretReport.passed ? (
              <span
                className="hg-kpi-pill ok mono"
                style={{ fontSize: 10.5, padding: '1px 7px' }}
                title="Pre-commit secret scan on staged files passed"
              >
                <ShieldIcon size={11} />
                Staged SEC:PASS
              </span>
            ) : (
              <button
                type="button"
                className="hg-pill-btn danger"
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                onClick={onInspectSecrets}
                title="Pre-commit secret scan detected potential secrets in staged files"
              >
                <ShieldIcon size={11} />
                {stagedSecretReport.findings.length} Staged Secret Alert(s)
              </button>
            )}
          </div>

          <input
            type="text"
            className="hg-commit-input"
            aria-label="Commit subject"
            placeholder="Commit summary (required)"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            disabled={!canMutate || busy}
          />

          <textarea
            className="hg-commit-textarea"
            aria-label="Commit body"
            placeholder="Extended description (optional)"
            rows={2}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            disabled={!canMutate || busy}
          />

          <div className="hg-commit-composer-footer">
            <label className="hg-amend-toggle">
              <input
                type="checkbox"
                checked={amend}
                onChange={(e) => handleToggleAmend(e.target.checked)}
                disabled={!canMutate || busy}
              />
              <span>Amend last commit</span>
            </label>

            <button
              type="submit"
              className="hg-pill-btn hg-connect-cta"
              style={{ height: 28, padding: '0 12px' }}
              disabled={!canSubmitCommit}
            >
              {busy
                ? 'Working…'
                : amend
                  ? 'Amend Commit'
                  : `Commit (${stagedItems.length})`}
            </button>
          </div>

          {error && (
            <div className="hg-changes-feedback error" role="alert">
              {error}
            </div>
          )}
          {notice && (
            <div className="hg-changes-feedback ok" role="status">
              {notice}
            </div>
          )}
        </form>
      </div>

      {/* Right Pane: Selected File Diff Viewer */}
      <div className="hg-pane">
        <div className="hg-pane-header">
          <span className="hg-pane-title" style={{ minWidth: 0, overflow: 'hidden' }}>
            <DiffIcon size={13} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {selectedItem
                ? `${selectedItem.scope === 'staged' ? 'Staged' : 'Unstaged'} Diff · ${selectedItem.path}`
                : 'Working Tree Diff'}
            </span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {selectedItem && canMutate && (
              <>
                {selectedItem.scope === 'staged' ? (
                  <button
                    type="button"
                    className="hg-pill-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    disabled={busy}
                    onClick={() => handleUnstageFile(selectedItem.path)}
                  >
                    Unstage
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="hg-pill-btn active"
                      style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                      disabled={busy}
                      onClick={() => handleStageFile(selectedItem.path)}
                    >
                      Stage
                    </button>
                    <button
                      type="button"
                      className="hg-pill-btn danger"
                      style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                      disabled={busy}
                      onClick={() => setDiscardTarget(selectedItem)}
                    >
                      Discard
                    </button>
                  </>
                )}
              </>
            )}
            <button
              type="button"
              className={`hg-pill-btn ${diffMode === 'split' ? 'active' : ''}`}
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              onClick={onToggleDiffMode}
              title="Toggle Split / Unified diff (d)"
            >
              {diffMode === 'split' ? 'Split' : 'Unified'}
            </button>
          </div>
        </div>

        <div className="hg-pane-body">
          {!selectedItem ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--hg-text-muted)' }}>
              Working tree is clean. Edit files in your repository to stage and commit changes.
            </div>
          ) : selectedItem.diffFile ? (
            <DiffFileCard
              file={selectedItem.diffFile}
              diffMode={diffMode}
              fileSecrets={selectedFileSecrets}
              onInspectSecrets={onInspectSecrets}
              badgeLabel={
                selectedItem.scope === 'staged'
                  ? `staged · ${selectedItem.diffFile.status}`
                  : selectedItem.entry.status === 'untracked'
                    ? 'untracked'
                    : `unstaged · ${selectedItem.diffFile.status}`
              }
            />
          ) : (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--hg-text-muted)' }}>
              No diff content available for <span className="mono">{selectedItem.path}</span>.
            </div>
          )}
        </div>
      </div>

      {/* Destructive Discard Confirmation Modal */}
      {discardTarget && (
        <div
          className="hg-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Discard Changes"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDiscardTarget(null);
          }}
        >
          <div className="hg-palette" style={{ maxWidth: 460, padding: 16, gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-rose)' }}>
                Confirm Discard Changes
              </span>
              <button type="button" className="hg-kbd" onClick={() => setDiscardTarget(null)}>
                ESC
              </button>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--hg-text-secondary)', lineHeight: 1.5 }}>
              {discardTarget.entry.status === 'untracked' ? (
                <>
                  Permanently delete untracked file{' '}
                  <span className="mono" style={{ color: 'var(--hg-text-primary)' }}>
                    {discardTarget.path}
                  </span>{' '}
                  from disk? This action cannot be undone.
                </>
              ) : (
                <>
                  Restore{' '}
                  <span className="mono" style={{ color: 'var(--hg-text-primary)' }}>
                    {discardTarget.path}
                  </span>{' '}
                  and permanently discard all unstaged edits in the working tree? This action cannot
                  be undone.
                </>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="hg-pill-btn"
                onClick={() => setDiscardTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hg-pill-btn danger"
                onClick={handleConfirmDiscard}
              >
                Discard Changes
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
