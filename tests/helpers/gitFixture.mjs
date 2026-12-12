import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/**
 * In-memory builder for synthetic loose `.git` repositories compatible with
 * `connectLocalGitFiles`.
 */
export class SyntheticGitRepoBuilder {
  constructor() {
    /** @type {Map<string, Uint8Array>} */
    this.files = new Map();
  }

  /**
   * Writes a raw loose Git object (`<type> <byteLength>\0<body>`) compressed with zlib
   * and returns its 40-char hex SHA-1.
   *
   * @param {'blob' | 'tree' | 'commit'} type
   * @param {Uint8Array | string} body
   * @returns {string}
   */
  writeObject(type, body) {
    const bodyBytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
    const header = Buffer.from(`${type} ${bodyBytes.length}\0`, 'utf8');
    const raw = Buffer.concat([header, bodyBytes]);
    const sha = createHash('sha1').update(raw).digest('hex');
    const compressed = new Uint8Array(deflateSync(raw));
    this.files.set(`.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`, compressed);
    return sha;
  }

  /**
   * Writes a Git blob object and returns its SHA-1.
   *
   * @param {string} content
   * @returns {string}
   */
  writeBlob(content) {
    return this.writeObject('blob', content);
  }

  /**
   * Writes a Git tree object from entries `{ mode, name, sha }` and returns its SHA-1.
   *
   * @param {Array<{ mode: string, name: string, sha: string }>} entries
   * @returns {string}
   */
  writeTree(entries) {
    const chunks = [];
    for (const entry of entries) {
      chunks.push(Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'));
      chunks.push(Buffer.from(entry.sha, 'hex'));
    }
    return this.writeObject('tree', Buffer.concat(chunks));
  }

  /**
   * Recursively writes a nested tree from a plain object where string values are
   * file contents (or `{ mode, content }` / `{ mode, sha }`) and nested objects are
   * subdirectories.
   *
   * @param {Record<string, unknown>} spec
   * @returns {string}
   */
  writeNestedTree(spec) {
    /** @type {Array<{ mode: string, name: string, sha: string }>} */
    const entries = [];
    for (const [name, value] of Object.entries(spec)) {
      if (typeof value === 'string') {
        entries.push({ mode: '100644', name, sha: this.writeBlob(value) });
      } else if (
        value &&
        typeof value === 'object' &&
        'sha' in value &&
        typeof value.sha === 'string'
      ) {
        const mode = 'mode' in value && typeof value.mode === 'string' ? value.mode : '100644';
        entries.push({ mode, name, sha: value.sha });
      } else if (
        value &&
        typeof value === 'object' &&
        'content' in value &&
        typeof value.content === 'string'
      ) {
        const mode = 'mode' in value && typeof value.mode === 'string' ? value.mode : '100644';
        entries.push({ mode, name, sha: this.writeBlob(value.content) });
      } else if (value && typeof value === 'object') {
        const subSha = this.writeNestedTree(/** @type {Record<string, unknown>} */ (value));
        entries.push({ mode: '40000', name, sha: subSha });
      }
    }
    return this.writeTree(entries);
  }

  /**
   * Writes a Git commit object and returns its SHA-1.
   *
   * @param {{
   *   tree: string,
   *   parents?: string[],
   *   authorName?: string,
   *   authorEmail?: string,
   *   timestampSec: number,
   *   message: string
   * }} opts
   * @returns {string}
   */
  writeCommit({
    tree,
    parents = [],
    authorName = 'Test Author',
    authorEmail = 'test@example.com',
    timestampSec,
    message,
  }) {
    const lines = [`tree ${tree}`];
    for (const parent of parents) {
      lines.push(`parent ${parent}`);
    }
    lines.push(`author ${authorName} <${authorEmail}> ${timestampSec} +0000`);
    lines.push(`committer ${authorName} <${authorEmail}> ${timestampSec} +0000`);
    const body = `${lines.join('\n')}\n\n${message}\n`;
    return this.writeObject('commit', body);
  }

  /**
   * Removes an object by SHA (useful for simulating packed/missing loose objects).
   *
   * @param {string} sha
   */
  deleteObject(sha) {
    this.files.delete(`.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`);
  }

  /**
   * Sets HEAD and a branch ref.
   *
   * @param {string} branchName
   * @param {string} commitSha
   */
  setHeadBranch(branchName, commitSha) {
    this.files.set('.git/HEAD', new TextEncoder().encode(`ref: refs/heads/${branchName}\n`));
    this.files.set(`.git/refs/heads/${branchName}`, new TextEncoder().encode(`${commitSha}\n`));
  }

  /**
   * Builds `LocalFileEntry[]` along with instrumentation tracking `readBytes` calls.
   */
  toLocalEntries() {
    let totalReadBytesCalls = 0;
    let objectReadBytesCalls = 0;
    /** @type {Map<string, number>} */
    const readsByPath = new Map();

    const entries = Array.from(this.files.entries()).map(([path, bytes]) => ({
      path,
      readBytes: async () => {
        totalReadBytesCalls++;
        if (path.startsWith('.git/objects/')) {
          objectReadBytesCalls++;
        }
        readsByPath.set(path, (readsByPath.get(path) ?? 0) + 1);
        return bytes;
      },
    }));

    return {
      entries,
      stats: {
        get totalReadBytesCalls() {
          return totalReadBytesCalls;
        },
        get objectReadBytesCalls() {
          return objectReadBytesCalls;
        },
        readsByPath,
      },
    };
  }
}

/**
 * Builds a large synthetic loose `.git` fixture with `unchangedDirCount` unchanged
 * subdirectories (each containing `filesPerDir` files) and `commitCount` linear commits
 * where each commit after the root modifies a single file in `active/target.ts`.
 *
 * @param {{ unchangedDirCount?: number, filesPerDir?: number, commitCount?: number }} [opts]
 */
export function buildLargeUnchangedTreeFixture({
  unchangedDirCount = 300,
  filesPerDir = 4,
  commitCount = 7,
} = {}) {
  const repo = new SyntheticGitRepoBuilder();

  /** @type {Array<{ mode: string, name: string, sha: string }>} */
  const unchangedDirEntries = [];
  for (let d = 0; d < unchangedDirCount; d++) {
    const dirName = `pkg-${String(d).padStart(4, '0')}`;
    /** @type {Array<{ mode: string, name: string, sha: string }>} */
    const fileEntries = [];
    for (let f = 0; f < filesPerDir; f++) {
      const blobSha = repo.writeBlob(`export const v_${d}_${f} = ${d * 100 + f};\n`);
      fileEntries.push({ mode: '100644', name: `file-${f}.ts`, sha: blobSha });
    }
    const subTreeSha = repo.writeTree(fileEntries);
    unchangedDirEntries.push({ mode: '40000', name: dirName, sha: subTreeSha });
  }

  let parentSha;
  const baseTimestamp = 1700000000;
  for (let c = 0; c < commitCount; c++) {
    const targetBlob = repo.writeBlob(
      `export const revision = ${c};\nexport const status = "rev-${c}";\n`,
    );
    const activeTree = repo.writeTree([{ mode: '100644', name: 'target.ts', sha: targetBlob }]);
    const rootTree = repo.writeTree([
      ...unchangedDirEntries,
      { mode: '40000', name: 'active', sha: activeTree },
    ]);
    parentSha = repo.writeCommit({
      tree: rootTree,
      parents: parentSha ? [parentSha] : [],
      timestampSec: baseTimestamp + c * 60,
      message: `Commit ${c}: update active/target.ts`,
    });
  }

  repo.setHeadBranch('main', parentSha);
  return repo;
}
