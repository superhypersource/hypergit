import type {
  ActionParams,
  BranchActionResult,
  CommitActionResult,
  CommitNode,
  DiffFile,
  DiffHunk,
  DiffLine,
  GraphEdge,
  GraphRow,
  HyperActionName,
  HyperActionResult,
  PrGateCheck,
  PrReviewReport,
  RepoSnapshot,
  SecretFinding,
  SecretScanReport,
  SecretSeverity,
  StageActionResult
} from './types.js';

export type EngineBackendId = 'phase1-ts' | 'phase2-rust';

interface NativeGraphRow {
  sha: string;
  row: number;
  lane: number;
  maxLanes: number;
  activeLanes: (string | null)[];
  edges: GraphEdge[];
  colorIndex: number;
}

interface NativeHypergitAddon {
  backendId?: () => string;
  parseUnifiedDiff: (rawDiff: string) => DiffFile[];
  assignLanes: (commits: Array<{ sha: string; parents: string[] }>) => NativeGraphRow[];
  analyzeSecretRisk: (
    files: DiffFile[],
    commitSha?: string | null,
    rawSnippet?: string | null
  ) => SecretScanReport;
  shannonEntropy?: (input: string) => number;
}

export interface NativeLoadAttempt {
  readonly path: string;
  readonly existsOnDisk: boolean;
  readonly error: string;
}

export interface NativeLoadDiagnostics {
  readonly requestedBackend: string | null;
  readonly nativePathEnv: string | null;
  readonly attempts: readonly NativeLoadAttempt[];
  readonly reason: string;
}

interface NodeProcessLike {
  versions?: { node?: string };
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
  stderr?: { write?: (chunk: string) => unknown };
}

let nativeAddonCache: NativeHypergitAddon | null | undefined = undefined;
let lastNativeLoadDiagnostics: Readonly<NativeLoadDiagnostics> | null = null;
let hasWarnedNativeLoadFailure = false;

function getNodeProcess(): NodeProcessLike | undefined {
  return (globalThis as { process?: NodeProcessLike }).process;
}

export function resetNativeEngineCache(): void {
  nativeAddonCache = undefined;
  lastNativeLoadDiagnostics = null;
  hasWarnedNativeLoadFailure = false;
}

