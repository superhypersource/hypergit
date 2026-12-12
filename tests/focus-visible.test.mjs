import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function collectFiles(dir, extensions) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions));
    } else if (extensions.includes(extname(fullPath))) {
      results.push(fullPath);
    }
  }
  return results;
}

function hasPythonPlaywright() {
  const res = spawnSync('python3', ['-c', 'import playwright.sync_api'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  return res.status === 0;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
};

async function startDistServer(distDir) {
  const server = createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = join(distDir, relPath);
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      const fallback = join(distDir, 'index.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(fallback));
      return;
    }
    const ext = extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(readFileSync(filePath));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function startViteServer() {
  const child = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', '0', '--strictPort', 'false'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = await new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error('Timed out waiting for Vite dev server')), 15000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const match = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[0]);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Vite exited early with code ${code}`));
    });
  });

  return {
    url,
    close: () =>
      new Promise((resolveClose) => {
        child.once('exit', () => resolveClose());
        child.kill('SIGTERM');
      }),
  };
}

test('hypergit defines canonical --shs-color-accent-focus token and :focus-visible ring contract without bare outline: none', () => {
  const tokensCss = readFileSync(join(REPO_ROOT, 'design', 'tokens.css'), 'utf8');
  assert.match(
    tokensCss,
    /--shs-color-accent-focus\s*:\s*#22d3ee\s*;/i,
    'design/tokens.css must define --shs-color-accent-focus mapped to hypergit cyan focus accent',
  );

  const indexCss = readFileSync(join(REPO_ROOT, 'src', 'index.css'), 'utf8');
  assert.match(indexCss, /:focus-visible/, 'src/index.css must define :focus-visible rules');
  assert.match(indexCss, /\.shs-focus-ring:focus-visible/, 'src/index.css must expose .shs-focus-ring:focus-visible utility');
  assert.match(
    indexCss,
    /outline\s*:\s*2px\s+solid\s+var\(--shs-color-accent-focus\)\s*;/,
    'src/index.css must declare 2px solid var(--shs-color-accent-focus) outline',
  );
  assert.match(indexCss, /outline-offset\s*:\s*2px\s*;/, 'src/index.css must declare 2px outline-offset');

  const uiFiles = [
    ...collectFiles(join(REPO_ROOT, 'src'), ['.css', '.tsx', '.ts']),
    ...collectFiles(join(REPO_ROOT, 'design'), ['.css']),
  ];

  const violations = [];
  for (const filePath of uiFiles) {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const hasBareOutlineNone =
        /\boutline\s*:\s*(?:none|0|['"]none['"])\b/i.test(line) ||
        /\bfocus:outline-none\b/.test(line);
      if (hasBareOutlineNone && !/:focus-visible|focus-visible:/.test(line)) {
        violations.push(`${filePath}:${idx + 1}: ${line.trim()}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found bare outline: none / focus:outline-none without :focus-visible:\n${violations.join('\n')}`,
  );
});

test('hypergit Playwright keyboard Tab navigation renders 2px solid :focus-visible ring across interactive controls', async (t) => {
  if (!hasPythonPlaywright()) {
    t.skip('Playwright browser runtime not installed in this environment');
    return;
  }

  const distDir = join(REPO_ROOT, 'dist');
  const server = existsSync(join(distDir, 'index.html'))
    ? await startDistServer(distDir)
    : await startViteServer();

  const pyScript = `
import json, sys
from playwright.sync_api import sync_playwright

url = sys.argv[1]
screenshot_path = sys.argv[2] if len(sys.argv) > 2 else ""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url) or route.request.url.startswith("data:") else route.abort())
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_selector(".hg-topbar button", timeout=10000)

    # Mouse click on a button should NOT show a persistent focus ring
    btn = page.locator(".hg-topbar button").first
    btn.click()
    mouse_style = btn.evaluate("el => { const s = getComputedStyle(el); return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth }; }")
    assert mouse_style["outlineStyle"] == "none", f"Mouse click triggered focus ring: {mouse_style}"

    # Keyboard Tab traversal across topbar & workbench controls
    checked = []
    seen_tags = set()
    page.locator("body").evaluate("el => { document.activeElement?.blur(); }")
    for i in range(14):
        page.keyboard.press("Tab")
        info = page.evaluate("""() => {
            const el = document.activeElement;
            if (!el || el === document.body) return null;
            const s = getComputedStyle(el);
            return {
                tag: el.tagName.toLowerCase(),
                cls: el.className || "",
                outlineStyle: s.outlineStyle,
                outlineWidth: s.outlineWidth,
                outlineOffset: s.outlineOffset,
                outlineColor: s.outlineColor,
            };
        }""")
        if info:
            assert info["outlineStyle"] == "solid", f"Expected solid focus ring on {info}"
            assert info["outlineWidth"] == "2px", f"Expected 2px focus ring width on {info}"
            assert info["outlineOffset"] == "2px", f"Expected 2px outline offset on {info}"
            checked.append(info)
            seen_tags.add(info["tag"])
            if screenshot_path and info["tag"] == "select":
                page.screenshot(path=screenshot_path)

    assert len(checked) >= 5, f"Expected at least 5 focusable controls, checked {len(checked)}"
    assert "button" in seen_tags, f"Expected button focus verification, got {seen_tags}"
    assert "select" in seen_tags, f"Expected select focus verification, got {seen_tags}"

    # Open Command Palette via Ctrl+K and verify .hg-palette-input focus-visible ring
    page.keyboard.press("Control+k")
    page.wait_for_selector(".hg-palette-input", timeout=5000)
    palette_style = page.locator(".hg-palette-input").evaluate("el => { const s = getComputedStyle(el); return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, outlineOffset: s.outlineOffset }; }")
    assert palette_style["outlineStyle"] == "solid", f"Palette input missing solid ring: {palette_style}"
    assert palette_style["outlineWidth"] == "2px", f"Palette input missing 2px ring: {palette_style}"
    assert palette_style["outlineOffset"] == "2px", f"Palette input missing 2px offset: {palette_style}"

    print(json.dumps({"checkedCount": len(checked), "tags": sorted(seen_tags), "palette": palette_style}))
    browser.close()
`;

function runAsync(command, args, timeoutMs = 30000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      rejectRun(new Error(`Timed out after ${timeoutMs}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => { clearTimeout(timer); rejectRun(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

  try {
    const screenshotArg = process.env.FOCUS_RING_SCREENSHOT || '';
    const args = ['-c', pyScript, server.url];
    if (screenshotArg) args.push(screenshotArg);
    const res = await runAsync('python3', args, 30000);
    assert.equal(res.status, 0, `Playwright focus-ring test failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  } finally {
    await server.close();
  }
});
