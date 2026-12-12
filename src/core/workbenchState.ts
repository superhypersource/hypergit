import type { HyperActionName, PrReviewComment, RepoSnapshot } from './types.js';

export type PrimaryView = 'workbench' | 'pr' | 'secrets' | 'mcp';
export type DiffMode = 'split' | 'unified';
export type McpOutputTab = 'tui' | 'mcp' | 'agents';
export type AgentTarget = 'opencode' | 'REA' | 'Gemini CLI';

export const DEFAULT_SECRET_PROBE_INPUT =
  'const HYPERGIT_ENV = process.env.HYPERGIT_TOKEN;\n// Paste a config line or key snippet here to test Shannon entropy + rule matching.';

export const VALID_PRIMARY_VIEWS: readonly PrimaryView[] = ['workbench', 'pr', 'secrets', 'mcp'];
export const VALID_DIFF_MODES: readonly DiffMode[] = ['split', 'unified'];
export const VALID_MCP_ACTIONS: readonly HyperActionName[] = [
  'inspect_repo',
  'visual_diff',
  'branch_graph',
  'pr_review',
  'secret_check'
];

export interface WorkbenchUrlState {
  repoId: string;
  view: PrimaryView;
  tuiMode: boolean;
  selectedSha: string;
  selectedFile: string | null;
  diffMode: DiffMode;
  mcpAction: HyperActionName;
}

export interface PrReviewRepoState {
  comments: PrReviewComment[];
  draftBody: string;
  draftFile: string;
  decision: 'pending' | 'approved';
}

export interface RepoViewState {
  diffFilterQuery: string;
  pr: PrReviewRepoState;
  secretProbeInput: string;
  mcpOutputTab: McpOutputTab;
  mcpAgentTarget: AgentTarget;
  tuiAction: HyperActionName;
  tuiPromptInput: string;
  secretRemediated: boolean;
}

export function createDefaultRepoViewState(repo: RepoSnapshot): RepoViewState {
  return {
    diffFilterQuery: '',
    pr: {
      comments: repo.pr.comments.map((c) => ({ ...c })),
      draftBody: '',
      draftFile: repo.commits[0]?.files[0]?.path ?? 'src/core/engine.ts',
      decision: 'pending'
    },
    secretProbeInput: DEFAULT_SECRET_PROBE_INPUT,
    mcpOutputTab: 'mcp',
    mcpAgentTarget: 'opencode',
    tuiAction: 'branch_graph',
    tuiPromptInput: '',
    secretRemediated: false
  };
}

export function isDemoRepository(repo: Pick<RepoSnapshot, 'id'>): boolean {
  return (
    !repo.id.startsWith('gh:') &&
    !repo.id.startsWith('local:') &&
    !repo.id.startsWith('bridge:')
  );
}

export function buildMcpToolCallPayload(
  repo: Pick<RepoSnapshot, 'id'>,
  selectedAction: HyperActionName,
  selectedSha: string,
  mcpTool: string
): {
  jsonrpc: '2.0';
  id: number;
  method: 'tools/call';
  params: {
    name: string;
    arguments: Record<string, unknown>;
  };
} {
  const args: Record<string, unknown> = {};
  if (selectedAction === 'visual_diff' || selectedAction === 'secret_check') {
    const rev = selectedSha.slice(0, 7);
    if (rev) {
      args.rev = rev;
    }
  }
  if (isDemoRepository(repo)) {
    args.demo = true;
  }
  return {
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: mcpTool,
      arguments: args
    }
  };
}

function resolveCommitSha(repo: RepoSnapshot | undefined, rawSha: string | null): string {
  if (!repo || repo.commits.length === 0) return '';
  if (!rawSha) return repo.commits[0].sha;
  const trimmed = rawSha.trim();
  if (!trimmed) return repo.commits[0].sha;
  const exact = repo.commits.find((c) => c.sha === trimmed);
  if (exact) return exact.sha;
  const prefix = repo.commits.find((c) => c.sha.startsWith(trimmed) || c.shortSha === trimmed);
  if (prefix) return prefix.sha;
  return repo.commits[0].sha;
}

export function parseWorkbenchSearch(
  search: string,
  repos: readonly RepoSnapshot[]
): WorkbenchUrlState {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const fallbackRepo = repos[0];
  const rawRepoId = params.get('repo');
  const resolvedRepo =
    (rawRepoId ? repos.find((r) => r.id === rawRepoId) : undefined) ?? fallbackRepo;

  const rawView = params.get('view');
  const view: PrimaryView =
    rawView && (VALID_PRIMARY_VIEWS as readonly string[]).includes(rawView)
      ? (rawView as PrimaryView)
      : 'workbench';

  const rawTui = params.get('tui');
  const tuiMode = rawTui === '1' || rawTui === 'true';

  const selectedSha = resolveCommitSha(resolvedRepo, params.get('sha'));

  const rawFile = params.get('file');
  const selectedFile = rawFile && rawFile.trim().length > 0 ? rawFile : null;

  const rawDiff = params.get('diff');
  const diffMode: DiffMode =
    rawDiff && (VALID_DIFF_MODES as readonly string[]).includes(rawDiff)
      ? (rawDiff as DiffMode)
      : 'split';

  const rawMcp = params.get('mcp');
  const mcpAction: HyperActionName =
    rawMcp && (VALID_MCP_ACTIONS as readonly string[]).includes(rawMcp)
      ? (rawMcp as HyperActionName)
      : 'inspect_repo';

  return {
    repoId: resolvedRepo?.id ?? '',
    view,
    tuiMode,
    selectedSha,
    selectedFile,
    diffMode,
    mcpAction
  };
}

export function serializeWorkbenchSearch(
  state: WorkbenchUrlState,
  repos: readonly RepoSnapshot[]
): string {
  const params = new URLSearchParams();
  const defaultRepo = repos[0];
  const activeRepo = repos.find((r) => r.id === state.repoId) ?? defaultRepo;
  const defaultSha = activeRepo?.commits[0]?.sha ?? '';

  if (state.repoId && defaultRepo && state.repoId !== defaultRepo.id) {
    params.set('repo', state.repoId);
  }
  if (state.view !== 'workbench') {
    params.set('view', state.view);
  }
  if (state.tuiMode) {
    params.set('tui', '1');
  }
  if (state.selectedSha && state.selectedSha !== defaultSha) {
    params.set('sha', state.selectedSha);
  }
  if (state.selectedFile) {
    params.set('file', state.selectedFile);
  }
  if (state.diffMode !== 'split') {
    params.set('diff', state.diffMode);
  }
  if (state.mcpAction !== 'inspect_repo') {
    params.set('mcp', state.mcpAction);
  }

  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}
