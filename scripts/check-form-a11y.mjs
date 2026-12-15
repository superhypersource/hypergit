#!/usr/bin/env node
/**
 * Automated WCAG 2.2 Level A Form Accessibility Audit (hypergit).
 * Fails on unlabeled <input>, <select>, <textarea> controls or unwired role="alert" elements.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const IGNORED_FILES = new Set([
  path.join(SRC_DIR, 'components', 'form-a11y', 'index.tsx')
]);

function walk(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, results);
    } else if (/\.(tsx|ts|html)$/.test(entry.name) && !/\.test\.(tsx|ts)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function lineNumberAt(content, index) {
  return content.slice(0, index).split('\n').length;
}

function collectLabelForIds(content) {
  const ids = new Set();
  const re = /<label\b[^>]*\b(?:htmlFor|for)\s*=\s*(?:"([^"]+)"|'([^']+)'|\{`([^`]+)`\})/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    ids.add(m[1] ?? m[2] ?? m[3]);
  }
  return ids;
}

function isInsideLabel(content, index) {
  const before = content.slice(0, index);
  const lastOpen = before.lastIndexOf('<label');
  if (lastOpen === -1) return false;
  const lastClose = before.lastIndexOf('</label>');
  return lastOpen > lastClose;
}

const files = walk(SRC_DIR);
const failures = [];
let totalControls = 0;

for (const file of files) {
  if (IGNORED_FILES.has(file)) continue;
  const relPath = path.relative(ROOT, file);
  const content = fs.readFileSync(file, 'utf8');
  const labelForIds = collectLabelForIds(content);

  const controlRe = /<(input|select|textarea)\b((?:[^>"'{}]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*)\/?>/g;
  let match;
  while ((match = controlRe.exec(content)) !== null) {
    const tag = match[1];
    const attrs = match[2];
    const line = lineNumberAt(content, match.index);

    if (tag === 'input') {
      const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/);
      const inputType = (typeMatch?.[1] ?? typeMatch?.[2] ?? 'text').toLowerCase();
      if (['hidden', 'submit', 'button', 'reset'].includes(inputType)) continue;
    }

    totalControls += 1;
    const hasAriaLabel = /\baria-label(?:ledby)?\s*=/.test(attrs);
    const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|\{`([^`]+)`\})/);
    const controlId = idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3];
    const hasExplicitLabel = Boolean(controlId && labelForIds.has(controlId));
    const hasWrappingLabel = isInsideLabel(content, match.index);

    if (!hasAriaLabel && !hasExplicitLabel && !hasWrappingLabel) {
      failures.push(`${relPath}:${line} — Unlabeled <${tag}> control`);
    }
  }

  if (/<(input|select|textarea|FormInput|FormSelect|FormTextarea)\b/.test(content)) {
    const alertRe = /<([a-zA-Z0-9]+)\b((?:[^>"'{}]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*\brole\s*=\s*["']alert["'](?:[^>"'{}]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*)\/?>/g;
    let alertMatch;
    while ((alertMatch = alertRe.exec(content)) !== null) {
      const attrs = alertMatch[2];
      if (/\bdata-non-form-alert\s*=\s*["']true["']/.test(attrs)) continue;
      const line = lineNumberAt(content, alertMatch.index);
      const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/);
      const alertId = idMatch?.[1] ?? idMatch?.[2];
      if (!alertId) {
        failures.push(`${relPath}:${line} — role="alert" missing id for aria-describedby wiring`);
      } else if (!new RegExp(`aria-describedby[^\\n]*${alertId}`).test(content)) {
        failures.push(`${relPath}:${line} — role="alert" id="${alertId}" is not linked via aria-describedby`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error(`[check-form-a11y] Found ${failures.length} form accessibility violation(s):`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log(`[check-form-a11y] OK — audited ${totalControls} raw form controls across ${files.length} files with 0 violations.`);
