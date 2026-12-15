import { detectLanguage, parseUnifiedDiff } from './engine.js';
import { fetchWithResilience } from './httpResilience.js';
import type {
  BranchRef,
  CommitNode,
  DiffFile,
  DiffHunk,
  DiffLine,
  RepoSnapshot
} from './types.js';

function relativeTimeFromIso(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function buildHunkFromPatch(patch: string): DiffHunk[] {
  if (!patch) return [];
  const wrapped = `diff --git a/file b/file\n${patch}`;
  return parseUnifiedDiff(wrapped)[0]?.hunks ?? [];
}

export function parseGitHubSlug(raw: string): { owner: string; repo: string } | null {
  const cleaned = raw.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const urlMatch = /github\.com[:/]([^/]+)\/([^/\s]+)/i.exec(cleaned);
  if (urlMatch) {
    return { owner: urlMatch[1], repo: urlMatch[2] };
  }
  const slugMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned);
  if (slugMatch) {
    return { owner: slugMatch[1], repo: slugMatch[2] };
  }
  return null;
}

export function parseGitHubOrg(raw: string): string | null {
  const cleaned = raw.trim().replace(/\/+$/, '');
  const orgUrlMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)$/i.exec(cleaned);
  if (orgUrlMatch) return orgUrlMatch[1];
  if (/^[A-Za-z0-9_.-]+$/.test(cleaned) && !cleaned.includes('/')) {
    return cleaned;
  }
  return null;
}

interface GhRepoMeta {
  name: string;
  full_name: string;
  default_branch: string;
  license?: { spdx_id?: string | null } | null;
  owner?: { login?: string };
}

interface GhBranch {
  name: string;
  commit: { sha: string };
}

interface GhCommitListItem {
  sha: string;
  parents: { sha: string }[];
  commit: {
    message: string;
    author: { name: string; email: string; date: string };
    verification?: { verified?: boolean };
  };
  author?: { login?: string } | null;
}

interface GhCommitDetail extends GhCommitListItem {
  files?: {
    filename: string;
    previous_filename?: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }[];
}

interface GhPull {
  number: number;
  title: string;
  body: string | null;
  base: { ref: string };
  head: { ref: string };
  user?: { login?: string } | null;
}

interface ETagCacheEntry {
  etag: string;
  data: unknown;
}

const ETAG_CACHE_STORAGE_KEY = 'hypergit:gh-etag-cache:v1';
const ETAG_CACHE_INDEX_KEY = 'hypergit:gh-etag-cache:v2:index';
const ETAG_CACHE_ENTRY_PREFIX = 'hypergit:gh-etag-cache:v2:entry:';
const ETAG_CACHE_MAX_ENTRIES = 100;

const etagMemoryCache = new Map<string, ETagCacheEntry>();
const etagPersistedKeys = new Set<string>();
let etagStorageHydrated = false;

function makeEntryStorageKey(key: string): string {
  return `${ETAG_CACHE_ENTRY_PREFIX}${key}`;
}

function getSessionStorageSafe(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    // Ignore storage access errors (e.g. restricted browser contexts)
  }
  return null;
}

function safeRemoveItem(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown; code?: unknown };
  if (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014
  ) {
    return true;
  }
  return typeof e.message === 'string' && /quota/i.test(e.message);
}

function persistETagIndex(storage: Storage): void {
  if (etagPersistedKeys.size === 0) {
    safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
    return;
  }
  const maxAttempts = etagPersistedKeys.size + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      storage.setItem(ETAG_CACHE_INDEX_KEY, JSON.stringify(Array.from(etagPersistedKeys)));
      return;
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        return;
      }
      const oldestKey = etagPersistedKeys.keys().next().value;
      if (oldestKey === undefined) {
        safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
        return;
      }
      etagPersistedKeys.delete(oldestKey);
      safeRemoveItem(storage, makeEntryStorageKey(oldestKey));
      if (etagPersistedKeys.size === 0) {
        safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
        return;
      }
    }
  }
}

function hydrateETagCache(): void {
  if (etagStorageHydrated) return;
  etagStorageHydrated = true;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  // Clean up any stale v1 monolithic cache blob
  safeRemoveItem(storage, ETAG_CACHE_STORAGE_KEY);
  try {
    const raw = storage.getItem(ETAG_CACHE_INDEX_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
      return;
    }
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0) {
        if (etagPersistedKeys.has(item)) {
          etagPersistedKeys.delete(item);
        }
        etagPersistedKeys.add(item);
        while (etagPersistedKeys.size > ETAG_CACHE_MAX_ENTRIES) {
          const oldestKey = etagPersistedKeys.keys().next().value;
          if (oldestKey === undefined) break;
          etagPersistedKeys.delete(oldestKey);
        }
      }
    }
  } catch {
    // Fall back cleanly if sessionStorage is unavailable or contains malformed JSON
    safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
  }
}