export function getNativeLoadDiagnostics(): Readonly<NativeLoadDiagnostics> | null {
  return lastNativeLoadDiagnostics;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function freezeDiagnostics(diagnostics: NativeLoadDiagnostics): Readonly<NativeLoadDiagnostics> {
  const frozenAttempts = Object.freeze(diagnostics.attempts.map((a) => Object.freeze({ ...a })));
  return Object.freeze({
    ...diagnostics,
    attempts: frozenAttempts
  });
}

function formatNativeFailureSummary(diagnostics: NativeLoadDiagnostics): string {
  if (diagnostics.attempts.length === 0) {
    return diagnostics.reason;
  }
  const details = diagnostics.attempts
    .map((a) => `  - ${a.path} (exists=${a.existsOnDisk}): ${a.error}`)
    .join('\n');
  return `${diagnostics.reason}\nAttempted paths:\n${details}`;
}

function emitOneTimeNativeWarning(
  nodeProcess: NodeProcessLike | undefined,
  diagnostics: NativeLoadDiagnostics
): void {
  if (hasWarnedNativeLoadFailure) {
    return;
  }
  hasWarnedNativeLoadFailure = true;
  const message = `[hypergit] Warning: Failed to load native phase2-rust addon; falling back to phase1-ts.\n${formatNativeFailureSummary(diagnostics)}\n`;
  if (typeof nodeProcess?.stderr?.write === 'function') {
    nodeProcess.stderr.write(message);
  } else {
    console.warn(message.trimEnd());
  }
}

function loadNativeAddon(): NativeHypergitAddon | null {
  const nodeProcess = getNodeProcess();
  const requestedBackend = nodeProcess?.env?.HYPERGIT_BACKEND ?? null;
  const nativePathEnv = nodeProcess?.env?.HYPERGIT_NATIVE_PATH || null;

  if (nativeAddonCache !== undefined) {
    if (nativeAddonCache === null && requestedBackend === 'phase2-rust') {
      const summary = lastNativeLoadDiagnostics
        ? formatNativeFailureSummary(lastNativeLoadDiagnostics)
        : 'Native addon is unavailable.';
      throw new Error(`HYPERGIT_BACKEND=phase2-rust failed to load native addon: ${summary}`);
    }
    return nativeAddonCache;
  }

  if (requestedBackend === 'phase1-ts') {
    nativeAddonCache = null;
    lastNativeLoadDiagnostics = null;
    return null;
  }

  const requireNative = requestedBackend === 'phase2-rust';

  if (!nodeProcess?.versions?.node || typeof nodeProcess.getBuiltinModule !== 'function') {
    const diagnostics = freezeDiagnostics({
      requestedBackend,
      nativePathEnv,
      attempts: [],
      reason: 'Native phase2-rust addon requires Node.js with process.getBuiltinModule support.'
    });
    lastNativeLoadDiagnostics = diagnostics;
    nativeAddonCache = null;
    if (requireNative) {
      throw new Error(
        `HYPERGIT_BACKEND=phase2-rust failed to load native addon: ${formatNativeFailureSummary(diagnostics)}`
      );
    }
    return null;
  }

  const attempts: NativeLoadAttempt[] = [];
  let failureReason = 'Failed to load hypergit_core.node native addon.';

  try {
    const nodeModule = nodeProcess.getBuiltinModule('node:module') as
      | { createRequire?: (url: string) => (id: string) => unknown }
      | undefined;
    const nodeFs = nodeProcess.getBuiltinModule('node:fs') as
      | { existsSync?: (path: string) => boolean }
      | undefined;
    const nodePath = nodeProcess.getBuiltinModule('node:path') as
      | { dirname?: (p: string) => string; isAbsolute?: (p: string) => boolean; resolve?: (...p: string[]) => string }
      | undefined;
    const nodeUrl = nodeProcess.getBuiltinModule('node:url') as
      | { fileURLToPath?: (url: string) => string }
      | undefined;

    const req = nodeModule?.createRequire?.(import.meta.url);
    if (!req) {
      failureReason = 'node:module createRequire is unavailable in this runtime.';
    } else {
      const moduleDir =
        nodePath?.dirname && nodeUrl?.fileURLToPath
          ? nodePath.dirname(nodeUrl.fileURLToPath(import.meta.url))
          : null;

      const rawCandidates = nativePathEnv
        ? [nativePathEnv]
        : ['../../rust/hypergit_core.node', '../../../rust/hypergit_core.node'];

      for (const candidate of rawCandidates) {
        const resolvedPath =
          nativePathEnv && nodePath?.resolve
            ? nodePath.isAbsolute?.(candidate)
              ? candidate
              : nodePath.resolve(candidate)
            : moduleDir && nodePath?.resolve
              ? nodePath.resolve(moduleDir, candidate)
              : candidate;
        const existsOnDisk =
          typeof nodeFs?.existsSync === 'function' ? nodeFs.existsSync(resolvedPath) : false;

        try {
          const mod = req(nativePathEnv ? resolvedPath : candidate) as
            | Partial<NativeHypergitAddon>
            | null;
          if (
            mod &&
            typeof mod.parseUnifiedDiff === 'function' &&
            typeof mod.assignLanes === 'function' &&
            typeof mod.analyzeSecretRisk === 'function'
          ) {
            nativeAddonCache = mod as NativeHypergitAddon;
            lastNativeLoadDiagnostics = null;
            return nativeAddonCache;
          }
          attempts.push({
            path: resolvedPath,
            existsOnDisk,
            error:
              'Loaded module is missing required native exports (parseUnifiedDiff, assignLanes, analyzeSecretRisk).'
          });
        } catch (error) {
          attempts.push({
            path: resolvedPath,
            existsOnDisk,
            error: formatErrorMessage(error)
          });
        }
      }
    }
  } catch (error) {
    failureReason = `Unexpected error while initializing native addon loader: ${formatErrorMessage(error)}`;
  }

  const diagnostics = freezeDiagnostics({
    requestedBackend,
    nativePathEnv,
    attempts,
    reason: failureReason
  });
  lastNativeLoadDiagnostics = diagnostics;
  nativeAddonCache = null;

  if (requireNative) {
    throw new Error(
      `HYPERGIT_BACKEND=phase2-rust failed to load native addon: ${formatNativeFailureSummary(diagnostics)}`
    );
  }

  const shouldWarn = Boolean(nativePathEnv) || attempts.some((a) => a.existsOnDisk);
  if (shouldWarn) {
    emitOneTimeNativeWarning(nodeProcess, diagnostics);
  }

  return null;
}

export function getEngineBackendId(): EngineBackendId {
  return loadNativeAddon() ? 'phase2-rust' : 'phase1-ts';
}

export const GRAPH_COLORS = [
  '#22d3ee', // cyan (main)
  '#a78bfa', // violet (feature)
  '#34d399', // emerald (fix/verify)
  '#fbbf24', // amber (rust/core)
  '#fb7185', // rose (alert/hotfix)
  '#60a5fa'  // blue (release)
];

/**
 * Pure TypeScript implementation of deterministic topological DAG lane allocation.
 */
export function computeGraphLanesTs(commits: CommitNode[]): GraphRow[] {
  const commitShas = new Set<string>(commits.map((c) => c.sha));

  const activeTips: (string | null)[] = [];
  const rows: GraphRow[] = [];

  for (let row = 0; row < commits.length; row++) {
    const commit = commits[row];
    let lane = activeTips.indexOf(commit.sha);

    if (lane === -1) {
      const freeSlot = activeTips.indexOf(null);
      if (freeSlot !== -1) {
        activeTips[freeSlot] = commit.sha;
        lane = freeSlot;
      } else {
        activeTips.push(commit.sha);
        lane = activeTips.length - 1;
      }
    }

    // Reserve lane for first parent; open/reuse lanes for merge parents
    const firstParent = commit.parents[0] ?? null;
    activeTips[lane] = firstParent;

    for (let p = 1; p < commit.parents.length; p++) {
      const parentSha = commit.parents[p];
      if (!activeTips.includes(parentSha)) {
        const freeSlot = activeTips.indexOf(null);
        if (freeSlot !== -1) {
          activeTips[freeSlot] = parentSha;
        } else {
          activeTips.push(parentSha);
        }
      }
    }

    while (activeTips.length > 0 && activeTips[activeTips.length - 1] === null) {
      activeTips.pop();
    }

    const edges: GraphEdge[] = commit.parents
      .map((parentSha, parentIdx) => {
        if (!commitShas.has(parentSha)) return null;
        const toLane = activeTips.indexOf(parentSha);
        const resolvedToLane = toLane !== -1 ? toLane : lane;
        return {
          fromSha: commit.sha,
          toSha: parentSha,
          fromLane: lane,
          toLane: resolvedToLane,
          colorIndex: (parentIdx === 0 ? lane : resolvedToLane) % GRAPH_COLORS.length,
          isMerge: parentIdx > 0
        } satisfies GraphEdge;
      })
      .filter((e): e is GraphEdge => e !== null);

    rows.push({
      commit,
      row,
      lane,
      maxLanes: Math.max(activeTips.length, lane + 1),
      activeLanes: [...activeTips],
      edges,
      colorIndex: lane % GRAPH_COLORS.length
    });
  }

  return rows;
}

/**
 * Computes deterministic topological DAG lanes and parent/merge edges.
 * Uses the native `phase2-rust` napi-rs addon when available, falling back to `phase1-ts`.
 */
export function computeGraphLanes(commits: CommitNode[]): GraphRow[] {
  const native = loadNativeAddon();
  if (native) {
    const rows = native.assignLanes(commits.map((c) => ({ sha: c.sha, parents: c.parents })));
    return rows.map((r) => ({
      commit: commits[r.row],
      row: r.row,
      lane: r.lane,
      maxLanes: r.maxLanes,
      activeLanes: r.activeLanes,
      edges: r.edges,
      colorIndex: r.colorIndex
    }));
  }
  return computeGraphLanesTs(commits);
}

export function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.svg')) return 'svg';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  return 'text';
}

