export type HyperActionName =
  | 'inspect_repo'
  | 'visual_diff'
  | 'branch_graph'
  | 'pr_review'
  | 'secret_check'
  | 'stage'
  | 'unstage'
  | 'commit'
  | 'branch'
  | 'fetch'
  | 'pull'
  | 'push';

export type HyperWriteActionName =
  | 'stage'
  | 'unstage'
  | 'commit'
  | 'branch'
  | 'fetch'
  | 'pull'
  | 'push';

export type RemoteSyncOperation = 'fetch' | 'pull' | 'push';

export type BranchOperation = 'list' | 'create' | 'checkout' | 'delete';

export type SecretSeverity = 'CRITICAL' | 'HIGH' | 'WARN';

export interface BranchRef {
  name: string;
  sha: string;
  isHead?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  laneColorIndex?: number;
}

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  language: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface CommitNode {
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  authorHandle: string;
  timestamp: string;
  relativeTime: string;
  subject: string;
  body?: string;
  refs: string[];
  signed: boolean;
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  detailsLoaded?: boolean;
}

export interface GraphEdge {
  fromSha: string;
  toSha: string;
  fromLane: number;
  toLane: number;
  colorIndex: number;
  isMerge: boolean;
}

export interface GraphRow {
  commit: CommitNode;
  row: number;
  lane: number;
  maxLanes: number;
  activeLanes: (string | null)[];
  edges: GraphEdge[];
  colorIndex: number;
}

export interface SecretFinding {
  id: string;
  ruleId: string;
  title: string;
  severity: SecretSeverity;
  file: string;
  line: number;
  entropy: number;
  redactedPreview: string;
  remediation: string;
  commitSha?: string;
}

export interface SecretScanReport {
  scannedFiles: number;
  scannedLines: number;
  passed: boolean;
  criticalCount: number;
  highCount: number;
  warnCount: number;
  findings: SecretFinding[];
}

export interface PrGateCheck {
  id: string;
  label: string;
  status: 'pass' | 'fail' | 'warn' | 'skip';
  detail: string;
  durationMs: number;
}

export interface PrReviewComment {
  id: string;
  author: string;
  role: 'agent' | 'human';
  file: string;
  line: number;
  severity: 'blocker' | 'suggestion' | 'note';
  body: string;
  timestamp: string;
}

export interface PullRequestContext {
  number: number;
  title: string;
  baseRef: string;
  headRef: string;
  author: string;
  summary: string;
  comments: PrReviewComment[];
}

export interface PrReviewReport {
  number: number;
  title: string;
  baseRef: string;
  headRef: string;
  mergeable: boolean;
  riskScore: number;
  riskLevel: 'LOW' | 'MODERATE' | 'ELEVATED' | 'BLOCKED';
  filesChanged: number;
  additions: number;
  deletions: number;
  gates: PrGateCheck[];
  blastRadius: { scope: string; files: number; delta: number }[];
  comments: PrReviewComment[];
}

export interface WorkingTreeEntry {
  path: string;
  status: 'staged' | 'modified' | 'untracked';
  additions: number;
  deletions: number;
}

export interface RepoSnapshot {
  id: string;
  org: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  headBranch: string;
  headSha: string;
  license: string;
  licenseFile?: string | null;
  dirtyCount: number;
  workingTree: WorkingTreeEntry[];
  branches: BranchRef[];
  commits: CommitNode[];
  pr: PullRequestContext;
  hydrated?: boolean;
  stagedFiles?: DiffFile[];
  prRangeFiles?: DiffFile[];
  requestedRev?: { rev: string; sha: string };
  checkResults?: Partial<Record<'gate-ts' | 'gate-rust', Omit<PrGateCheck, 'id' | 'label'>>>;
}

export interface StageActionResult {
  ok: boolean;
  operation: 'stage' | 'unstage';
  paths: string[];
  all?: boolean;
  stagedFiles: WorkingTreeEntry[];
  workingTree: WorkingTreeEntry[];
  message: string;
  error?: string;
}

export interface CommitActionResult {
  ok: boolean;
  committed: boolean;
  sha?: string;
  shortSha?: string;
  branch: string;
  commitMessage: string;
  secretReport: SecretScanReport;
  message: string;
  error?: string;
}

export interface BranchActionResult {
  ok: boolean;
  operation: BranchOperation;
  branch?: string;
  headBranch: string;
  headSha: string;
  branches: BranchRef[];
  message: string;
  error?: string;
}

export interface RemoteSyncActionResult {
  ok: boolean;
  operation: RemoteSyncOperation;
  remote: string;
  branch?: string;
  upstream?: string;
  setUpstream?: boolean;
  ahead?: number;
  behind?: number;
  headBranch: string;
  headSha: string;
  branches: BranchRef[];
  summary: string;
  message: string;
  error?: string;
}

export type WriteActionResult =
  | StageActionResult
  | CommitActionResult
  | BranchActionResult
  | RemoteSyncActionResult;

export interface ActionParams {
  rev?: string;
  file?: string;
  limit?: number;
  base?: string;
  head?: string;
  stagedOnly?: boolean;
  snippet?: string;
  paths?: string[];
  all?: boolean;
  message?: string;
  branchName?: string;
  branchOperation?: BranchOperation;
  checkout?: boolean;
  startPoint?: string;
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
  prune?: boolean;
  tags?: boolean;
  ffOnly?: boolean;
  force?: boolean;
  writeResult?: WriteActionResult;
}

export interface HyperActionResult {
  action: HyperActionName;
  repo: string;
  cliCommand: string;
  mcpTool: string;
  executionMs: number;
  tuiText: string;
  data: unknown;
}