function persistETagEntry(key: string, entry: ETagCacheEntry, evictedKeys: string[]): void {
  const storage = getSessionStorageSafe();
  if (!storage) return;

  let indexDirty = false;
  for (const evicted of evictedKeys) {
    if (etagPersistedKeys.delete(evicted)) {
      safeRemoveItem(storage, makeEntryStorageKey(evicted));
      indexDirty = true;
    }
  }

  // Enforce ETAG_CACHE_MAX_ENTRIES on persisted keys even if etagMemoryCache is smaller (e.g. post-reload)
  const maxBeforeInsert = etagPersistedKeys.has(key)
    ? ETAG_CACHE_MAX_ENTRIES
    : ETAG_CACHE_MAX_ENTRIES - 1;
  while (etagPersistedKeys.size > maxBeforeInsert) {
    const oldestKey = etagPersistedKeys.keys().next().value;
    if (oldestKey === undefined) break;
    etagPersistedKeys.delete(oldestKey);
    safeRemoveItem(storage, makeEntryStorageKey(oldestKey));
    indexDirty = true;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(entry);
  } catch {
    if (indexDirty) persistETagIndex(storage);
    return;
  }

  const storageKey = makeEntryStorageKey(key);
  let stored = false;
  const maxAttempts = etagPersistedKeys.size + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      storage.setItem(storageKey, serialized);
      stored = true;
      break;
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        break;
      }
      let evictCandidate: string | undefined;
      for (const candidate of etagPersistedKeys) {
        if (candidate !== key) {
          evictCandidate = candidate;
          break;
        }
      }
      if (evictCandidate === undefined) {
        break;
      }
      etagPersistedKeys.delete(evictCandidate);
      safeRemoveItem(storage, makeEntryStorageKey(evictCandidate));
      indexDirty = true;
    }
  }

  if (stored) {
    if (etagPersistedKeys.has(key)) {
      etagPersistedKeys.delete(key);
    }
    etagPersistedKeys.add(key);
    indexDirty = true;
  } else if (etagPersistedKeys.delete(key)) {
    safeRemoveItem(storage, storageKey);
    indexDirty = true;
  }

  if (indexDirty) {
    persistETagIndex(storage);
  }
}

function makeCacheKey(url: string, hasToken: boolean): string {
  return `${hasToken ? 'auth' : 'anon'}:${url}`;
}

function readETagCache(key: string): ETagCacheEntry | undefined {
  hydrateETagCache();
  const inMemory = etagMemoryCache.get(key);
  if (inMemory) return inMemory;
  if (!etagPersistedKeys.has(key)) return undefined;

  const storage = getSessionStorageSafe();
  if (!storage) return undefined;

  const storageKey = makeEntryStorageKey(key);
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) {
      etagPersistedKeys.delete(key);
      persistETagIndex(storage);
      return undefined;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as ETagCacheEntry).etag === 'string' &&
      'data' in parsed
    ) {
      const entry = parsed as ETagCacheEntry;
      etagMemoryCache.set(key, entry);
      while (etagMemoryCache.size > ETAG_CACHE_MAX_ENTRIES) {
        const oldestKey = etagMemoryCache.keys().next().value;
        if (oldestKey === undefined) break;
        etagMemoryCache.delete(oldestKey);
      }
      return entry;
    }
    etagPersistedKeys.delete(key);
    safeRemoveItem(storage, storageKey);
    persistETagIndex(storage);
  } catch {
    // Fall back cleanly if the entry contains malformed JSON or storage fails
    etagPersistedKeys.delete(key);
    safeRemoveItem(storage, storageKey);
    persistETagIndex(storage);
  }
  return undefined;
}

function writeETagCache(key: string, entry: ETagCacheEntry): void {
  hydrateETagCache();
  if (etagMemoryCache.has(key)) {
    etagMemoryCache.delete(key);
  }
  etagMemoryCache.set(key, entry);
  const evictedKeys: string[] = [];
  while (etagMemoryCache.size > ETAG_CACHE_MAX_ENTRIES) {
    const oldestKey = etagMemoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    etagMemoryCache.delete(oldestKey);
    evictedKeys.push(oldestKey);
  }
  persistETagEntry(key, entry, evictedKeys);
}

export function clearGitHubCache(): void {
  const storage = getSessionStorageSafe();
  if (storage) {
    const keysToRemove = new Set<string>();
    for (const key of etagPersistedKeys) {
      keysToRemove.add(makeEntryStorageKey(key));
    }
    try {
      const rawIndex = storage.getItem(ETAG_CACHE_INDEX_KEY);
      if (rawIndex) {
        const parsed = JSON.parse(rawIndex) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.length > 0) {
              keysToRemove.add(makeEntryStorageKey(item));
            }
          }
        }
      }
    } catch {
      // Ignore malformed index JSON during cleanup
    }
    try {
      const len = typeof storage.length === 'number' ? storage.length : 0;
      for (let i = 0; i < len; i++) {
        const storageKey = storage.key(i);
        if (storageKey && storageKey.startsWith(ETAG_CACHE_ENTRY_PREFIX)) {
          keysToRemove.add(storageKey);
        }
      }
    } catch {
      // Ignore storage enumeration errors
    }
    for (const storageKey of keysToRemove) {
      safeRemoveItem(storage, storageKey);
    }
    safeRemoveItem(storage, ETAG_CACHE_INDEX_KEY);
    safeRemoveItem(storage, ETAG_CACHE_STORAGE_KEY);
  }
  etagMemoryCache.clear();
  etagPersistedKeys.clear();
  etagStorageHydrated = false;
  clearGitHubConnectorCache();
}