/**
 * Pure TypeScript unified diff parser used as the zero-toolchain fallback.
 */
export function parseUnifiedDiffTs(rawDiff: string): DiffFile[] {
  const lines = rawDiff.split(/\r?\n/);
  const files: DiffFile[] = [];
  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (currentFile) files.push(currentFile);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const path = match ? match[2] : line.replace('diff --git ', '').trim();
      const oldPath = match && match[1] !== match[2] ? match[1] : undefined;
      currentFile = {
        path,
        oldPath,
        status: oldPath ? 'renamed' : 'modified',
        language: detectLanguage(path),
        additions: 0,
        deletions: 0,
        hunks: []
      };
      currentHunk = null;
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith('new file mode')) {
      currentFile.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      currentFile.status = 'deleted';
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ')) {
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      currentHunk = {
        header: line,
        oldStart: oldLine,
        oldCount: Number(hunkMatch[2] ?? '1'),
        newStart: newLine,
        newCount: Number(hunkMatch[4] ?? '1'),
        lines: []
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      const diffLine: DiffLine = {
        type: 'add',
        oldLine: null,
        newLine: newLine++,
        content: line.slice(1)
      };
      currentHunk.lines.push(diffLine);
      currentFile.additions++;
    } else if (line.startsWith('-')) {
      const diffLine: DiffLine = {
        type: 'del',
        oldLine: oldLine++,
        newLine: null,
        content: line.slice(1)
      };
      currentHunk.lines.push(diffLine);
      currentFile.deletions++;
    } else if (line.startsWith(' ') || line === '') {
      const diffLine: DiffLine = {
        type: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        content: line.startsWith(' ') ? line.slice(1) : line
      };
      currentHunk.lines.push(diffLine);
    }
  }

  if (currentFile) files.push(currentFile);
  return files;
}

