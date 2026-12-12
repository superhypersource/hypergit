import type {
  ActionParams,
  AgentReviewDirectiveRequest,
  AgentReviewDirectiveResponse,
  AgentReviewTurn,
  BranchActionResult,
  CommitActionResult,
  CommitNode,
  DiffFile,
  DiffHunk,
  DiffLine,
  ExecutionSpan,
  ExecutionTrace,
  GraphEdge,
  GraphRow,
  HyperActionName,
  HyperActionResult,
  PrGateCheck,
  PrReviewComment,
  PrReviewReport,
  RedactionResult,
  RepoSnapshot,
  SecretFinding,
  SecretScanReport,
  SecretSeverity,
  StageActionResult
} from './types.js';

export const DEFAULT_AGENT_MAX_ITERATIONS = 3;
let traceSequence = 0;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function nextTraceId(prefix = 'tr'): string {
  traceSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${traceSequence.toString(36)}`;
}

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

interface NodeProcessLike {
  versions?: { node?: string };
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
}

let nativeAddonCache: NativeHypergitAddon | null | undefined = undefined;

function getNodeProcess(): NodeProcessLike | undefined {
  return (globalThis as { process?: NodeProcessLike }).process;
}

export function resetNativeEngineCache(): void {
  nativeAddonCache = undefined;
}

function loadNativeAddon(): NativeHypergitAddon | null {
  if (nativeAddonCache !== undefined) {
    return nativeAddonCache;
  }

  const nodeProcess = getNodeProcess();
  if (!nodeProcess?.versions?.node || typeof nodeProcess.getBuiltinModule !== 'function') {
    nativeAddonCache = null;
    return null;
  }

  if (nodeProcess.env?.HYPERGIT_BACKEND === 'phase1-ts') {
    nativeAddonCache = null;
    return null;
  }

  try {
    const nodeModule = nodeProcess.getBuiltinModule('node:module') as
      | { createRequire?: (url: string) => (id: string) => unknown }
      | undefined;
    const req = nodeModule?.createRequire?.(import.meta.url);
    if (!req) {
      nativeAddonCache = null;
      return null;
    }

    const candidates: string[] = [];
    if (nodeProcess.env?.HYPERGIT_NATIVE_PATH) {
      candidates.push(nodeProcess.env.HYPERGIT_NATIVE_PATH);
    }
    candidates.push('../../rust/hypergit_core.node', '../../../rust/hypergit_core.node');

    for (const candidate of candidates) {
      try {
        const mod = req(candidate) as Partial<NativeHypergitAddon> | null;
        if (
          mod &&
          typeof mod.parseUnifiedDiff === 'function' &&
          typeof mod.assignLanes === 'function' &&
          typeof mod.analyzeSecretRisk === 'function'
        ) {
          nativeAddonCache = mod as NativeHypergitAddon;
          return nativeAddonCache;
        }
      } catch {
        // Try next candidate path.
      }
    }
  } catch {
    // Fall back silently to phase1-ts.
  }

  nativeAddonCache = null;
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

/**
 * Redacts all CRITICAL and HIGH secret matches detected by `analyzeSecretRisk`
 * before any text or diff snippet leaves the local engine or bridge.
 */
export function redactSensitiveText(input: string): RedactionResult {
  const report = analyzeSecretRisk([], { rawSnippet: input });
  const blockingFindings = report.findings.filter(
    (f) => f.severity === 'CRITICAL' || f.severity === 'HIGH'
  );

  if (blockingFindings.length === 0) {
    return {
      sanitizedText: input,
      redactedCount: 0,
      blocked: false,
      findings: report.findings
    };
  }

  let sanitizedText = input;
  let redactedCount = 0;

  for (const rule of SECRET_RULES) {
    if (rule.severity !== 'CRITICAL' && rule.severity !== 'HIGH') continue;
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
    const matcher = new RegExp(rule.regex.source, flags);
    sanitizedText = sanitizedText.replace(matcher, (fullMatch, captured?: string) => {
      const candidate = typeof captured === 'string' ? captured : fullMatch;
      if (
        candidate.includes('****') ||
        candidate.includes('EXAMPLE') ||
        candidate.includes('PLACEHOLDER')
      ) {
        return fullMatch;
      }
      redactedCount += 1;
      if (rule.ruleId === 'HYP-SEC-005') {
        return `[REDACTED:${rule.ruleId}]`;
      }
      return `[REDACTED:${rule.ruleId}:${redactSecret(candidate)}]`;
    });
  }

  return {
    sanitizedText,
    redactedCount: Math.max(redactedCount, blockingFindings.length),
    blocked: true,
    findings: report.findings
  };
}

export function evaluatePrReview(
  repo: RepoSnapshot,
  commit: CommitNode,
  secretReport: SecretScanReport,
  options?: {
    files?: DiffFile[];
    baseRef?: string;
    headRef?: string;
    secretDurationMs?: number;
    requireVerifiedGates?: boolean;
  }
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
      durationMs: options?.secretDurationMs ?? 0,
      verified: true
    },
    {
      id: 'gate-ts',
      label: 'TypeScript Strict & CLI Parity',
      status: tsCheck ? tsCheck.status : 'skip',
      detail: tsCheck
        ? tsCheck.detail
        : 'Unverified — TypeScript typecheck was not executed in this run',
      durationMs: tsCheck ? tsCheck.durationMs : 0,
      verified: Boolean(tsCheck),
      skipReason: tsCheck
        ? tsCheck.status === 'skip'
          ? (tsCheck.skipReason ?? 'unavailable')
          : undefined
        : 'unverified'
    },
    {
      id: 'gate-rust',
      label: 'Rust Phase 2 Core Ready Check',
      status: rustCheck ? rustCheck.status : 'skip',
      detail: rustCheck
        ? rustCheck.detail
        : 'Unverified — cargo test was not executed in this run',
      durationMs: rustCheck ? rustCheck.durationMs : 0,
      verified: Boolean(rustCheck),
      skipReason: rustCheck
        ? rustCheck.status === 'skip'
          ? (rustCheck.skipReason ?? 'unavailable')
          : undefined
        : 'unverified'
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
      durationMs: 0,
      verified: true
    }
  ];

  const hasFailedGate = gates.some((g) => g.status === 'fail');
  const hasUnverifiedGate = gates.some((g) => g.skipReason === 'unverified');
  const mergeable =
    secretReport.passed &&
    !hasFailedGate &&
    !(options?.requireVerifiedGates === true && hasUnverifiedGate);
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
  const start = nowMs();
  const traceId = nextTraceId('act');
  const spans: ExecutionSpan[] = [];

  const resolveStart = nowMs();
  const requestedSha =
    params.rev && repo.requestedRev && repo.requestedRev.rev === params.rev
      ? repo.requestedRev.sha
      : undefined;
  const targetCommit =
    (requestedSha ? repo.commits.find((c) => c.sha === requestedSha) : undefined) ??
    repo.commits.find((c) => params.rev && (c.sha.startsWith(params.rev) || c.refs.includes(params.rev))) ??
    repo.commits[0];
  spans.push({
    name: 'snapshot.resolve',
    status: 'ok',
    durationMs: Math.max(0, Number((nowMs() - resolveStart).toFixed(2))),
    detail: `${repo.fullName} @ ${targetCommit?.shortSha ?? repo.headSha.slice(0, 7)}`
  });

  let data: unknown;
  let cliCommand = '';
  let mcpTool = '';

  switch (action) {
    case 'inspect_repo': {
      const spanStart = nowMs();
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
      spans.push({
        name: 'repo.inspect',
        status: 'ok',
        durationMs: Math.max(0, Number((nowMs() - spanStart).toFixed(2))),
        detail: `${repo.branches.length} branch(es), ${repo.dirtyCount} dirty file(s)`
      });
      break;
    }
    case 'visual_diff': {
      const spanStart = nowMs();
      const files = params.file
        ? targetCommit.files.filter((f) => f.path.includes(params.file!))
        : targetCommit.files;
      cliCommand = `hypergit diff ${targetCommit.shortSha}${params.file ? ` --file ${params.file}` : ''} --tui`;
      mcpTool = 'hypergit_visual_diff';
      data = { commit: targetCommit, files };
      spans.push({
        name: 'diff.extract',
        status: 'ok',
        durationMs: Math.max(0, Number((nowMs() - spanStart).toFixed(2))),
        detail: `${files.length} file(s) in ${targetCommit.shortSha}`
      });
      break;
    }
    case 'branch_graph': {
      const spanStart = nowMs();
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
      spans.push({
        name: 'graph.layout',
        status: 'ok',
        durationMs: Math.max(0, Number((nowMs() - spanStart).toFixed(2))),
        detail: `${rows.length} commit node(s) across ${repo.branches.length} branch(es)`
      });
      break;
    }
    case 'secret_check': {
      const spanStart = nowMs();
      const filesToScan =
        params.stagedOnly && repo.stagedFiles !== undefined ? repo.stagedFiles : targetCommit.files;
      const report = analyzeSecretRisk(filesToScan, {
        commitSha: params.stagedOnly ? undefined : targetCommit.shortSha,
        rawSnippet: params.snippet
      });
      cliCommand = `hypergit secret-check${params.stagedOnly ? ' --staged' : ''} --json`;
      mcpTool = 'hypergit_secret_check';
      data = report;
      spans.push({
        name: 'secret.scan',
        status: report.passed ? 'ok' : 'error',
        durationMs: Math.max(0, Number((nowMs() - spanStart).toFixed(2))),
        detail: `${report.findings.length} finding(s) across ${report.scannedLines} line(s)`
      });
      break;
    }
    case 'pr_review': {
      const baseRef = params.base ?? repo.pr.baseRef;
      const headRef = params.head ?? repo.pr.headRef;
      const filesToReview = repo.prRangeFiles !== undefined ? repo.prRangeFiles : targetCommit.files;
      const secretStart = nowMs();
      const secretReport = analyzeSecretRisk(filesToReview, {
        commitSha: repo.prRangeFiles !== undefined ? undefined : targetCommit.shortSha
      });
      const secretDurationMs = Math.max(0, Math.round(nowMs() - secretStart));
      spans.push({
        name: 'secret.scan',
        status: secretReport.passed ? 'ok' : 'error',
        durationMs: Math.max(0, Number((nowMs() - secretStart).toFixed(2))),
        detail: `${secretReport.findings.length} finding(s) across ${secretReport.scannedLines} line(s)`
      });

      const gateStart = nowMs();
      const prReport = evaluatePrReview(repo, targetCommit, secretReport, {
        files: filesToReview,
        baseRef,
        headRef,
        secretDurationMs
      });
      const passedCount = prReport.gates.filter((g) => g.status === 'pass').length;
      const failedCount = prReport.gates.filter((g) => g.status === 'fail').length;
      spans.push({
        name: 'pr.gates',
        status: failedCount > 0 ? 'error' : 'ok',
        durationMs: Math.max(0, Number((nowMs() - gateStart).toFixed(2))),
        detail: `${passedCount}/${prReport.gates.length} gates passed, mergeable=${prReport.mergeable}`
      });

      cliCommand = `hypergit pr-review --base ${baseRef} --head ${headRef}${params.verify ? ' --verify' : ''} --json`;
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

  const end = nowMs();
  const trace: ExecutionTrace = {
    traceId,
    iteration: 1,
    maxIterations: 1,
    truncated: Boolean(repo.truncationNotice),
    spans
  };

  return {
    action,
    repo: repo.fullName,
    cliCommand,
    mcpTool,
    executionMs: Math.max(1, Number((end - start).toFixed(2))),
    tuiText: renderTuiOutput(action, repo, data),
    data,
    trace
  };
}

/**
 * Runs a bounded, secret-redacted multi-turn agent review loop over a repository snapshot.
 * Enforces a hard cap of DEFAULT_AGENT_MAX_ITERATIONS (3) turns and aborts immediately
 * when a turn produces no new findings.
 */
export function runBoundedAgentReview(
  repo: RepoSnapshot,
  request: AgentReviewDirectiveRequest
): AgentReviewDirectiveResponse {
  const maxIterations = Math.min(
    DEFAULT_AGENT_MAX_ITERATIONS,
    Math.max(1, Math.floor(request.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS))
  );
  const traceId = nextTraceId('rev');
  const spans: ExecutionSpan[] = [];

  const resolveStart = nowMs();
  const targetCommit =
    repo.commits.find((c) => request.rev && (c.sha.startsWith(request.rev) || c.refs.includes(request.rev))) ??
    repo.commits[0];
  const filesToReview = repo.prRangeFiles !== undefined ? repo.prRangeFiles : (targetCommit?.files ?? []);
  const focusFile =
    filesToReview.find((f) => f.path === request.file) ??
    filesToReview[0] ??
    targetCommit?.files[0];
  const targetFilePath = request.file || focusFile?.path || 'src/core/engine.ts';

  spans.push({
    name: 'snapshot.resolve',
    status: 'ok',
    durationMs: Math.max(0, Number((nowMs() - resolveStart).toFixed(2))),
    detail: `${repo.fullName} @ ${targetCommit?.shortSha ?? repo.headSha.slice(0, 7)} (${targetFilePath})`
  });

  // Pre-egress secret redaction across directive prompt and focus diff snippets
  const redactStart = nowMs();
  const directiveRedaction = redactSensitiveText(request.directive);
  const diffSnippetRaw = focusFile
    ? focusFile.hunks
        .flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content))
        .join('\n')
    : '';
  const diffRedaction = redactSensitiveText(diffSnippetRaw);
  const totalRedacted = directiveRedaction.redactedCount + diffRedaction.redactedCount;

  spans.push({
    name: 'secret.redact',
    status: 'ok',
    durationMs: Math.max(0, Number((nowMs() - redactStart).toFixed(2))),
    detail:
      totalRedacted > 0
        ? `Redacted ${totalRedacted} HIGH/CRITICAL secret match(es) prior to agent dispatch`
        : '0 blocking secrets in prompt or diff snippet'
  });

  const secretStart = nowMs();
  const secretReport = analyzeSecretRisk(filesToReview, {
    commitSha: repo.prRangeFiles !== undefined ? undefined : targetCommit?.shortSha
  });
  const secretDurationMs = Math.max(0, Math.round(nowMs() - secretStart));
  spans.push({
    name: 'secret.scan',
    status: secretReport.passed ? 'ok' : 'error',
    durationMs: Math.max(0, Number((nowMs() - secretStart).toFixed(2))),
    detail: `${secretReport.findings.length} finding(s) across ${secretReport.scannedLines} line(s)`
  });

  const gateStart = nowMs();
  const prReport = evaluatePrReview(repo, targetCommit, secretReport, {
    files: filesToReview,
    baseRef: request.base ?? repo.pr.baseRef,
    headRef: request.head ?? repo.pr.headRef,
    secretDurationMs
  });
  spans.push({
    name: 'pr.gates',
    status: prReport.gates.some((g) => g.status === 'fail') ? 'error' : 'ok',
    durationMs: Math.max(0, Number((nowMs() - gateStart).toFixed(2))),
    detail: `mergeable=${prReport.mergeable}, risk=${prReport.riskLevel} (${prReport.riskScore}/100)`
  });

  const emittedFindingKeys = new Set<string>();
  const turns: AgentReviewTurn[] = [];
  const comments: PrReviewComment[] = [];
  let completedIterations = 0;
  let truncated = false;

  const redactedDirective = directiveRedaction.sanitizedText.trim();
  const focusFindings = secretReport.findings.filter((f) => f.file === targetFilePath);
  const failedGates = prReport.gates.filter((g) => g.status === 'fail');
  const unverifiedGates = prReport.gates.filter((g) => g.skipReason === 'unverified');
  const unavailableGates = prReport.gates.filter((g) => g.skipReason === 'unavailable');

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const turnStart = nowMs();
    const newFindings: string[] = [];
    let severity: PrReviewComment['severity'] = 'note';
    let line = 1;

    if (iteration === 1) {
      // Turn 1: Inspect directive + file diff + secret safety on focused file
      if (focusFindings.length > 0) {
        const first = focusFindings[0];
        line = first.line;
        severity = 'blocker';
        const key = `secret:${first.file}:${first.line}:${first.ruleId}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          newFindings.push(
            `${first.severity} secret (${first.ruleId}) at ${first.file}:${first.line} (${first.redactedPreview}) — ${first.remediation}`
          );
        }
      } else if (totalRedacted > 0) {
        severity = 'blocker';
        const key = `redacted:${targetFilePath}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          newFindings.push(
            `Redacted ${totalRedacted} HIGH/CRITICAL secret pattern(s) before review dispatch; remove hardcoded credentials from prompt/diff.`
          );
        }
      }

      if (focusFile) {
        const firstAddedLine =
          focusFile.hunks.flatMap((h) => h.lines).find((l) => l.type === 'add')?.newLine ?? 1;
        if (line === 1) line = firstAddedLine;
        const delta = focusFile.additions + focusFile.deletions;
        const key = `diff:${focusFile.path}:${delta}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          if (severity === 'note' && delta > 0) severity = 'suggestion';
          newFindings.push(
            `Reviewed ${focusFile.path} (+${focusFile.additions}/-${focusFile.deletions}, ${focusFile.hunks.length} hunk(s)) for directive "${redactedDirective.slice(0, 120)}".`
          );
        }
      } else if (redactedDirective.length > 0) {
        const key = `directive:${targetFilePath}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          newFindings.push(
            `Evaluated directive "${redactedDirective.slice(0, 120)}" against ${targetFilePath} (no diff hunks present in current commit).`
          );
        }
      }
    } else if (iteration === 2) {
      // Turn 2: Cross-check verification gates (gate-ts, gate-rust, gate-secret, gate-oss)
      for (const gate of failedGates) {
        const key = `gate-fail:${gate.id}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          severity = 'blocker';
          newFindings.push(`Gate ${gate.id} FAILED (${gate.durationMs}ms): ${gate.detail}`);
        }
      }
      for (const gate of unverifiedGates) {
        const key = `gate-unverified:${gate.id}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          if (severity === 'note') severity = 'suggestion';
          newFindings.push(`Gate ${gate.id} is unverified: ${gate.detail}`);
        }
      }
      for (const gate of unavailableGates) {
        const key = `gate-unavailable:${gate.id}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          newFindings.push(`Gate ${gate.id} skipped (unavailable): ${gate.detail}`);
        }
      }
    } else if (iteration === 3) {
      // Turn 3: Final synthesis only if merge is blocked or elevated risk warrants a concluding check
      if (!prReport.mergeable) {
        const key = `merge-blocked:${prReport.riskScore}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          severity = 'blocker';
          newFindings.push(
            `Merge remains BLOCKED (risk ${prReport.riskScore}/100). Resolve failing gate(s) before approving merge.`
          );
        }
      } else if (prReport.riskLevel === 'ELEVATED') {
        const key = `risk-elevated:${prReport.riskScore}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          severity = 'suggestion';
          newFindings.push(
            `Blast radius spans ${prReport.blastRadius.length} module(s) with ELEVATED risk (${prReport.riskScore}/100); verify targeted regression tests.`
          );
        }
      }
    }

    const turnDurationMs = Math.max(0, Number((nowMs() - turnStart).toFixed(2)));

    if (newFindings.length === 0) {
      spans.push({
        name: `agent.turn.${iteration}`,
        status: 'skipped',
        durationMs: turnDurationMs,
        detail: 'No new findings — aborted loop early'
      });
      break;
    }

    completedIterations = iteration;
    const comment: PrReviewComment = {
      id: `c-agent-${traceId}-${iteration}`,
      author: 'hypergit-agent',
      role: 'agent',
      file: targetFilePath,
      line,
      severity,
      body: `[Turn ${iteration}/${maxIterations} · ${traceId}] ${newFindings.join(' ')}`,
      timestamp: 'just now',
      traceId,
      iteration
    };

    const span: ExecutionSpan = {
      name: `agent.turn.${iteration}`,
      status: severity === 'blocker' ? 'error' : 'ok',
      durationMs: turnDurationMs,
      detail: `${newFindings.length} finding(s), severity=${severity}`
    };
    spans.push(span);
    comments.push(comment);
    turns.push({
      iteration,
      comment,
      findingsCount: newFindings.length,
      span
    });

    if (iteration === maxIterations && !prReport.mergeable) {
      truncated = false;
    }
  }

  const trace: ExecutionTrace = {
    traceId,
    iteration: completedIterations,
    maxIterations,
    truncated,
    spans
  };

  return {
    comments,
    turns,
    redactedCount: totalRedacted,
    redactedDirective,
    trace,
    prReport,
    checkResults: repo.checkResults
  };
}
