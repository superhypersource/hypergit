#!/usr/bin/env node
/**
 * Zero-dependency 12px typography floor guard for superhypersource UI apps.
 *
 * Fails when UI source files under `src/` contain:
 *   - Arbitrary Tailwind pixel font-size classes below 12px (e.g. `text-[11px]`, `sm:text-[10px]`)
 *   - CSS `font-size: <N>px` declarations below 12px (e.g. `font-size: 10px`, `font-size: 11.5px`)
 *   - Inline JS/TS/JSX `fontSize: <N>` or `fontSize: '<N>px'` below 12px (e.g. `fontSize: 11.5`)
 *
 * Usage:
 *   node scripts/check-typography-floor.mjs [--root <dir>] [--min-px <12>] [--ignore <path1,path2>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MIN_PX = 12;

export const UI_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.css', '.html']);

export const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-cli',
  '.git',
  'rust',
  'coverage',
  'build',
]);

/**
 * Non-UI code-generation templates explicitly excluded from the UI typography floor rule.
 */
export const DEFAULT_IGNORED_PATHS = [
  'src/services/generativeUiEngine.ts',
  'src/services/webcontainer.ts',
];

const PATTERNS = [
  {
    kind: 'tailwind-arbitrary',
    re: /(?<![\w-])text-\[(\d+(?:\.\d+)?)px\]/g,
  },
  {
    kind: 'css-font-size',
    re: /\bfont-size\s*:\s*(\d+(?:\.\d+)?)px/gi,
  },
  {
    kind: 'inline-font-size-number',
    re: /\bfontSize\s*:\s*(\d+(?:\.\d+)?)(?![\d.%a-zA-Z])/g,
  },
  {
    kind: 'inline-font-size-string',
    re: /\bfontSize\s*:\s*['"](\d+(?:\.\d+)?)px['"]/g,
  },
];

function normalizeRelPath(p) {
  return p.split(path.sep).join('/').replace(/^\.\//, '');
}

function isTestFile(relPath) {
  return /(?:^|\/)(?:__tests__\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$)/.test(relPath);
}

/**
 * Scan a single file's text content for sub-floor font-size violations.
 */
export function scanContent(content, filePath, minPx = DEFAULT_MIN_PX) {
  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const { kind, re } of PATTERNS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(line)) !== null) {
        const px = Number.parseFloat(match[1]);
        if (Number.isFinite(px) && px < minPx) {
          violations.push({
            file: filePath,
            line: i + 1,
            column: match.index + 1,
            match: match[0],
            px,
            kind,
          });
        }
      }
    }
  }

  return violations;
}

function collectUiFiles(dir, rootDir, ignoredSet, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = normalizeRelPath(path.relative(rootDir, fullPath));
    if (ignoredSet.has(relPath)) continue;
    if (entry.isDirectory()) {
      collectUiFiles(fullPath, rootDir, ignoredSet, out);
    } else if (entry.isFile() && UI_EXTENSIONS.has(path.extname(entry.name)) && !isTestFile(relPath)) {
      out.push({ fullPath, relPath });
    }
  }
  return out;
}

/**
 * Audit a repository root for sub-12px typography violations under `src/`.
 */
export function auditRepository({
  rootDir = process.cwd(),
  minPx = DEFAULT_MIN_PX,
  ignorePaths = DEFAULT_IGNORED_PATHS,
} = {}) {
  const absRoot = path.resolve(rootDir);
  const srcDir = path.join(absRoot, 'src');
  const ignoredSet = new Set(
    [...DEFAULT_IGNORED_PATHS, ...ignorePaths]
      .filter(Boolean)
      .map((p) => normalizeRelPath(p.trim())),
  );

  const files = collectUiFiles(srcDir, absRoot, ignoredSet).sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );

  const violations = [];
  for (const { fullPath, relPath } of files) {
    const content = fs.readFileSync(fullPath, 'utf8');
    violations.push(...scanContent(content, relPath, minPx));
  }

  return {
    rootDir: absRoot,
    minPx,
    filesScanned: files.length,
    violations,
  };
}

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    minPx: DEFAULT_MIN_PX,
    ignorePaths: [...DEFAULT_IGNORED_PATHS],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = argv[++i];
    } else if (arg === '--min-px' && argv[i + 1]) {
      const parsed = Number.parseFloat(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --min-px value: ${argv[i]}`);
      }
      opts.minPx = parsed;
    } else if (arg === '--ignore' && argv[i + 1]) {
      const extras = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      opts.ignorePaths.push(...extras);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-typography-floor.mjs [--root <dir>] [--min-px <12>] [--ignore <path1,path2>]',
      );
      process.exit(0);
    }
  }

  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  const result = auditRepository(opts);

  if (result.violations.length > 0) {
    console.error(
      `Typography floor violation: found ${result.violations.length} font-size declaration(s) below ${result.minPx}px across ${result.filesScanned} UI file(s):`,
    );
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}:${v.column}  ${v.match} (${v.px}px < ${result.minPx}px) [${v.kind}]`);
    }
    console.error(
      `Use >= ${result.minPx}px semantic tokens (text-xs, text-mono-sm, var(--shs-typography-font-size-xs), or var(--hg-font-size-xs)).`,
    );
    process.exit(1);
  }

  console.log(
    `Typography floor check passed: 0 violations below ${result.minPx}px across ${result.filesScanned} UI file(s).`,
  );
}