/**
 * Clean-room unified diff parser used by CLI (`git diff`) and browser preview.
 * Uses the native `phase2-rust` napi-rs addon when available, falling back to `phase1-ts`.
 */
export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const native = loadNativeAddon();
  if (native) {
    return native.parseUnifiedDiff(rawDiff).map((f) => ({
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      language: f.language,
      additions: f.additions,
      deletions: f.deletions,
      hunks: f.hunks
    }));
  }
  return parseUnifiedDiffTs(rawDiff);
}

export function shannonEntropy(input: string): number {
  if (!input) return 0;
  const freq = new Map<string, number>();
  for (const ch of input) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  const len = input.length;
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return Number(entropy.toFixed(2));
}

function redactSecret(raw: string): string {
  if (raw.length <= 8) return '****';
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

interface SecretRule {
  ruleId: string;
  title: string;
  severity: SecretSeverity;
  regex: RegExp;
  remediation: string;
}

const SECRET_RULES: SecretRule[] = [
  {
    ruleId: 'HYP-SEC-001',
    title: 'GitHub Personal Access Token',
    severity: 'CRITICAL',
    regex: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
    remediation: 'Revoke token in GitHub Settings and load via process.env.GITHUB_TOKEN.'
  },
  {
    ruleId: 'HYP-SEC-002',
    title: 'AWS Access Key Identifier',
    severity: 'CRITICAL',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    remediation: 'Rotate IAM credentials immediately and use short-lived OIDC/STS roles.'
  },
  {
    ruleId: 'HYP-SEC-003',
    title: 'Live API Secret Key',
    severity: 'CRITICAL',
    regex: /\bsk_live_[A-Za-z0-9]{16,}\b/g,
    remediation: 'Remove hardcoded live key from diff and store in local encrypted vault.'
  },
  {
    ruleId: 'HYP-SEC-004',
    title: 'Google / Gemini API Key Pattern',
    severity: 'HIGH',
    regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    remediation: 'Move API key to runtime environment variable and restrict key scope.'
  },
  {
    ruleId: 'HYP-SEC-005',
    title: 'PEM Private Key Material',
    severity: 'CRITICAL',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    remediation: 'Never commit private key material; use ssh-agent or external KMS.'
  },
  {
    ruleId: 'HYP-SEC-006',
    title: 'High-Entropy Credential Assignment',
    severity: 'WARN',
    regex: /(?:API_KEY|SECRET|TOKEN|AUTH_TOKEN|PASSWORD)\s*[:=]\s*["']([A-Za-z0-9+/_=-]{20,})["']/gi,
    remediation: 'Replace literal credential with env placeholder (e.g. ${HYPERGIT_TOKEN}).'
  }
];

function scanLineForSecrets(
  lineText: string,
  file: string,
  lineNo: number,
  commitSha?: string
): SecretFinding[] {
  const hits: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(lineText)) !== null) {
      const candidate = match[1] ?? match[0];
      const entropy = shannonEntropy(candidate);
      if (rule.ruleId === 'HYP-SEC-006' && entropy < 3.4) continue;
      if (candidate.includes('****') || candidate.includes('EXAMPLE') || candidate.includes('PLACEHOLDER')) {
        continue;
      }
      hits.push({
        id: `${rule.ruleId}-${file}-${lineNo}-${hits.length}`,
        ruleId: rule.ruleId,
        title: rule.title,
        severity: rule.severity,
        file,
        line: lineNo,
        entropy,
        redactedPreview: redactSecret(candidate),
        remediation: rule.remediation,
        commitSha
      });
    }
  }
  return hits;
}

export function analyzeSecretRiskTs(
  files: DiffFile[],
  options?: { commitSha?: string; rawSnippet?: string }
): SecretScanReport {
  const findings: SecretFinding[] = [];
  let scannedLines = 0;

  if (options?.rawSnippet) {
    const lines = options.rawSnippet.split(/\r?\n/);
    lines.forEach((content, idx) => {
      scannedLines++;
      findings.push(...scanLineForSecrets(content, '<interactive-snippet>', idx + 1));
    });
  } else {
    for (const file of files) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type === 'del') continue;
          scannedLines++;
          const lineNo = line.newLine ?? line.oldLine ?? 1;
          findings.push(...scanLineForSecrets(line.content, file.path, lineNo, options?.commitSha));
        }
      }
    }
  }

  const criticalCount = findings.filter((f) => f.severity === 'CRITICAL').length;
  const highCount = findings.filter((f) => f.severity === 'HIGH').length;
  const warnCount = findings.filter((f) => f.severity === 'WARN').length;

  return {
    scannedFiles: options?.rawSnippet ? 1 : files.length,
    scannedLines,
    passed: criticalCount === 0 && highCount === 0,
    criticalCount,
    highCount,
    warnCount,
    findings
  };
}