function formatRateLimitError(res: Response): string {
  const resetHeader = res.headers?.get?.('x-ratelimit-reset');
  const resetSec = resetHeader ? Number.parseInt(resetHeader, 10) : Number.NaN;
  let resetDetail = '';
  if (Number.isFinite(resetSec) && resetSec > 0) {
    const resetDate = new Date(resetSec * 1000);
    const msRemaining = resetDate.getTime() - Date.now();
    const timeStr = resetDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (msRemaining > 0) {
      const mins = Math.max(1, Math.ceil(msRemaining / 60_000));
      resetDetail = ` (resets in ~${mins}m at ${timeStr})`;
    } else {
      resetDetail = ` (resets shortly at ${timeStr})`;
    }
  }
  return `GitHub API rate limit reached${resetDetail}. Add an optional GitHub token in GitHub Live for 5,000 req/hr or connect a local folder.`;
}

async function fetchJson<T>(url: string, token?: string): Promise<T> {
  const cleanToken = token?.trim() || undefined;
  const cacheKey = makeCacheKey(url, Boolean(cleanToken));
  const cached = readETagCache(cacheKey);

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json'
  };
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  const res = await fetchWithResilience(url, { headers });
  if (res.status === 304 && cached) {
    return cached.data as T;
  }
  if (!res.ok) {
    const msg =
      res.status === 404
        ? 'Repository not found or is private.'
        : res.status === 403
          ? formatRateLimitError(res)
          : `GitHub API error (${res.status})`;
    throw new Error(msg);
  }

  const data = (await res.json()) as T;
  const etag = res.headers?.get?.('etag');
  if (etag) {
    writeETagCache(cacheKey, { etag, data });
  }
  return data;
}

