export type HyperActionName =
  | 'inspect_repo'
  | 'visual_diff'
  | 'branch_graph'
  | 'pr_review'
  | 'secret_check';

export type SecretSeverity = 'CRITICAL' | 'HIGH' | 'WARN';

export interface BranchRef {
  name: string;
  sha: string;
  isHead?: boolean;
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
  verified?: boolean;
  skipReason?: 'unverified' | 'unavailable';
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
  traceId?: string;
  iteration?: number;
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
  checkResults?: Partial<Record<'gate-ts' | 'gate-rust', Omit<PrGateCheck, 'id' | 'label'>>>;
  truncationNotice?: string;
}

export interface ActionParams {
  rev?: string;
  file?: string;
  limit?: number;
  base?: string;
  head?: string;
  stagedOnly?: boolean;
  snippet?: string;
  verify?: boolean;
}

export interface ExecutionSpan {
  name: string;
  status: 'ok' | 'error' | 'skipped' | 'truncated';
  durationMs: number;
  detail?: string;
}

export interface ExecutionTrace {
  traceId: string;
  iteration: number;
  maxIterations: number;
  truncated: boolean;
  spans: ExecutionSpan[];
}

export interface HyperActionResult {
  action: HyperActionName;
  repo: string;
  cliCommand: string;
  mcpTool: string;
  executionMs: number;
  tuiText: string;
  data: unknown;
  trace?: ExecutionTrace;
}

export interface RedactionResult {
  sanitizedText: string;
  redactedCount: number;
  blocked: boolean;
  findings: SecretFinding[];
}

export interface AgentReviewDirectiveRequest {
  directive: string;
  file?: string;
  rev?: string;
  maxIterations?: number;
  base?: string;
  head?: string;
  verify?: boolean;
}

export interface AgentReviewTurn {
  iteration: number;
  comment: PrReviewComment;
  findingsCount: number;
  span: ExecutionSpan;
}

export interface AgentReviewDirectiveResponse {
  comments: PrReviewComment[];
  turns: AgentReviewTurn[];
  redactedCount: number;
  redactedDirective: string;
  trace: ExecutionTrace;
  prReport: PrReviewReport;
  checkResults?: RepoSnapshot['checkResults'];
}