export function analyzeSecretRisk(
  files: DiffFile[],
  options?: { commitSha?: string; rawSnippet?: string }
): SecretScanReport {
  const native = loadNativeAddon();
  if (native) {
    const report = native.analyzeSecretRisk(
      files,
      options?.commitSha ?? null,
      options?.rawSnippet ?? null
    );
    return {
      scannedFiles: report.scannedFiles,
      scannedLines: report.scannedLines,
      passed: report.passed,
      criticalCount: report.criticalCount,
      highCount: report.highCount,
      warnCount: report.warnCount,
      findings: report.findings.map((f) => ({
        id: f.id,
        ruleId: f.ruleId,
        title: f.title,
        severity: f.severity,
        file: f.file,
        line: f.line,
        entropy: f.entropy,
        redactedPreview: f.redactedPreview,
        remediation: f.remediation,
        commitSha: f.commitSha
      }))
    };
  }
  return analyzeSecretRiskTs(files, options);
}

export function evaluatePrReview(
  repo: RepoSnapshot,
  commit: CommitNode,
  secretReport: SecretScanReport,
  options?: { files?: DiffFile[]; baseRef?: string; headRef?: string; secretDurationMs?: number }
): PrReviewReport {
  const files = options?.files ?? commit.files;
  const baseRef = options?.baseRef ?? repo.pr.baseRef;
  const headRef = options?.headRef ?? repo.pr.headRef;
  const additions = files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = files.reduce((sum, f) => sum + f.deletions, 0);

  const scopeMap = new Map<string, { files: number; delta: number }>();
  for (const f of files) {
    const top = f.path.includes('/') ? f.path.split('/')[0] : 'root';
    const prev = scopeMap.get(top) ?? { files: 0, delta: 0 };
    scopeMap.set(top, { files: prev.files + 1, delta: prev.delta + f.additions + f.deletions });
  }
  const blastRadius = Array.from(scopeMap.entries()).map(([scope, v]) => ({
    scope,
    files: v.files,
    delta: v.delta
  }));

  const normalizedLicense = repo.license.trim();
  const hasDetectedLicense =
    normalizedLicense.length > 0 &&
    normalizedLicense.toUpperCase() !== 'UNKNOWN' &&
    normalizedLicense.toUpperCase() !== 'UNLICENSED';

  const tsCheck = repo.checkResults?.['gate-ts'];
  const rustCheck = repo.checkResults?.['gate-rust'];

  const gates: PrGateCheck[] = [
    {
      id: 'gate-secret',
      label: 'Secret & Shannon Entropy Gate',
      status: secretReport.passed ? 'pass' : 'fail',
      detail: secretReport.passed
        ? `0 high/critical secrets across ${secretReport.scannedLines} lines`
        : `${secretReport.criticalCount} critical, ${secretReport.highCount} high-severity secret leak(s) detected`,
      durationMs: options?.secretDurationMs ?? 0
    },
    {
      id: 'gate-ts',
      label: 'TypeScript Strict & CLI Parity',
      status: tsCheck ? tsCheck.status : 'skip',
      detail: tsCheck
        ? tsCheck.detail
        : 'Unverified — TypeScript typecheck was not executed in this run',
      durationMs: tsCheck ? tsCheck.durationMs : 0
    },
    {
      id: 'gate-rust',
      label: 'Rust Phase 2 Core Ready Check',
      status: rustCheck ? rustCheck.status : 'skip',
      detail: rustCheck
        ? rustCheck.detail
        : 'Unverified — cargo test was not executed in this run',
      durationMs: rustCheck ? rustCheck.durationMs : 0
    },
    {
      id: 'gate-oss',
      label: 'Repository License Check',
      status: hasDetectedLicense ? 'pass' : 'warn',
      detail: hasDetectedLicense
        ? repo.licenseFile
          ? `Detected ${normalizedLicense} from ${repo.licenseFile}`
          : `Detected ${normalizedLicense} from repository metadata`
        : 'No LICENSE file or SPDX license metadata detected in repository',
      durationMs: 0
    }
  ];

  const hasFailedGate = gates.some((g) => g.status === 'fail');
  const mergeable = secretReport.passed && !hasFailedGate;
  const baseRisk = Math.min(85, Math.round((additions + deletions) * 0.28 + files.length * 4));
  const riskScore = mergeable ? baseRisk : Math.max(92, baseRisk + 35);
  const riskLevel: PrReviewReport['riskLevel'] = !mergeable
    ? 'BLOCKED'
    : riskScore >= 70
      ? 'ELEVATED'
      : riskScore >= 35
        ? 'MODERATE'
        : 'LOW';

  return {
    number: repo.pr.number,
    title: repo.pr.title,
    baseRef,
    headRef,
    mergeable,
    riskScore,
    riskLevel,
    filesChanged: files.length,
    additions,
    deletions,
    gates,
    blastRadius,
    comments: repo.pr.comments
  };
}