export interface CommitDetailResult {
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

const repoSnapshotCache = new Map<string, RepoSnapshot>();
const inFlightRepoRequests = new Map<string, Promise<RepoSnapshot>>();
const commitDetailCache = new Map<string, CommitDetailResult>();
const inFlightCommitRequests = new Map<string, Promise<CommitDetailResult>>();

function normalizeAuthScope(token?: string): string {
  const clean = token?.trim();
  return clean ? `auth:${clean}` : 'anon';
}

function normalizeRepoKey(owner: string, repo: string, token?: string): string {
  return `${normalizeAuthScope(token)}:${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function normalizeCommitKey(owner: string, repo: string, sha: string, token?: string): string {
  return `${normalizeRepoKey(owner, repo, token)}@${sha}`;
}

export function clearGitHubConnectorCache(): void {
  repoSnapshotCache.clear();
  inFlightRepoRequests.clear();
  commitDetailCache.clear();
  inFlightCommitRequests.clear();
}

function parseGhCommitFiles(detail?: GhCommitDetail): CommitDetailResult {
  const statusMap: Record<string, DiffFile['status']> = {
    added: 'added',
    removed: 'deleted',
    renamed: 'renamed',
    modified: 'modified'
  };
  const files: DiffFile[] = (detail?.files ?? []).map((f) => ({
    path: f.filename,
    oldPath: f.previous_filename,
    status: statusMap[f.status] ?? 'modified',
    language: detectLanguage(f.filename),
    additions: f.additions,
    deletions: f.deletions,
    hunks: buildHunkFromPatch(f.patch ?? '')
  }));
  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  return { files, totalAdditions, totalDeletions };
}

function createUnloadedOrgRepoSnapshot(orgFallback: string, item: Partial<GhRepoMeta> & { full_name: string }): RepoSnapshot {
  const parsed = parseGitHubSlug(item.full_name);
  const owner = item.owner?.login ?? parsed?.owner ?? orgFallback;
  const name = item.name ?? parsed?.repo ?? item.full_name;
  const fullName = item.full_name || `${owner}/${name}`;
  const defaultBranch = item.default_branch || 'main';

  return {
    id: `gh:${fullName}`,
    org: owner,
    name,
    fullName,
    defaultBranch,
    headBranch: defaultBranch,
    headSha: '',
    license: item.license?.spdx_id || 'Open Source',
    dirtyCount: 0,
    workingTree: [],
    branches: [],
    commits: [],
    hydrated: false,
    pr: {
      number: 0,
      title: `Ready to load (${defaultBranch})`,
      baseRef: defaultBranch,
      headRef: defaultBranch,
      author: owner,
      summary: `Select ${fullName} to load live branches, commits, and diffs from GitHub.`,
      comments: []
    }
  };
}

/**
 * Fetches detailed file diffs for a single GitHub commit on demand, with caching
 * and in-flight deduplication keyed by `owner/repo@sha`.
 */
export async function fetchGitHubCommitDetail(
  repoFullName: string,
  sha: string,
  token?: string
): Promise<CommitDetailResult> {
  const slug = parseGitHubSlug(repoFullName);
  if (!slug || !sha) {
    throw new Error('Enter a valid GitHub repository and commit SHA.');
  }

  const cacheKey = normalizeCommitKey(slug.owner, slug.repo, sha, token);
  const cached = commitDetailCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const inFlight = inFlightCommitRequests.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const base = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
  const request = fetchJson<GhCommitDetail>(`${base}/commits/${encodeURIComponent(sha)}`, token)
    .then((detail) => {
      const parsed = parseGhCommitFiles(detail);
      commitDetailCache.set(cacheKey, parsed);
      return parsed;
    })
    .finally(() => {
      inFlightCommitRequests.delete(cacheKey);
    });

  inFlightCommitRequests.set(cacheKey, request);
  return request;
}

/**
 * Connects directly to a GitHub organization/user URL (e.g. https://github.com/superhypersource),
 * hydrating only the most recently updated repository and returning lightweight ready-to-load
 * entries for up to 4 remaining repositories.
 */
export async function connectGitHubOrg(orgInput: string, token?: string): Promise<RepoSnapshot[]> {
  const org = parseGitHubOrg(orgInput);
  if (!org) {
    throw new Error('Enter a valid GitHub organization name or URL.');
  }
  const list = await fetchJson<(Partial<GhRepoMeta> & { full_name: string })[]>(
    `https://api.github.com/users/${encodeURIComponent(org)}/repos?per_page=8&sort=updated`,
    token
  );
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No public repositories found for "${org}".`);
  }

  const capped = list.slice(0, 5);
  const primary = await connectGitHubRepo(capped[0].full_name, token);
  const remaining = capped.slice(1).map((item) => {
    const slug = parseGitHubSlug(item.full_name);
    if (slug) {
      const cached = repoSnapshotCache.get(normalizeRepoKey(slug.owner, slug.repo, token));
      if (cached) return cached;
    }
    return createUnloadedOrgRepoSnapshot(org, item);
  });

  return [primary, ...remaining];
}

/**
 * Connects directly to a live public GitHub repository over REST API, hydrating
 * metadata, branches, commits, pull requests, and only the HEAD commit diff.
 */
export async function connectGitHubRepo(input: string, token?: string): Promise<RepoSnapshot> {
  const slug = parseGitHubSlug(input);
  if (!slug) {
    throw new Error('Enter a valid GitHub slug (e.g. vitejs/vite) or repository URL.');
  }

  const cacheKey = normalizeRepoKey(slug.owner, slug.repo, token);
  const cached = repoSnapshotCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const inFlight = inFlightRepoRequests.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const request = (async (): Promise<RepoSnapshot> => {
    const base = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
    const [repoMeta, ghBranches, ghCommits, ghPulls] = await Promise.all([
      fetchJson<GhRepoMeta>(base, token),
      fetchJson<GhBranch[]>(`${base}/branches?per_page=15`, token),
      fetchJson<GhCommitListItem[]>(`${base}/commits?per_page=14`, token),
      fetchJson<GhPull[]>(`${base}/pulls?state=open&per_page=5`, token).catch(() => [] as GhPull[])
    ]);

    const branchRefsBySha = new Map<string, string[]>();
    const defaultBranch = repoMeta.default_branch || 'main';
    const branches: BranchRef[] = ghBranches.map((b, idx) => {
      const list = branchRefsBySha.get(b.commit.sha) ?? [];
      list.push(b.name === defaultBranch ? `HEAD -> ${b.name}` : b.name);
      branchRefsBySha.set(b.commit.sha, list);
      return {
        name: b.name,
        sha: b.commit.sha,
        isHead: b.name === defaultBranch,
        laneColorIndex: idx % 6
      };
    });

    // Fetch detailed file diffs only for the HEAD commit; older commits hydrate on demand
    const detailMap = new Map<string, CommitDetailResult>();
    await Promise.all(
      ghCommits.slice(0, 1).map(async (c) => {
        try {
          const detail = await fetchGitHubCommitDetail(
            repoMeta.full_name || `${slug.owner}/${slug.repo}`,
            c.sha,
            token
          );
          detailMap.set(c.sha, detail);
        } catch {
          // Non-fatal if HEAD commit detail fails
        }
      })
    );

    const commits: CommitNode[] = ghCommits.map((c) => {
      const detail = detailMap.get(c.sha);
      const lines = c.commit.message.split(/\r?\n/);
      const subject = lines[0] || '(no commit message)';
      const body = lines.slice(1).join('\n').trim() || undefined;
      const files = detail?.files ?? [];
      const totalAdditions = detail?.totalAdditions ?? 0;
      const totalDeletions = detail?.totalDeletions ?? 0;

      return {
        sha: c.sha,
        shortSha: c.sha.slice(0, 7),
        parents: c.parents.map((p) => p.sha),
        author: c.commit.author.name,
        authorHandle: c.author?.login
          ? `@${c.author.login}`
          : `@${c.commit.author.name.toLowerCase().replace(/\s+/g, '-')}`,
        timestamp: c.commit.author.date,
        relativeTime: relativeTimeFromIso(c.commit.author.date),
        subject,
        body,
        refs: branchRefsBySha.get(c.sha) ?? [],
        signed: Boolean(c.commit.verification?.verified),
        files,
        totalAdditions,
        totalDeletions,
        detailsLoaded: detail !== undefined
      };
    });

    const activePr = ghPulls[0];
    const headSha = commits[0]?.sha ?? ghBranches[0]?.commit.sha ?? '';

    const snapshot: RepoSnapshot = {
      id: `gh:${repoMeta.full_name}`,
      org: repoMeta.owner?.login ?? slug.owner,
      name: repoMeta.name,
      fullName: repoMeta.full_name,
      defaultBranch,
      headBranch: defaultBranch,
      headSha,
      license: repoMeta.license?.spdx_id || 'Open Source',
      dirtyCount: 0,
      workingTree: [],
      branches,
      commits,
      hydrated: true,
      pr: activePr
        ? {
            number: activePr.number,
            title: activePr.title,
            baseRef: activePr.base.ref,
            headRef: activePr.head.ref,
            author: activePr.user?.login ?? 'contributor',
            summary: activePr.body?.slice(0, 280) || 'Live GitHub Pull Request.',
            comments: []
          }
        : {
            number: 0,
            title: `Live branch inspection (${defaultBranch})`,
            baseRef: defaultBranch,
            headRef: defaultBranch,
            author: commits[0]?.author ?? slug.owner,
            summary: `Connected live to github.com/${repoMeta.full_name} via hypergit GitHub connector.`,
            comments: []
          }
    };

    repoSnapshotCache.set(cacheKey, snapshot);
    const metaSlug = parseGitHubSlug(repoMeta.full_name);
    if (metaSlug) {
      repoSnapshotCache.set(normalizeRepoKey(metaSlug.owner, metaSlug.repo, token), snapshot);
    }

    return snapshot;
  })().finally(() => {
    inFlightRepoRequests.delete(cacheKey);
  });

  inFlightRepoRequests.set(cacheKey, request);
  return request;
}

// ---------------------------------------------------------------------------
// Clean-room Browser `.git` Folder Parser (File System Access + webkitdirectory)
// ---------------------------------------------------------------------------

export interface LocalFileEntry {
  path: string;
  readBytes: () => Promise<Uint8Array>;
}

async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser DecompressionStream is required to decode .git objects.');
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

interface ParsedGitObject {
  type: 'commit' | 'tree' | 'blob' | 'tag';
  body: Uint8Array;
}

function parseRawGitObject(raw: Uint8Array): ParsedGitObject {
  const nulIdx = raw.indexOf(0);
  if (nulIdx === -1) throw new Error('Malformed Git object header');
  const header = new TextDecoder().decode(raw.subarray(0, nulIdx));
  const [type] = header.split(' ') as [ParsedGitObject['type'], string];
  return { type, body: raw.subarray(nulIdx + 1) };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

interface GitTreeItem {
  mode: string;
  name: string;
  sha: string;
}

function parseTreeEntries(body: Uint8Array): GitTreeItem[] {
  const items: GitTreeItem[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset < body.length) {
    const spaceIdx = body.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const mode = decoder.decode(body.subarray(offset, spaceIdx));
    const nulIdx = body.indexOf(0, spaceIdx + 1);
    if (nulIdx === -1) break;
    const name = decoder.decode(body.subarray(spaceIdx + 1, nulIdx));
    const shaBytes = body.subarray(nulIdx + 1, nulIdx + 21);
    if (shaBytes.length < 20) break;
    items.push({ mode, name, sha: bytesToHex(shaBytes) });
    offset = nulIdx + 21;
  }
  return items;
}

interface ParsedCommitObj {
  sha: string;
  tree: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  timestampIso: string;
  subject: string;
  body?: string;
  signed: boolean;
}

function parseCommitBody(sha: string, bytes: Uint8Array): ParsedCommitObj {
  const text = new TextDecoder().decode(bytes);
  const splitIdx = text.indexOf('\n\n');
  const headerBlock = splitIdx === -1 ? text : text.slice(0, splitIdx);
  const message = splitIdx === -1 ? '' : text.slice(splitIdx + 2).trim();
  const msgLines = message.split(/\r?\n/);

  let tree = '';
  const parents: string[] = [];
  let authorName = 'Git Author';
  let authorEmail = 'dev@local';
  let timestampIso = new Date().toISOString();
  let signed = false;

  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('tree ')) {
      tree = line.slice(5).trim();
    } else if (line.startsWith('parent ')) {
      parents.push(line.slice(7).trim());
    } else if (line.startsWith('gpgsig ')) {
      signed = true;
    } else if (line.startsWith('author ')) {
      const m = /^author (.+?) <([^>]+)> (\d+)/.exec(line);
      if (m) {
        authorName = m[1];
        authorEmail = m[2];
        timestampIso = new Date(Number(m[3]) * 1000).toISOString();
      }
    }
  }

  return {
    sha,
    tree,
    parents,
    authorName,
    authorEmail,
    timestampIso,
    subject: msgLines[0] || '(no message)',
    body: msgLines.slice(1).join('\n').trim() || undefined,
    signed
  };
}

function computeLineDiff(oldText: string, newText: string): {
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
} {
  const a = oldText === '' ? [] : oldText.split(/\r?\n/);
  const b = newText === '' ? [] : newText.split(/\r?\n/);
  const maxLines = 220;
  const aSlice = a.slice(0, maxLines);
  const bSlice = b.slice(0, maxLines);

  const m = aSlice.length;
  const n = bSlice.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] =
        aSlice[i] === bSlice[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rawLines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let oldLn = 1;
  let newLn = 1;
  let additions = 0;
  let deletions = 0;

  while (i < m && j < n) {
    if (aSlice[i] === bSlice[j]) {
      rawLines.push({ type: 'context', oldLine: oldLn++, newLine: newLn++, content: aSlice[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rawLines.push({ type: 'del', oldLine: oldLn++, newLine: null, content: aSlice[i] });
      deletions++;
      i++;
    } else {
      rawLines.push({ type: 'add', oldLine: null, newLine: newLn++, content: bSlice[j] });
      additions++;
      j++;
    }
  }
  while (i < m) {
    rawLines.push({ type: 'del', oldLine: oldLn++, newLine: null, content: aSlice[i++] });
    deletions++;
  }
  while (j < n) {
    rawLines.push({ type: 'add', oldLine: null, newLine: newLn++, content: bSlice[j++] });
    additions++;
  }

  if (additions === 0 && deletions === 0) {
    return { additions: 0, deletions: 0, hunks: [] };
  }

  // Keep context compact around changes
  const changedIndices = new Set<number>();
  rawLines.forEach((l, idx) => {
    if (l.type !== 'context') {
      for (let k = Math.max(0, idx - 2); k <= Math.min(rawLines.length - 1, idx + 2); k++) {
        changedIndices.add(k);
      }
    }
  });
  const compact = rawLines.filter((_, idx) => changedIndices.has(idx)).slice(0, 90);
  const hunk: DiffHunk = {
    header: `@@ -1,${aSlice.length} +1,${bSlice.length} @@`,
    oldStart: 1,
    oldCount: aSlice.length,
    newStart: 1,
    newCount: bSlice.length,
    lines: compact
  };

  return { additions, deletions, hunks: [hunk] };
}

/**
 * Connects directly to a local `.git` repository folder selected in the browser.
 */
export async function connectLocalGitFiles(
  entries: LocalFileEntry[],
  folderName: string
): Promise<RepoSnapshot> {
  const byPath = new Map<string, LocalFileEntry>();
  for (const entry of entries) {
    const norm = entry.path.replace(/\\/g, '/');
    const gitIdx = norm.indexOf('.git/');
    if (gitIdx !== -1) {
      byPath.set(norm.slice(gitIdx), entry);
    }
  }

  const readText = async (gitPath: string): Promise<string | null> => {
    const item = byPath.get(gitPath);
    if (!item) return null;
    const bytes = await item.readBytes();
    return new TextDecoder().decode(bytes);
  };

  const headRaw = await readText('.git/HEAD');
  if (!headRaw) {
    throw new Error('No .git/HEAD found in the selected folder. Pick a Git repository root.');
  }

  let headBranch = 'HEAD';
  let headRefPath: string | null = null;
  let headSha = '';
  const trimmedHead = headRaw.trim();
  if (trimmedHead.startsWith('ref:')) {
    headRefPath = trimmedHead.slice(4).trim();
    headBranch = headRefPath.replace(/^refs\/heads\//, '');
  } else {
    headSha = trimmedHead;
  }

  // Gather branch refs from loose refs + packed-refs
  const refMap = new Map<string, string>();
  for (const [path] of byPath.entries()) {
    if (path.startsWith('.git/refs/heads/')) {
      const val = (await readText(path))?.trim();
      if (val && /^[0-9a-f]{40}$/i.test(val)) {
        refMap.set(path.slice('.git/refs/heads/'.length), val);
      }
    }
  }

  const packedRefs = await readText('.git/packed-refs');
  if (packedRefs) {
    for (const line of packedRefs.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const [sha, refName] = line.split(' ');
      if (sha && refName?.startsWith('refs/heads/')) {
        const shortName = refName.slice('refs/heads/'.length);
        if (!refMap.has(shortName)) refMap.set(shortName, sha.trim());
      }
    }
  }

  if (headRefPath && !headSha) {
    const shortName = headRefPath.replace(/^refs\/heads\//, '');
    headSha = refMap.get(shortName) ?? '';
  }

  const branches: BranchRef[] = Array.from(refMap.entries()).map(([name, sha], idx) => ({
    name,
    sha,
    isHead: name === headBranch,
    laneColorIndex: idx % 6
  }));

  const objectCache = new Map<string, ParsedGitObject | null>();
  const loadObject = async (sha: string): Promise<ParsedGitObject | null> => {
    if (objectCache.has(sha)) return objectCache.get(sha) ?? null;
    if (sha.length < 40) return null;
    const objPath = `.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
    const entry = byPath.get(objPath);
    if (!entry) {
      objectCache.set(sha, null);
      return null;
    }
    try {
      const compressed = await entry.readBytes();
      const raw = await inflateZlib(compressed);
      const parsed = parseRawGitObject(raw);
      objectCache.set(sha, parsed);
      return parsed;
    } catch {
      objectCache.set(sha, null);
      return null;
    }
  };

  const treeCache = new Map<string, GitTreeItem[]>();
  const loadTreeEntries = async (treeSha?: string): Promise<GitTreeItem[]> => {
    if (!treeSha) return [];
    const cached = treeCache.get(treeSha);
    if (cached) return cached;
    const obj = await loadObject(treeSha);
    const items = obj && obj.type === 'tree' ? parseTreeEntries(obj.body) : [];
    treeCache.set(treeSha, items);
    return items;
  };

  // Walk loose commit objects from branch tips
  const commitMap = new Map<string, ParsedCommitObj>();
  const queue: string[] = [headSha, ...branches.map((b) => b.sha)].filter(Boolean);
  const visited = new Set<string>();

  while (queue.length > 0 && commitMap.size < 18) {
    const sha = queue.shift()!;
    if (visited.has(sha)) continue;
    visited.add(sha);
    const obj = await loadObject(sha);
    if (!obj || obj.type !== 'commit') continue;
    const parsed = parseCommitBody(sha, obj.body);
    commitMap.set(sha, parsed);
    for (const p of parsed.parents) {
      if (!visited.has(p)) queue.push(p);
    }
  }

  interface ChangedTreeFile {
    path: string;
    newBlob?: string;
    oldBlob?: string;
  }

  const isTreeMode = (mode: string): boolean => mode === '40000' || mode === '040000';

  const diffTrees = async (
    newTreeSha: string | undefined,
    oldTreeSha: string | undefined,
    prefix: string,
    out: ChangedTreeFile[],
    limit = 8
  ): Promise<void> => {
    if (out.length >= limit || newTreeSha === oldTreeSha) return;

    const [newItems, oldItems] = await Promise.all([
      loadTreeEntries(newTreeSha),
      loadTreeEntries(oldTreeSha)
    ]);

    const newByName = new Map<string, GitTreeItem>();
    for (const item of newItems) newByName.set(item.name, item);

    const oldByName = new Map<string, GitTreeItem>();
    for (const item of oldItems) oldByName.set(item.name, item);

    const names = new Set<string>([...newByName.keys(), ...oldByName.keys()]);
    for (const name of names) {
      if (out.length >= limit) return;
      const newItem = newByName.get(name);
      const oldItem = oldByName.get(name);
      const newIsTree = newItem ? isTreeMode(newItem.mode) : false;
      const oldIsTree = oldItem ? isTreeMode(oldItem.mode) : false;

      if (newItem && oldItem && newItem.sha === oldItem.sha && newIsTree === oldIsTree) {
        continue;
      }

      const fullPath = prefix ? `${prefix}/${name}` : name;
      if (newIsTree && oldIsTree) {
        await diffTrees(newItem!.sha, oldItem!.sha, fullPath, out, limit);
      } else if (newIsTree && !oldIsTree) {
        if (oldItem) {
          out.push({ path: fullPath, oldBlob: oldItem.sha });
          if (out.length >= limit) return;
        }
        await diffTrees(newItem!.sha, undefined, fullPath, out, limit);
      } else if (!newIsTree && oldIsTree) {
        if (newItem) {
          out.push({ path: fullPath, newBlob: newItem.sha });
          if (out.length >= limit) return;
        }
        await diffTrees(undefined, oldItem!.sha, fullPath, out, limit);
      } else {
        out.push({
          path: fullPath,
          newBlob: newItem?.sha,
          oldBlob: oldItem?.sha
        });
      }
    }
  };

  const readBlobText = async (blobSha: string): Promise<string> => {
    const obj = await loadObject(blobSha);
    if (!obj || obj.type !== 'blob') return '';
    return new TextDecoder().decode(obj.body);
  };

  const branchRefsBySha = new Map<string, string[]>();
  for (const b of branches) {
    const list = branchRefsBySha.get(b.sha) ?? [];
    list.push(b.isHead ? `HEAD -> ${b.name}` : b.name);
    branchRefsBySha.set(b.sha, list);
  }

  const orderedParsed = Array.from(commitMap.values()).sort((a, b) =>
    b.timestampIso.localeCompare(a.timestampIso)
  );

  const commits: CommitNode[] = [];
  for (let idx = 0; idx < orderedParsed.length; idx++) {
    const c = orderedParsed[idx];
    const files: DiffFile[] = [];

    if (idx < 6 && c.tree) {
      const parentTreeSha = c.parents[0] ? commitMap.get(c.parents[0])?.tree : undefined;
      const changedFiles: ChangedTreeFile[] = [];
      await diffTrees(c.tree, parentTreeSha, '', changedFiles, 8);

      for (const { path, newBlob, oldBlob } of changedFiles) {
        const oldText = oldBlob ? await readBlobText(oldBlob) : '';
        const newText = newBlob ? await readBlobText(newBlob) : '';
        const diff = computeLineDiff(oldText, newText);
        files.push({
          path,
          status: !oldBlob ? 'added' : !newBlob ? 'deleted' : 'modified',
          language: detectLanguage(path),
          additions: diff.additions,
          deletions: diff.deletions,
          hunks: diff.hunks
        });
      }
    }

    commits.push({
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      parents: c.parents,
      author: c.authorName,
      authorHandle: `@${c.authorEmail.split('@')[0] || c.authorName.toLowerCase()}`,
      timestamp: c.timestampIso,
      relativeTime: relativeTimeFromIso(c.timestampIso),
      subject: c.subject,
      body: c.body,
      refs: branchRefsBySha.get(c.sha) ?? [],
      signed: c.signed,
      files,
      totalAdditions: files.reduce((s, f) => s + f.additions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
    });
  }

  // Fallback to .git/logs/HEAD if objects are pack-only
  if (commits.length === 0) {
    const reflog = await readText('.git/logs/HEAD');
    if (reflog) {
      const rows = reflog.split(/\r?\n/).filter(Boolean).reverse().slice(0, 12);
      rows.forEach((row) => {
        const tabIdx = row.indexOf('\t');
        const meta = tabIdx === -1 ? row : row.slice(0, tabIdx);
        const msg = tabIdx === -1 ? 'reflog entry' : row.slice(tabIdx + 1);
        const parts = meta.split(' ');
        const sha = parts[1] || headSha || '0000000';
        const parent = parts[0] && !/^0+$/.test(parts[0]) ? [parts[0]] : [];
        commits.push({
          sha,
          shortSha: sha.slice(0, 7),
          parents: parent,
          author: parts[2] || 'Local Git',
          authorHandle: '@local',
          timestamp: new Date().toISOString(),
          relativeTime: 'reflog',
          subject: msg,
          refs: branchRefsBySha.get(sha) ?? [],
          signed: false,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0
        });
      });
    }
  }

  if (commits.length === 0 && headSha) {
    commits.push({
      sha: headSha,
      shortSha: headSha.slice(0, 7),
      parents: [],
      author: 'Local Git',
      authorHandle: '@local',
      timestamp: new Date().toISOString(),
      relativeTime: 'now',
      subject: `HEAD at ${headBranch} (objects are packed; run hypergit bridge for packed diffs)`,
      refs: [`HEAD -> ${headBranch}`],
      signed: false,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0
    });
  }

  return {
    id: `local:${folderName}`,
    org: 'local',
    name: folderName,
    fullName: `local/${folderName}`,
    defaultBranch: branches.some((b) => b.name === 'main') ? 'main' : headBranch,
    headBranch,
    headSha: headSha || commits[0]?.sha || '0000000',
    license: 'Local Git Repository',
    dirtyCount: 0,
    workingTree: [],
    branches: branches.length
      ? branches
      : [{ name: headBranch, sha: headSha, isHead: true, laneColorIndex: 0 }],
    commits,
    pr: {
      number: 1,
      title: `Local Repository: ${headBranch}`,
      baseRef: 'main',
      headRef: headBranch,
      author: commits[0]?.author ?? 'local',
      summary: `Connected directly to local .git folder "${folderName}" in-browser.`,
      comments: []
    }
  };
}

