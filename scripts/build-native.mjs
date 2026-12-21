import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');
const rustDir = join(repoRoot, 'rust');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const rawTimeout = process.env.HYPERGIT_NATIVE_BUILD_TIMEOUT_MS;
const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
const timeoutMs =
  Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

const profile = process.argv.includes('--debug') ? 'debug' : 'release';
const cargoArgs = profile === 'release' ? ['build', '--release'] : ['build'];

try {
  execFileSync('cargo', cargoArgs, {
    cwd: rustDir,
    stdio: 'inherit',
    timeout: timeoutMs
  });
} catch (error) {
  const err = error && typeof error === 'object' ? error : {};
  const cmd = `cargo ${cargoArgs.join(' ')}`;
  if ('code' in err && err.code === 'ETIMEDOUT') {
    console.error(`Native build failed: \`${cmd}\` timed out after ${timeoutMs}ms.`);
  } else if ('code' in err && err.code === 'ENOENT') {
    console.error(
      `Native build failed: \`cargo\` executable was not found in PATH. Install Rust to build the native addon.`
    );
  } else if ('status' in err && typeof err.status === 'number') {
    console.error(`Native build failed: \`${cmd}\` exited with status ${err.status}.`);
  } else if ('signal' in err && typeof err.signal === 'string') {
    console.error(`Native build failed: \`${cmd}\` terminated by signal ${err.signal}.`);
  } else {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Native build failed: \`${cmd}\` failed (${detail}).`);
  }
  process.exit(1);
}

const libFilename =
  process.platform === 'win32'
    ? 'hypergit_core.dll'
    : process.platform === 'darwin'
      ? 'libhypergit_core.dylib'
      : 'libhypergit_core.so';

const builtPath = join(rustDir, 'target', profile, libFilename);
const targetNodePath = join(rustDir, 'hypergit_core.node');

if (!existsSync(builtPath)) {
  console.error(
    `Native build failed: expected compiled Rust library at ${builtPath}, but it was not found.`
  );
  process.exit(1);
}

copyFileSync(builtPath, targetNodePath);
console.log(`Built native addon: ${targetNodePath}`);
