import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_CLI_P95_MS = 1500;
const DEFAULT_MAX_MCP_P95_MS = 250;
const CLI_WARMUP = 2;
const CLI_MEASURED = 8;
const MCP_WARMUP = 3;
const MCP_MEASURED = 15;

function resolvePositiveNumber(envKey, fallback) {
  const raw = process.env[envKey];
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.error(`[verify-latency-budget] Invalid ${envKey}: ${raw}`);
      process.exit(1);
    }
    return parsed;
  }
  return fallback;
}

function percentile(sortedValues, p) {
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return Number(sortedValues[index].toFixed(2));
}

async function measureCli(cliPath) {
  for (let i = 0; i < CLI_WARMUP; i += 1) {
    await execFileAsync(process.execPath, [cliPath, 'inspect', '--demo', '--json']);
  }

  const samples = [];
  for (let i = 0; i < CLI_MEASURED; i += 1) {
    const start = performance.now();
    const { stdout } = await execFileAsync(process.execPath, [cliPath, 'inspect', '--demo', '--json']);
    JSON.parse(stdout);
    samples.push(performance.now() - start);
  }

  const sorted = [...samples].sort((a, b) => a - b);
  return {
    target: 'cli:inspect --demo --json',
    warmupIterations: CLI_WARMUP,
    measuredIterations: CLI_MEASURED,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function measureMcp(mcpPath) {
  const child = spawn(process.execPath, [mcpPath, '--demo'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  try {
    const initRes = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'hypergit-latency-bench', version: '1.0.0' },
    });
    if (initRes.error) {
      throw new Error(`MCP initialize failed: ${initRes.error.message}`);
    }

    for (let i = 0; i < MCP_WARMUP; i += 1) {
      const res = await rpc('tools/call', {
        name: 'hypergit_inspect_repo',
        arguments: { demo: true },
      });
      if (res.error) throw new Error(`MCP warmup error: ${res.error.message}`);
    }

    const samples = [];
    for (let i = 0; i < MCP_MEASURED; i += 1) {
      const start = performance.now();
      const res = await rpc('tools/call', {
        name: 'hypergit_inspect_repo',
        arguments: { demo: true },
      });
      if (res.error) throw new Error(`MCP call error: ${res.error.message}`);
      samples.push(performance.now() - start);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    return {
      target: 'mcp:hypergit_inspect_repo',
      warmupIterations: MCP_WARMUP,
      measuredIterations: MCP_MEASURED,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    };
  } finally {
    rl.close();
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

async function main() {
  const maxCliP95Ms = resolvePositiveNumber('HYPERGIT_MAX_CLI_P95_MS', DEFAULT_MAX_CLI_P95_MS);
  const maxMcpP95Ms = resolvePositiveNumber('HYPERGIT_MAX_MCP_P95_MS', DEFAULT_MAX_MCP_P95_MS);

  const cliPath = path.resolve(process.cwd(), 'dist-cli', 'cli', 'hypergit.js');
  const mcpPath = path.resolve(process.cwd(), 'dist-cli', 'mcp', 'server.js');
  if (!fs.existsSync(cliPath) || !fs.existsSync(mcpPath)) {
    console.error('[verify-latency-budget] Missing built CLI/MCP artifacts in dist-cli/. Run npm run build:cli first.');
    process.exit(1);
  }

  const cliStats = await measureCli(cliPath);
  const mcpStats = await measureMcp(mcpPath);
  const results = [cliStats, mcpStats];
  const violations = [];

  console.log(
    `[verify-latency-budget] ${cliStats.target} — p50=${cliStats.p50Ms}ms p95=${cliStats.p95Ms}ms max=${cliStats.maxMs}ms (limit p95<=${maxCliP95Ms}ms)`
  );
  console.log(
    `[verify-latency-budget] ${mcpStats.target} — p50=${mcpStats.p50Ms}ms p95=${mcpStats.p95Ms}ms max=${mcpStats.maxMs}ms (limit p95<=${maxMcpP95Ms}ms)`
  );

  if (cliStats.p95Ms > maxCliP95Ms) {
    violations.push(`${cliStats.target} p95 ${cliStats.p95Ms}ms exceeded budget ${maxCliP95Ms}ms`);
  }
  if (mcpStats.p95Ms > maxMcpP95Ms) {
    violations.push(`${mcpStats.target} p95 ${mcpStats.p95Ms}ms exceeded budget ${maxMcpP95Ms}ms`);
  }

  const reportDir = path.resolve(process.cwd(), 'test-results', 'budgets');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, 'latency-budget.json'),
    JSON.stringify(
      {
        repo: 'hypergit',
        passed: violations.length === 0,
        budgets: { maxCliP95Ms, maxMcpP95Ms },
        results,
        violations,
        timestamp: new Date().toISOString(),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  if (violations.length > 0) {
    console.error('[verify-latency-budget] Latency budget regression detected:');
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log('[verify-latency-budget] OK — hypergit CLI and MCP commands are within p95 latency budgets.');
}

main().catch((err) => {
  console.error('[verify-latency-budget] Failed:', err);
  process.exit(1);
});