/**
 * Renders deterministic ASCII/Unicode TUI output shared across CLI (--tui), MCP, and Web TUI Mirror.
 */
export function renderTuiOutput(
  action: HyperActionName,
  repo: RepoSnapshot,
  payload: unknown
): string {
  const divider = '─'.repeat(72);

  if (action === 'inspect_repo') {
    const branches = repo.branches
      .map((b) => `  ${b.isHead ? '*' : ' '} ${b.name.padEnd(24)} ${b.sha.slice(0, 7)}  ${b.ahead ? `+${b.ahead}` : ''} ${b.behind ? `-${b.behind}` : ''}`.trimEnd())
      .join('\n');
    const wt =
      repo.workingTree.length === 0
        ? '  (clean working tree)'
        : repo.workingTree
            .map((w) => `  [${w.status.toUpperCase().padEnd(9)}] ${w.path.padEnd(34)} +${w.additions} -${w.deletions}`)
            .join('\n');
    return [
      `┌─ HYPERGIT INSPECT :: ${repo.fullName} (${repo.license}) ─┐`,
      `HEAD: ${repo.headBranch} @ ${repo.headSha.slice(0, 7)} | Dirty: ${repo.dirtyCount}`,
      divider,
      'BRANCHES:',
      branches,
      divider,
      'WORKING TREE:',
      wt
    ].join('\n');
  }

  if (action === 'branch_graph') {
    const rows = computeGraphLanes(repo.commits);
    const lines = rows.map((r) => {
      const cells: string[] = [];
      const cols = Math.max(r.maxLanes, 3);
      for (let c = 0; c < cols; c++) {
        if (c === r.lane) cells.push(r.commit.sha === repo.headSha ? '◉' : '●');
        else if (r.activeLanes[c]) cells.push('│');
        else cells.push(' ');
      }
      const refs = r.commit.refs.length > 0 ? ` [${r.commit.refs.join(', ')}]` : '';
      return `${cells.join(' ')}  ${r.commit.shortSha}  ${r.commit.subject}${refs}  (${r.commit.relativeTime})`;
    });
    return [`┌─ HYPERGIT DAG GRAPH :: ${repo.fullName} ─┐`, divider, ...lines].join('\n');
  }

  if (action === 'visual_diff') {
    const files = (payload as { commit: CommitNode; files: DiffFile[] }).files;
    const commit = (payload as { commit: CommitNode }).commit;
    const out: string[] = [
      `┌─ HYPERGIT DIFF :: ${commit.shortSha} ${commit.subject} ─┐`,
      `Author: ${commit.author} | +${commit.totalAdditions} -${commit.totalDeletions}`,
      divider
    ];
    for (const file of files.slice(0, 4)) {
      out.push(`diff --git a/${file.path} b/${file.path} (+${file.additions} -${file.deletions})`);
      for (const hunk of file.hunks.slice(0, 2)) {
        out.push(`  ${hunk.header}`);
        for (const l of hunk.lines.slice(0, 12)) {
          const prefix = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
          out.push(`  ${prefix} ${l.content}`);
        }
      }
    }
    return out.join('\n');
  }

  if (action === 'secret_check') {
    const report = payload as SecretScanReport;
    const lines = [
      `┌─ HYPERGIT SECRET GATE :: ${report.passed ? 'PASS' : 'BLOCKED'} ─┐`,
      `Scanned: ${report.scannedFiles} file(s), ${report.scannedLines} line(s) | Critical: ${report.criticalCount} | High: ${report.highCount} | Warn: ${report.warnCount}`,
      divider
    ];
    if (report.findings.length === 0) {
      lines.push('  ✓ Zero leaked tokens or high-entropy secrets detected.');
    } else {
      for (const f of report.findings) {
        lines.push(`  [${f.severity}] ${f.ruleId} ${f.file}:${f.line} -> ${f.redactedPreview} (H=${f.entropy})`);
        lines.push(`     Fix: ${f.remediation}`);
      }
    }
    return lines.join('\n');
  }

  if (action === 'stage' || action === 'unstage') {
    const res = payload as StageActionResult;
    const label = action === 'stage' ? 'STAGE' : 'UNSTAGE';
    const lines = [
      `┌─ HYPERGIT ${label} :: ${res.ok ? 'OK' : 'REJECTED'} (${repo.fullName}) ─┐`,
      res.message,
      divider
    ];
    if (res.error) {
      lines.push(`  ✗ ${res.error}`);
    } else if (res.stagedFiles.length === 0) {
      lines.push('  (no staged files)');
    } else {
      lines.push('STAGED FILES:');
      for (const f of res.stagedFiles) {
        lines.push(`  [STAGED   ] ${f.path.padEnd(34)} +${f.additions} -${f.deletions}`);
      }
    }
    return lines.join('\n');
  }

  if (action === 'commit') {
    const res = payload as CommitActionResult;
    const statusLabel = res.committed ? `CREATED ${res.shortSha ?? ''}`.trim() : 'BLOCKED';
    const lines = [
      `┌─ HYPERGIT COMMIT :: ${statusLabel} (${repo.fullName}) ─┐`,
      `Branch: ${res.branch} | Message: ${res.commitMessage || '(none)'}`,
      `Secret Gate: ${res.secretReport.passed ? 'PASS' : 'BLOCKED'} (Scanned ${res.secretReport.scannedFiles} file(s), ${res.secretReport.scannedLines} line(s) | Critical: ${res.secretReport.criticalCount} | High: ${res.secretReport.highCount})`,
      divider
    ];
    if (res.committed) {
      lines.push(`  ✓ Committed ${res.shortSha ?? res.sha ?? ''} on ${res.branch}`);
    } else {
      lines.push(`  ✗ ${res.error ?? res.message}`);
      for (const f of res.secretReport.findings) {
        lines.push(`  [${f.severity}] ${f.ruleId} ${f.file}:${f.line} -> ${f.redactedPreview} (H=${f.entropy})`);
        lines.push(`     Fix: ${f.remediation}`);
      }
    }
    return lines.join('\n');
  }

  if (action === 'branch') {
    const res = payload as BranchActionResult;
    const lines = [
      `┌─ HYPERGIT BRANCH (${res.operation.toUpperCase()}) :: ${res.ok ? 'OK' : 'REJECTED'} (${repo.fullName}) ─┐`,
      `HEAD: ${res.headBranch} @ ${res.headSha.slice(0, 7)}`,
      res.message,
      divider
    ];
    if (res.error) {
      lines.push(`  ✗ ${res.error}`);
    } else {
      lines.push('BRANCHES:');
      for (const b of res.branches) {
        lines.push(`  ${b.isHead ? '*' : ' '} ${b.name.padEnd(24)} ${b.sha.slice(0, 7)}`);
      }
    }
    return lines.join('\n');
  }

  // pr_review
  const pr = payload as PrReviewReport;
  const gateLines = pr.gates.map(
    (g) => `  [${g.status.toUpperCase().padEnd(4)}] ${g.label} (${g.durationMs}ms)\n         ${g.detail}`
  );
  return [
    `┌─ HYPERGIT PR #${pr.number} :: ${pr.title} ─┐`,
    `${pr.headRef} -> ${pr.baseRef} | Risk: ${pr.riskLevel} (${pr.riskScore}/100) | Mergeable: ${pr.mergeable ? 'YES' : 'NO'}`,
    `Delta: ${pr.filesChanged} file(s), +${pr.additions} -${pr.deletions}`,
    divider,
    'AUTOMATED GATES:',
    ...gateLines
  ].join('\n');
}

