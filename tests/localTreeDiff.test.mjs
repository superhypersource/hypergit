import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectLocalGitFiles,
  readDirectoryPickerGitEntries
} from '../dist-cli/src/core/gitBrowserConnector.js';
import { SyntheticGitRepoBuilder, buildLargeUnchangedTreeFixture } from './helpers/gitFixture.mjs';

describe('connectLocalGitFiles tree diffing', () => {
  it('handles root commits by traversing the full tree as added files', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const rootTree = repo.writeNestedTree({
      'README.md': '# Hello\n',
      src: {
        'index.ts': 'export const x = 1;\n',
        nested: {
          'util.ts': 'export const y = 2;\n'
        }
      }
    });
    const commitSha = repo.writeCommit({
      tree: rootTree,
      timestampSec: 1700000100,
      message: 'Initial root commit'
    });
    repo.setHeadBranch('main', commitSha);

    const { entries } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'root-repo');

    assert.equal(snapshot.commits.length, 1);
    const files = snapshot.commits[0].files;
    assert.deepEqual(
      files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })),
      [
        { path: 'README.md', status: 'added', additions: 2, deletions: 0 },
        { path: 'src/index.ts', status: 'added', additions: 2, deletions: 0 },
        { path: 'src/nested/util.ts', status: 'added', additions: 2, deletions: 0 }
      ]
    );
  });

  it('prunes unchanged sibling subtrees on single-file edits', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const untouchedTree = repo.writeNestedTree({
      'a.ts': 'export const a = 1;\n',
      deep: {
        'b.ts': 'export const b = 2;\n'
      }
    });
    const srcTree1 = repo.writeNestedTree({
      'app.ts': 'const version = 1;\n',
      'keep.ts': 'export const keep = true;\n'
    });
    const srcTree2 = repo.writeNestedTree({
      'app.ts': 'const version = 2;\n',
      'keep.ts': 'export const keep = true;\n'
    });

    const root1 = repo.writeTree([
      { mode: '40000', name: 'untouched', sha: untouchedTree },
      { mode: '40000', name: 'src', sha: srcTree1 }
    ]);
    const root2 = repo.writeTree([
      { mode: '40000', name: 'untouched', sha: untouchedTree },
      { mode: '40000', name: 'src', sha: srcTree2 }
    ]);

    const c1 = repo.writeCommit({
      tree: root1,
      timestampSec: 1700000100,
      message: 'Base commit'
    });
    const c2 = repo.writeCommit({
      tree: root2,
      parents: [c1],
      timestampSec: 1700000200,
      message: 'Edit src/app.ts'
    });
    // Add 6 more commits so c1 (the root) is outside the newest 6 commits and never walked as root
    let prev = c2;
    for (let i = 0; i < 5; i++) {
      const nextSrc = repo.writeNestedTree({
        'app.ts': `const version = ${i + 3};\n`,
        'keep.ts': 'export const keep = true;\n'
      });
      const nextRoot = repo.writeTree([
        { mode: '40000', name: 'untouched', sha: untouchedTree },
        { mode: '40000', name: 'src', sha: nextSrc }
      ]);
      prev = repo.writeCommit({
        tree: nextRoot,
        parents: [prev],
        timestampSec: 1700000300 + i * 60,
        message: `Edit ${i + 3}`
      });
    }
    repo.setHeadBranch('main', prev);

    const { entries, stats } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'single-edit-repo');

    assert.equal(snapshot.commits.length, 7);
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(
        snapshot.commits[i].files.map((f) => ({ path: f.path, status: f.status })),
        [{ path: 'src/app.ts', status: 'modified' }]
      );
    }

    // The untouched subtree object must never be read or inflated
    const untouchedObjPath = `.git/objects/${untouchedTree.slice(0, 2)}/${untouchedTree.slice(2)}`;
    assert.equal(stats.readsByPath.get(untouchedObjPath) ?? 0, 0);
  });

  it('handles added and deleted directories', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const root1 = repo.writeNestedTree({
      'keep.txt': 'same\n',
      removedDir: {
        'old1.ts': 'export const old1 = 1;\n',
        sub: {
          'old2.ts': 'export const old2 = 2;\n'
        }
      }
    });
    const root2 = repo.writeNestedTree({
      'keep.txt': 'same\n',
      addedDir: {
        'new1.ts': 'export const new1 = 1;\n',
        sub: {
          'new2.ts': 'export const new2 = 2;\n'
        }
      }
    });

    const c1 = repo.writeCommit({ tree: root1, timestampSec: 1700000100, message: 'Initial' });
    const c2 = repo.writeCommit({
      tree: root2,
      parents: [c1],
      timestampSec: 1700000200,
      message: 'Remove removedDir and add addedDir'
    });
    repo.setHeadBranch('main', c2);

    const { entries } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'dir-add-del-repo');

    const files = snapshot.commits[0].files;
    assert.deepEqual(
      files.map((f) => ({ path: f.path, status: f.status })),
      [
        { path: 'addedDir/new1.ts', status: 'added' },
        { path: 'addedDir/sub/new2.ts', status: 'added' },
        { path: 'removedDir/old1.ts', status: 'deleted' },
        { path: 'removedDir/sub/old2.ts', status: 'deleted' }
      ]
    );
  });

  it('handles file-to-directory and directory-to-file replacements', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const root1 = repo.writeNestedTree({
      entry: 'was a file\n',
      folder: {
        'inner.ts': 'export const inner = 1;\n'
      }
    });
    const root2 = repo.writeNestedTree({
      entry: {
        'child.ts': 'export const child = 1;\n'
      },
      folder: 'now a file\n'
    });

    const c1 = repo.writeCommit({ tree: root1, timestampSec: 1700000100, message: 'Before swap' });
    const c2 = repo.writeCommit({
      tree: root2,
      parents: [c1],
      timestampSec: 1700000200,
      message: 'Swap file and directory'
    });
    repo.setHeadBranch('main', c2);

    const { entries } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'swap-repo');

    const files = snapshot.commits[0].files;
    assert.deepEqual(
      files.map((f) => ({ path: f.path, status: f.status })),
      [
        { path: 'entry', status: 'deleted' },
        { path: 'entry/child.ts', status: 'added' },
        { path: 'folder', status: 'added' },
        { path: 'folder/inner.ts', status: 'deleted' }
      ]
    );
  });

  it('handles missing parent commit (packed parent) and missing parent tree object', async () => {
    // Case A: parent commit SHA is referenced but its loose commit object is missing (packed)
    const repoA = new SyntheticGitRepoBuilder();
    const rootA = repoA.writeNestedTree({
      'a.ts': 'export const a = 1;\n',
      dir: { 'b.ts': 'export const b = 2;\n' }
    });
    const fakePackedParent = '1'.repeat(40);
    const headA = repoA.writeCommit({
      tree: rootA,
      parents: [fakePackedParent],
      timestampSec: 1700000200,
      message: 'Commit with packed parent'
    });
    repoA.setHeadBranch('main', headA);

    const snapA = await connectLocalGitFiles(repoA.toLocalEntries().entries, 'packed-parent-repo');
    assert.deepEqual(
      snapA.commits[0].files.map((f) => ({ path: f.path, status: f.status })),
      [
        { path: 'a.ts', status: 'added' },
        { path: 'dir/b.ts', status: 'added' }
      ]
    );

    // Case B: parent commit exists, but its tree object is missing
    const repoB = new SyntheticGitRepoBuilder();
    const parentTreeB = repoB.writeNestedTree({ 'old.ts': 'old\n' });
    const childTreeB = repoB.writeNestedTree({ 'new.ts': 'new\n' });
    const parentCommitB = repoB.writeCommit({
      tree: parentTreeB,
      timestampSec: 1700000100,
      message: 'Parent with missing tree'
    });
    repoB.deleteObject(parentTreeB);
    const childCommitB = repoB.writeCommit({
      tree: childTreeB,
      parents: [parentCommitB],
      timestampSec: 1700000200,
      message: 'Child commit'
    });
    repoB.setHeadBranch('main', childCommitB);

    const snapB = await connectLocalGitFiles(repoB.toLocalEntries().entries, 'missing-parent-tree-repo');
    assert.deepEqual(
      snapB.commits[0].files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'new.ts', status: 'added' }]
    );
  });

  it('caps changed files at 8 and stops traversing remaining subtrees', async () => {
    const repo = new SyntheticGitRepoBuilder();

    /** @type {Record<string, unknown>} */
    const spec1 = {};
    /** @type {Record<string, unknown>} */
    const spec2 = {};
    for (let i = 0; i < 15; i++) {
      const dir = `dir-${String(i).padStart(2, '0')}`;
      spec1[dir] = { 'file.ts': `export const v = ${i};\n` };
      spec2[dir] = { 'file.ts': `export const v = ${i + 100};\n` };
    }

    const root1 = repo.writeNestedTree(spec1);
    const root2 = repo.writeNestedTree(spec2);
    const c1 = repo.writeCommit({ tree: root1, timestampSec: 1700000100, message: 'Base' });
    const c2 = repo.writeCommit({
      tree: root2,
      parents: [c1],
      timestampSec: 1700000200,
      message: 'Change 15 files across 15 directories'
    });
    repo.setHeadBranch('main', c2);

    const { entries, stats } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'cap-repo');

    assert.equal(snapshot.commits[0].files.length, 8);
    assert.equal(snapshot.commits[1].files.length, 8);
    // Total loose objects in repo is 2 commits + 2 roots + 30 subtrees + 30 blobs = 64.
    // Because traversal stops after 8 files per commit, far fewer than all 64 objects are read.
    assert.ok(
      stats.objectReadBytesCalls < 45,
      `Expected early stop to avoid reading all 64 objects, got ${stats.objectReadBytesCalls}`
    );
  });

  it('skips hundreds of unchanged directories in large synthetic repositories', async () => {
    const repo = buildLargeUnchangedTreeFixture({
      unchangedDirCount: 300,
      filesPerDir: 4,
      commitCount: 7
    });
    const { entries, stats } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'large-repo');

    assert.equal(snapshot.commits.length, 7);
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(
        snapshot.commits[i].files.map((f) => ({ path: f.path, status: f.status })),
        [{ path: 'active/target.ts', status: 'modified' }]
      );
    }

    // 7 commits + 7 root trees + 7 active trees + 7 target blobs = 28 objects (0 of the 300 unchanged dirs!)
    assert.equal(stats.objectReadBytesCalls, 28);
  });

  it('skips identical root trees and handles zero-padded 040000 directory modes', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const subBlob1 = repo.writeBlob('v1\n');
    const subBlob2 = repo.writeBlob('v2\n');
    const subTree1 = repo.writeTree([{ mode: '100644', name: 'x.ts', sha: subBlob1 }]);
    const subTree2 = repo.writeTree([{ mode: '100644', name: 'x.ts', sha: subBlob2 }]);

    const root1 = repo.writeTree([{ mode: '040000', name: 'padded', sha: subTree1 }]);
    const root2 = repo.writeTree([{ mode: '040000', name: 'padded', sha: subTree2 }]);

    const c1 = repo.writeCommit({ tree: root1, timestampSec: 1700000100, message: 'Base' });
    const c2 = repo.writeCommit({
      tree: root2,
      parents: [c1],
      timestampSec: 1700000200,
      message: 'Edit inside 040000 dir'
    });
    const c3 = repo.writeCommit({
      tree: root2,
      parents: [c2],
      timestampSec: 1700000300,
      message: 'Empty commit with identical root tree'
    });
    repo.setHeadBranch('main', c3);

    const { entries } = repo.toLocalEntries();
    const snapshot = await connectLocalGitFiles(entries, 'padded-empty-repo');

    assert.equal(snapshot.commits[0].files.length, 0);
    assert.deepEqual(
      snapshot.commits[1].files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'padded/x.ts', status: 'modified' }]
    );
  });

  it('terminates cyclic git tree objects without infinite recursion and enforces maxTreeDepth', async () => {
    const repo = new SyntheticGitRepoBuilder();
    const leafBlob = repo.writeBlob('export const safe = true;\n');

    // Create an indirect 2-node tree cycle by overwriting a tree object entry with a cyclic pointer
    // Tree A -> { 'file.ts': leafBlob, 'loop': treeB }
    // Tree B -> { 'back': treeA }
    // We can craft this by writing a placeholder SHA, then storing raw compressed tree bytes at that SHA's path.
    const fakeShaA = 'a'.repeat(40);
    const fakeShaB = 'b'.repeat(40);

    const encodeTree = (entries) => {
      const chunks = [];
      for (const e of entries) {
        chunks.push(Buffer.from(`${e.mode} ${e.name}\0`, 'utf8'));
        chunks.push(Buffer.from(e.sha, 'hex'));
      }
      const body = Buffer.concat(chunks);
      const raw = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'utf8'), body]);
      return raw;
    };

    const { deflateSync } = await import('node:zlib');
    repo.files.set(
      `.git/objects/${fakeShaA.slice(0, 2)}/${fakeShaA.slice(2)}`,
      new Uint8Array(
        deflateSync(
          encodeTree([
            { mode: '100644', name: 'file.ts', sha: leafBlob },
            { mode: '40000', name: 'loop', sha: fakeShaB }
          ])
        )
      )
    );
    repo.files.set(
      `.git/objects/${fakeShaB.slice(0, 2)}/${fakeShaB.slice(2)}`,
      new Uint8Array(deflateSync(encodeTree([{ mode: '40000', name: 'back', sha: fakeShaA }])))
    );

    const cyclicCommit = repo.writeCommit({
      tree: fakeShaA,
      timestampSec: 1700000500,
      message: 'Commit with cyclic tree'
    });
    repo.setHeadBranch('main', cyclicCommit);

    const snapshot = await connectLocalGitFiles(repo.toLocalEntries().entries, 'cyclic-repo');
    assert.equal(snapshot.commits.length, 1);
    assert.deepEqual(
      snapshot.commits[0].files.map((f) => f.path),
      ['file.ts']
    );

    // Also verify maxTreeDepth caps deeply nested non-cyclic trees
    const deepRepo = new SyntheticGitRepoBuilder();
    const deepRoot = deepRepo.writeNestedTree({
      'root.ts': 'root\n',
      l1: {
        l2: {
          l3: {
            l4: {
              'deep.ts': 'deep\n'
            }
          }
        }
      }
    });
    const deepCommit = deepRepo.writeCommit({
      tree: deepRoot,
      timestampSec: 1700000600,
      message: 'Deep tree'
    });
    deepRepo.setHeadBranch('main', deepCommit);

    const shallowSnap = await connectLocalGitFiles(deepRepo.toLocalEntries().entries, 'deep-repo', {
      maxTreeDepth: 2
    });
    assert.deepEqual(
      shallowSnap.commits[0].files.map((f) => f.path),
      ['root.ts']
    );
  });

  it('caps readDirectoryPickerGitEntries by maxDepth and maxEntries', async () => {
    const makeFileHandle = (content) => ({
      kind: 'file',
      async getFile() {
        return {
          async arrayBuffer() {
            return new TextEncoder().encode(content).buffer;
          }
        };
      }
    });

    const makeDirHandle = (children) => ({
      kind: 'directory',
      async getDirectoryHandle(name) {
        const hit = children[name];
        if (!hit || hit.kind !== 'directory') throw new Error('Not found');
        return hit;
      },
      async *entries() {
        for (const [name, handle] of Object.entries(children)) {
          yield [name, handle];
        }
      }
    });

    const mockRoot = makeDirHandle({
      '.git': makeDirHandle({
        HEAD: makeFileHandle('ref: refs/heads/main\n'),
        f1: makeFileHandle('1'),
        f2: makeFileHandle('2'),
        f3: makeFileHandle('3'),
        d1: makeDirHandle({
          a: makeFileHandle('a'),
          d2: makeDirHandle({
            b: makeFileHandle('b'),
            d3: makeDirHandle({
              c: makeFileHandle('c')
            })
          })
        })
      })
    });

    const cappedByEntries = await readDirectoryPickerGitEntries(mockRoot, { maxEntries: 3 });
    assert.equal(cappedByEntries.length, 3);

    const cappedByDepth = await readDirectoryPickerGitEntries(mockRoot, { maxDepth: 1 });
    const paths = cappedByDepth.map((e) => e.path);
    assert.ok(paths.includes('.git/HEAD'));
    assert.ok(paths.includes('.git/d1/a'));
    assert.ok(!paths.includes('.git/d1/d2/b'), 'depth > maxDepth must not be traversed');
    assert.ok(!paths.includes('.git/d1/d2/d3/c'), 'depth > maxDepth must not be traversed');
  });
});