export async function readDirectoryPickerGitEntries(
  dirHandle: FileSystemDirectoryHandle
): Promise<LocalFileEntry[]> {
  const out: LocalFileEntry[] = [];
  const gitHandle = await dirHandle.getDirectoryHandle('.git').catch(() => null);
  if (!gitHandle) {
    throw new Error('Selected folder does not contain a .git directory.');
  }

  async function walk(handle: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    const iter = (handle as unknown as {
      entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
    }).entries();
    for await (const [name, child] of iter) {
      const nextPath = `${prefix}/${name}`;
      if (child.kind === 'file') {
        const fileHandle = child as FileSystemFileHandle;
        out.push({
          path: nextPath,
          readBytes: async () => {
            const file = await fileHandle.getFile();
            return new Uint8Array(await file.arrayBuffer());
          }
        });
      } else if (child.kind === 'directory') {
        if (name === 'pack' && prefix.endsWith('objects')) continue;
        await walk(child as FileSystemDirectoryHandle, nextPath);
      }
    }
  }

  await walk(gitHandle, '.git');
  return out;
}

export async function connectLocalBridge(
  bridgeUrl: string,
  token?: string
): Promise<RepoSnapshot> {
  const cleanUrl = bridgeUrl.trim().replace(/\/+$/, '');
  const trimmedToken = token?.trim();
  const headers: Record<string, string> = {};
  if (trimmedToken) {
    headers.Authorization = `Bearer ${trimmedToken}`;
  }
  const res = await fetchWithResilience(`${cleanUrl}/api/snapshot`, { headers });
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error('Unauthorized (HTTP 401): paste the bridge bearer token printed by hypergit bridge.');
    }
    if (res.status === 403) {
      throw new Error(
        'Origin rejected (HTTP 403): restart hypergit bridge with --allow-origin for this workbench URL.'
      );
    }
    throw new Error(`hypergit bridge returned HTTP ${res.status}`);
  }
  const snapshot = (await res.json()) as RepoSnapshot;
  return {
    ...snapshot,
    id: `bridge:${snapshot.fullName}`
  };
}