export function executeHyperAction(
  repo: RepoSnapshot,
  action: HyperActionName,
  params: ActionParams = {}
): HyperActionResult {
  const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const requestedSha =
    params.rev && repo.requestedRev && repo.requestedRev.rev === params.rev
      ? repo.requestedRev.sha
      : undefined;
  const targetCommit =
    (requestedSha ? repo.commits.find((c) => c.sha === requestedSha) : undefined) ??
    repo.commits.find((c) => params.rev && (c.sha.startsWith(params.rev) || c.refs.includes(params.rev))) ??
    repo.commits[0];

  let data: unknown;
  let cliCommand = '';
  let mcpTool = '';

  switch (action) {
    case 'inspect_repo': {
      cliCommand = `hypergit inspect --repo ${repo.fullName} --json`;
      mcpTool = 'hypergit_inspect_repo';
      data = {
        repository: repo.fullName,
        license: repo.license,
        headBranch: repo.headBranch,
        headSha: repo.headSha,
        dirtyCount: repo.dirtyCount,
        branches: repo.branches,
        workingTree: repo.workingTree
      };
      break;
    }
    case 'visual_diff': {
      const files = params.file
        ? targetCommit.files.filter((f) => f.path.includes(params.file!))
        : targetCommit.files;
      cliCommand = `hypergit diff ${targetCommit.shortSha}${params.file ? ` --file ${params.file}` : ''} --tui`;
      mcpTool = 'hypergit_visual_diff';
      data = { commit: targetCommit, files };
      break;
    }
    case 'branch_graph': {
      const limit = params.limit ?? repo.commits.length;
      const rows = computeGraphLanes(repo.commits.slice(0, limit));
      cliCommand = `hypergit graph --limit ${limit} --tui`;
      mcpTool = 'hypergit_branch_graph';
      data = {
        branches: repo.branches,
        nodes: rows.map((r) => ({
          sha: r.commit.shortSha,
          lane: r.lane,
          parents: r.commit.parents.map((p) => p.slice(0, 7)),
          refs: r.commit.refs,
          subject: r.commit.subject,
          author: r.commit.authorHandle,
          relativeTime: r.commit.relativeTime
        }))
      };
      break;
    }
    case 'secret_check': {
      const filesToScan =
        params.stagedOnly && repo.stagedFiles !== undefined ? repo.stagedFiles : targetCommit.files;
      const report = analyzeSecretRisk(filesToScan, {
        commitSha: params.stagedOnly ? undefined : targetCommit.shortSha,
        rawSnippet: params.snippet
      });
      cliCommand = `hypergit secret-check${params.stagedOnly ? ' --staged' : ''} --json`;
      mcpTool = 'hypergit_secret_check';
      data = report;
      break;
    }
    case 'pr_review': {
      const baseRef = params.base ?? repo.pr.baseRef;
      const headRef = params.head ?? repo.pr.headRef;
      const filesToReview = repo.prRangeFiles !== undefined ? repo.prRangeFiles : targetCommit.files;
      const secretStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const secretReport = analyzeSecretRisk(filesToReview, {
        commitSha: repo.prRangeFiles !== undefined ? undefined : targetCommit.shortSha
      });
      const secretDurationMs = Math.max(
        0,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - secretStart)
      );
      const prReport = evaluatePrReview(repo, targetCommit, secretReport, {
        files: filesToReview,
        baseRef,
        headRef,
        secretDurationMs
      });
      cliCommand = `hypergit pr-review --base ${baseRef} --head ${headRef} --json`;
      mcpTool = 'hypergit_pr_review';
      data = prReport;
      break;
    }
    case 'stage':
    case 'unstage': {
      const paths = params.paths ?? [];
      const targetDesc = params.all ? '--all' : paths.join(' ');
      cliCommand = `hypergit ${action}${targetDesc ? ` ${targetDesc}` : ''} --json`;
      mcpTool = action === 'stage' ? 'hypergit_stage' : 'hypergit_unstage';
      if (params.writeResult) {
        data = params.writeResult;
      } else {
        const stagedFiles = repo.workingTree.filter((w) => w.status === 'staged');
        data = {
          ok: false,
          operation: action,
          paths,
          all: params.all,
          stagedFiles,
          workingTree: repo.workingTree,
          message: `Local Git write execution is required to ${action} changes.`,
          error: `Write action "${action}" requires a local Git repository runtime.`
        } satisfies StageActionResult;
      }
      break;
    }
    case 'commit': {
      const commitMessage = (params.message ?? '').trim();
      cliCommand = `hypergit commit -m ${JSON.stringify(commitMessage)} --json`;
      mcpTool = 'hypergit_commit';
      if (params.writeResult) {
        data = params.writeResult;
      } else {
        const stagedDiff = repo.stagedFiles ?? [];
        const secretReport = analyzeSecretRisk(stagedDiff);
        const error = !commitMessage
          ? 'Commit message is required.'
          : !secretReport.passed
            ? `Commit blocked by secret gate: ${secretReport.criticalCount} critical, ${secretReport.highCount} high-severity finding(s).`
            : 'Write action "commit" requires a local Git repository runtime.';
        data = {
          ok: false,
          committed: false,
          branch: repo.headBranch,
          commitMessage,
          secretReport,
          message: error,
          error
        } satisfies CommitActionResult;
      }
      break;
    }
    case 'branch': {
      const operation = params.branchOperation ?? (params.branchName ? 'create' : 'list');
      cliCommand =
        operation === 'list'
          ? 'hypergit branch --json'
          : `hypergit branch --${operation} ${params.branchName ?? ''} --json`.replace(/\s+/g, ' ');
      mcpTool = 'hypergit_branch';
      if (params.writeResult) {
        data = params.writeResult;
      } else {
        const isList = operation === 'list';
        data = {
          ok: isList,
          operation,
          branch: params.branchName,
          headBranch: repo.headBranch,
          headSha: repo.headSha,
          branches: repo.branches,
          message: isList
            ? `Found ${repo.branches.length} local branch(es).`
            : `Write action "branch:${operation}" requires a local Git repository runtime.`,
          error: isList
            ? undefined
            : `Write action "branch:${operation}" requires a local Git repository runtime.`
        } satisfies BranchActionResult;
      }
      break;
    }
  }

  const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    action,
    repo: repo.fullName,
    cliCommand,
    mcpTool,
    executionMs: Math.max(1, Number((end - start).toFixed(2))),
    tuiText: renderTuiOutput(action, repo, data),
    data
  };
}
