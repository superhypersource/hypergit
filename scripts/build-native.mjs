import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');
const rustDir = join(repoRoot, 'rust');

const profile = process.argv.includes('--debug') ? 'debug' : 'release';
const cargoArgs = profile === 'release' ? ['build', '--release'] : ['build'];

execFileSync('cargo', cargoArgs, {
  cwd: rustDir,
  stdio: 'inherit',
});

const libFilename =
  process.platform === 'win32'
    ? 'hypergit_core.dll'
    : process.platform === 'darwin'
      ? 'libhypergit_core.dylib'
      : 'libhypergit_core.so';

const builtPath = join(rustDir, 'target', profile, libFilename);
const targetNodePath = join(rustDir, 'hypergit_core.node');

if (!existsSync(builtPath)) {
  throw new Error(`Expected compiled Rust library at ${builtPath}, but it was not found.`);
}

copyFileSync(builtPath, targetNodePath);
console.log(`Built native addon: ${targetNodePath}`);
