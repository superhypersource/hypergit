import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_ENTRY_BYTES = 400 * 1024; // 400 KiB hard ceiling for initial index-*.js chunk

function resolveMaxEntryBytes() {
  const raw = process.env.HYPERGIT_MAX_ENTRY_BYTES;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.error(`[verify-bundle-budget] Invalid HYPERGIT_MAX_ENTRY_BYTES value: ${raw}`);
      process.exit(1);
    }
    return Math.floor(parsed);
  }
  return DEFAULT_MAX_ENTRY_BYTES;
}

const maxEntryBytes = resolveMaxEntryBytes();
const distDir = path.resolve(process.cwd(), 'dist');
const assetsDir = path.join(distDir, 'assets');
const reportDir = path.resolve(process.cwd(), 'test-results', 'budgets');
const reportPath = path.join(reportDir, 'bundle-budget.json');

if (!fs.existsSync(assetsDir)) {
  console.error(`[verify-bundle-budget] Missing build output directory: ${assetsDir}`);
  process.exit(1);
}

const entryChunks = fs
  .readdirSync(assetsDir)
  .filter((file) => /^index-.*\.js$/.test(file))
  .sort();

if (entryChunks.length === 0) {
  console.error('[verify-bundle-budget] No initial index-*.js entry chunk found in dist/assets');
  process.exit(1);
}

const violations = [];
const chunks = [];

for (const file of entryChunks) {
  const fullPath = path.join(assetsDir, file);
  const bytes = fs.statSync(fullPath).size;
  const sizeKb = Number((bytes / 1024).toFixed(2));
  const limitKb = Number((maxEntryBytes / 1024).toFixed(2));
  chunks.push({ file, bytes, sizeKb, maxEntryBytes, limitKb });
  console.log(
    `[verify-bundle-budget] Checked ${file} (${bytes} B / ${sizeKb} KiB; limit ${maxEntryBytes} B / ${limitKb} KiB)`
  );

  if (bytes > maxEntryBytes) {
    violations.push(
      `${file} exceeds entry bundle ceiling: ${bytes} bytes (${sizeKb} KiB) > ${maxEntryBytes} bytes (${limitKb} KiB)`
    );
  }
}

fs.mkdirSync(reportDir, { recursive: true });
fs.writeFileSync(
  reportPath,
  JSON.stringify(
    {
      repo: 'hypergit',
      passed: violations.length === 0,
      maxEntryBytes,
      chunks,
      violations,
      timestamp: new Date().toISOString(),
    },
    null,
    2
  ) + '\n',
  'utf8'
);

if (violations.length > 0) {
  console.error('[verify-bundle-budget] Bundle budget regression detected:');
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  process.exit(1);
}

console.log('[verify-bundle-budget] OK — hypergit entry chunk is within hard byte ceiling.');
