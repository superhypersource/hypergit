import { detectLanguage, parseUnifiedDiff } from './engine.js';
import type { BranchRef, CommitNode, DiffFile, DiffHunk, RepoSnapshot } from './types.js';

export type GitHostProvider = 'github' | 'gitlab' | 'forgejo' | 'gitea';

export interface ParsedGitRemote {
  provider: GitHostProvider;
  host: string;
  origin: string;
  owner: string;
  repo: string;
  fullPath: string;
  displaySlug: string;
}

export interface ParsedGitNamespace {
  provider: GitHostProvider;
  host: string;
  origin: string;
  namespace: string;
}

export interface GitHostAdapter {
  readonly provider: GitHostProvider;
  connectRepo(remote: ParsedGitRemote, token?: string): Promise<RepoSnapshot>;
  connectOrg(ns: ParsedGitNamespace, token?: string): Promise<RepoSnapshot[]>;
}

const DEFAULT_GIT_HOST = 'github.com';

// Strictly in-memory host-scoped token map keyed by normalized origin (e.g. "https://github.com").
// Never persisted to localStorage, URL parameters, or console logs, and never shared across hosts.
const hostTokenStore = new Map<string, string>();

export function normalizeHostOrigin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return `https://${DEFAULT_GIT_HOST}`;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return `https://${trimmed.replace(/^\/+|\/+$/g, '').toLowerCase()}`;
  }
}

export function setHostToken(originOrHost: string, token: string): void {
  const origin = normalizeHostOrigin(originOrHost);
  const clean = token.trim();
  if (!clean) {
    hostTokenStore.delete(origin);
    return;
  }
  hostTokenStore.set(origin, clean);
}

export function getHostToken(originOrHost: string): string | undefined {
  return hostTokenStore.get(normalizeHostOrigin(originOrHost));
}

export function clearHostToken(originOrHost: string): void {
  hostTokenStore.delete(normalizeHostOrigin(originOrHost));
}

export function clearAllHostTokens(): void {
  hostTokenStore.clear();
}

export function resolveHostToken(origin: string, explicitToken?: string): string | undefined {
  const explicit = explicitToken?.trim();
  if (explicit) return explicit;
  return getHostToken(origin);
}

export function detectGitHostProvider(
  host: string,
  providerHint?: GitHostProvider
): GitHostProvider {
  if (providerHint) return providerHint;
  const lower = host.toLowerCase();
  if (lower === 'github.com' || lower.endsWith('.github.com')) return 'github';
  if (lower === 'gitlab.com' || lower.includes('gitlab')) return 'gitlab';
  if (lower === 'codeberg.org' || lower.includes('forgejo')) return 'forgejo';
  if (lower === 'gitea.com' || lower.includes('gitea')) return 'gitea';
  return 'forgejo';
}

function stripTrailingRepoNoise(segments: string[]): string[] {
  const cutTokens = new Set(['-', 'tree', 'blob', 'commits', 'commit', 'pulls', 'pull', 'merge_requests', 'issues', 'src']);
  const out: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (i >= 2 && cutTokens.has(segments[i].toLowerCase())) {
      break;
    }
    out.push(segments[i]);
  }
  return out;
}

export function parseGitRemoteUrl(
  raw: string,
  options?: { defaultHost?: string; providerHint?: GitHostProvider }
): ParsedGitRemote | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const defaultHost = (options?.defaultHost || DEFAULT_GIT_HOST).trim().toLowerCase();

  // SCP-like SSH syntax: git@host:owner/repo(.git)
  const scpMatch = /^git@([^:\s]+):(.+)$/i.exec(trimmed);
  if (scpMatch) {
    const host = scpMatch[1].toLowerCase();
    const rawPath = scpMatch[2].replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
    const segments = stripTrailingRepoNoise(rawPath.split('/').filter(Boolean));
    if (segments.length < 2) return null;
    const repo = segments[segments.length - 1];
    const owner = segments.slice(0, -1).join('/');
    const fullPath = `${owner}/${repo}`;
    const origin = `https://${host}`;
    const provider = detectGitHostProvider(host, options?.providerHint);
    return {
      provider,
      host,
      origin,
      owner,
      repo,
      fullPath,
      displaySlug: host === DEFAULT_GIT_HOST ? fullPath : `${host}/${fullPath}`
    };
  }

  // Full URL: https://, http://, ssh://
  if (/^(https?|ssh):\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = url.host.toLowerCase();
      const protocol = url.protocol === 'http:' ? 'http:' : 'https:';
      const origin = `${protocol}//${host}`;
      const rawPath = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
      const segments = stripTrailingRepoNoise(rawPath.split('/').filter(Boolean));
      if (segments.length < 2) return null;
      const repo = segments[segments.length - 1];
      const owner = segments.slice(0, -1).join('/');
      const fullPath = `${owner}/${repo}`;
      const provider = detectGitHostProvider(host, options?.providerHint);
      return {
        provider,
        host,
        origin,
        owner,
        repo,
        fullPath,
        displaySlug: host === DEFAULT_GIT_HOST ? fullPath : `${host}/${fullPath}`
      };
    } catch {
      return null;
    }
  }

  // Bare owner/repo slug (defaults to github.com)
  const cleaned = trimmed.replace(/\.git$/i, '').replace(/\/+$/, '');
  const slugMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned);
  if (slugMatch) {
    const owner = slugMatch[1];
    const repo = slugMatch[2];
    const fullPath = `${owner}/${repo}`;
    const origin = normalizeHostOrigin(defaultHost);
    const provider = detectGitHostProvider(defaultHost, options?.providerHint);
    return {
      provider,
      host: defaultHost,
      origin,
      owner,
      repo,
      fullPath,
      displaySlug: defaultHost === DEFAULT_GIT_HOST ? fullPath : `${defaultHost}/${fullPath}`
    };
  }

  return null;
}

export function parseGitNamespaceUrl(
  raw: string,
  options?: { defaultHost?: string; providerHint?: GitHostProvider }
): ParsedGitNamespace | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  const defaultHost = (options?.defaultHost || DEFAULT_GIT_HOST).trim().toLowerCase();

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = url.host.toLowerCase();
      const origin = `${url.protocol}//${host}`;
      const segments = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter(Boolean);
      if (segments.length !== 1) return null;
      const provider = detectGitHostProvider(host, options?.providerHint);
      return {
        provider,
        host,
        origin,
        namespace: segments[0]
      };
    } catch {
      return null;
    }
  }

  if (/^[A-Za-z0-9_.-]+$/.test(trimmed) && !trimmed.includes('/')) {
    const origin = normalizeHostOrigin(defaultHost);
    const provider = detectGitHostProvider(defaultHost, options?.providerHint);
    return {
      provider,
      host: defaultHost,
      origin,
      namespace: trimmed
    };
  }

  return null;
}

export function formatHostNetworkError(
  host: string,
  provider: GitHostProvider,
  err: unknown
): Error {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const looksLikeCorsOrNetwork =
    err instanceof TypeError ||
    /failed to fetch|networkerror|load failed|cors|access-control-allow-origin/i.test(rawMessage);

  if (looksLikeCorsOrNetwork && provider !== 'github') {
    return new Error(
      `Browser request to ${host} (${provider}) was blocked by CORS or network policy. ` +
        `Enable CORS headers (Access-Control-Allow-Origin) on your self-hosted ${provider} instance, ` +
        `or inspect the repository via Local .git Folder or Local CLI Bridge (hypergit bridge).`
    );
  }
  if (looksLikeCorsOrNetwork) {
    return new Error(
      `Network error contacting ${host}: ${rawMessage}. Check connectivity or connect via Local .git Folder / Local CLI Bridge.`
    );
  }
  return err instanceof Error ? err : new Error(rawMessage);
}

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
  const wrapped = patch.startsWith('diff --git') ? patch : `diff --git a/file b/file\n${patch}`;
  return parseUnifiedDiff(wrapped)[0]?.hunks ?? [];
}

async function fetchAdapterJson<T>(
  url: string,
  host: string,
  provider: GitHostProvider,
  headers: Record<string, string>
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers });
  } catch (err) {
    throw formatHostNetworkError(host, provider, err);
  }

  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(`Repository or namespace not found on ${host} (404).`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Authentication or permission error on ${host} (${res.status}). Provide a host-scoped access token for ${host}.`
      );
    }
    throw new Error(`${provider} API error on ${host} (${res.status}).`);
  }

  return (await res.json()) as T;
}

async function fetchAdapterText(
  url: string,
  host: string,
  provider: GitHostProvider,
  headers: Record<string, string>
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { headers });
  } catch (err) {
    throw formatHostNetworkError(host, provider, err);
  }
  if (!res.ok) return '';
  return await res.text();
}

// ---------------------------------------------------------------------------
// GitLab REST API v4 Adapter
// ---------------------------------------------------------------------------

interface GitLabProjectMeta {
  name: string;
  path_with_namespace: string;
  default_branch?: string;
  namespace?: { full_path?: string; path?: string };
  license?: { key?: string; name?: string } | null;
}

interface GitLabBranch {
  name: string;
  commit: { id: string };
}

interface GitLabCommit {
  id: string;
  parent_ids?: string[];
  title: string;
  message: string;
  author_name: string;
  author_email: string;
  authored_date: string;
}

interface GitLabDiffItem {
  old_path: string;
  new_path: string;
  new_file?: boolean;
  deleted_file?: boolean;
  renamed_file?: boolean;
  diff?: string;
}

interface GitLabMergeRequest {
  iid: number;
  title: string;
  description?: string | null;
  target_branch: string;
  source_branch: string;
  author?: { username?: string; name?: string };
}

export function createGitLabAdapter(): GitHostAdapter {
  const buildHeaders = (token?: string): Record<string, string> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) {
      headers['PRIVATE-TOKEN'] = token;
    }
    return headers;
  };

  return {
    provider: 'gitlab',

    async connectRepo(remote: ParsedGitRemote, token?: string): Promise<RepoSnapshot> {
      const headers = buildHeaders(token);
      const projectId = encodeURIComponent(remote.fullPath);
      const base = `${remote.origin}/api/v4/projects/${projectId}`;

      const [meta, glBranches, glCommits, glMrs] = await Promise.all([
        fetchAdapterJson<GitLabProjectMeta>(base, remote.host, 'gitlab', headers),
        fetchAdapterJson<GitLabBranch[]>(
          `${base}/repository/branches?per_page=15`,
          remote.host,
          'gitlab',
          headers
        ),
        fetchAdapterJson<GitLabCommit[]>(
          `${base}/repository/commits?per_page=14`,
          remote.host,
          'gitlab',
          headers
        ),
        fetchAdapterJson<GitLabMergeRequest[]>(
          `${base}/merge_requests?state=opened&per_page=5`,
          remote.host,
          'gitlab',
          headers
        ).catch(() => [] as GitLabMergeRequest[])
      ]);

      const defaultBranch = meta.default_branch || 'main';
      const branchRefsBySha = new Map<string, string[]>();
      const branches: BranchRef[] = glBranches.map((b, idx) => {
        const list = branchRefsBySha.get(b.commit.id) ?? [];
        list.push(b.name === defaultBranch ? `HEAD -> ${b.name}` : b.name);
        branchRefsBySha.set(b.commit.id, list);
        return {
          name: b.name,
          sha: b.commit.id,
          isHead: b.name === defaultBranch,
          laneColorIndex: idx % 6
        };
      });

      const headCommit = glCommits[0];
      let headFiles: DiffFile[] = [];
      if (headCommit) {
        try {
          const diffs = await fetchAdapterJson<GitLabDiffItem[]>(
            `${base}/repository/commits/${encodeURIComponent(headCommit.id)}/diff`,
            remote.host,
            'gitlab',
            headers
          );
          headFiles = diffs.map((d) => {
            const hunks = buildHunkFromPatch(d.diff ?? '');
            let additions = 0;
            let deletions = 0;
            for (const h of hunks) {
              for (const l of h.lines) {
                if (l.type === 'add') additions++;
                else if (l.type === 'del') deletions++;
              }
            }
            const status: DiffFile['status'] = d.new_file
              ? 'added'
              : d.deleted_file
                ? 'deleted'
                : d.renamed_file
                  ? 'renamed'
                  : 'modified';
            return {
              path: d.new_path || d.old_path,
              oldPath: d.renamed_file ? d.old_path : undefined,
              status,
              language: detectLanguage(d.new_path || d.old_path),
              additions,
              deletions,
              hunks
            };
          });
        } catch {
          // Non-fatal if commit diff cannot be fetched
        }
      }

      const commits: CommitNode[] = glCommits.map((c, idx) => {
        const lines = (c.message || c.title || '').split(/\r?\n/);
        const subject = lines[0] || '(no commit message)';
        const body = lines.slice(1).join('\n').trim() || undefined;
        const files = idx === 0 ? headFiles : [];
        return {
          sha: c.id,
          shortSha: c.id.slice(0, 7),
          parents: c.parent_ids ?? [],
          author: c.author_name || 'GitLab Author',
          authorHandle: `@${(c.author_email?.split('@')[0] || c.author_name || 'author').toLowerCase().replace(/\s+/g, '-')}`,
          timestamp: c.authored_date,
          relativeTime: relativeTimeFromIso(c.authored_date),
          subject,
          body,
          refs: branchRefsBySha.get(c.id) ?? [],
          signed: false,
          files,
          totalAdditions: files.reduce((s, f) => s + f.additions, 0),
          totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
        };
      });

      const activeMr = glMrs[0];
      const fullName = meta.path_with_namespace || remote.fullPath;
      const headSha = commits[0]?.sha ?? glBranches[0]?.commit.id ?? '';

      return {
        id: `gl:${remote.host}/${fullName}`,
        org: meta.namespace?.full_path || meta.namespace?.path || remote.owner,
        name: meta.name || remote.repo,
        fullName,
        defaultBranch,
        headBranch: defaultBranch,
        headSha,
        license: meta.license?.name || meta.license?.key || 'Open Source',
        dirtyCount: 0,
        workingTree: [],
        branches,
        commits,
        pr: activeMr
          ? {
              number: activeMr.iid,
              title: activeMr.title,
              baseRef: activeMr.target_branch,
              headRef: activeMr.source_branch,
              author: activeMr.author?.username || activeMr.author?.name || 'contributor',
              summary: activeMr.description?.slice(0, 280) || 'Live GitLab Merge Request.',
              comments: []
            }
          : {
              number: 0,
              title: `Live branch inspection (${defaultBranch})`,
              baseRef: defaultBranch,
              headRef: defaultBranch,
              author: commits[0]?.author ?? remote.owner,
              summary: `Connected live to ${remote.host}/${fullName} via hypergit GitLab adapter.`,
              comments: []
            }
      };
    },

    async connectOrg(ns: ParsedGitNamespace, token?: string): Promise<RepoSnapshot[]> {
      const headers = buildHeaders(token);
      const encoded = encodeURIComponent(ns.namespace);
      let projects: { path_with_namespace: string }[];
      try {
        projects = await fetchAdapterJson<{ path_with_namespace: string }[]>(
          `${ns.origin}/api/v4/groups/${encoded}/projects?per_page=8&order_by=updated_at`,
          ns.host,
          'gitlab',
          headers
        );
      } catch {
        projects = await fetchAdapterJson<{ path_with_namespace: string }[]>(
          `${ns.origin}/api/v4/users/${encoded}/projects?per_page=8&order_by=updated_at`,
          ns.host,
          'gitlab',
          headers
        );
      }

      if (!Array.isArray(projects) || projects.length === 0) {
        throw new Error(`No public repositories found for "${ns.namespace}" on ${ns.host}.`);
      }

      return Promise.all(
        projects.slice(0, 5).map((p) => {
          const parsed = parseGitRemoteUrl(`${ns.origin}/${p.path_with_namespace}`, {
            providerHint: 'gitlab'
          });
          if (!parsed) {
            throw new Error(`Invalid GitLab project path: ${p.path_with_namespace}`);
          }
          return this.connectRepo(parsed, token);
        })
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Forgejo / Gitea REST API v1 Adapter
// ---------------------------------------------------------------------------

interface ForgejoRepoMeta {
  name: string;
  full_name: string;
  default_branch?: string;
  owner?: { login?: string; username?: string };
}

interface ForgejoBranch {
  name: string;
  commit: { id: string };
}

interface ForgejoCommitItem {
  sha: string;
  parents?: { sha: string }[];
  commit: {
    message: string;
    author?: { name?: string; email?: string; date?: string };
    verification?: { verified?: boolean };
  };
  author?: { login?: string; username?: string } | null;
}

interface ForgejoPull {
  number: number;
  title: string;
  body?: string | null;
  base: { ref: string };
  head: { ref: string };
  user?: { login?: string; username?: string } | null;
}

export function createForgejoAdapter(provider: 'forgejo' | 'gitea' = 'forgejo'): GitHostAdapter {
  const buildHeaders = (token?: string): Record<string, string> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) {
      headers.Authorization = `token ${token}`;
    }
    return headers;
  };

  return {
    provider,

    async connectRepo(remote: ParsedGitRemote, token?: string): Promise<RepoSnapshot> {
      const headers = buildHeaders(token);
      const base = `${remote.origin}/api/v1/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;

      const [meta, fgBranches, fgCommits, fgPulls] = await Promise.all([
        fetchAdapterJson<ForgejoRepoMeta>(base, remote.host, provider, headers),
        fetchAdapterJson<ForgejoBranch[]>(
          `${base}/branches?limit=15`,
          remote.host,
          provider,
          headers
        ),
        fetchAdapterJson<ForgejoCommitItem[]>(
          `${base}/commits?limit=14`,
          remote.host,
          provider,
          headers
        ),
        fetchAdapterJson<ForgejoPull[]>(
          `${base}/pulls?state=open&limit=5`,
          remote.host,
          provider,
          headers
        ).catch(() => [] as ForgejoPull[])
      ]);

      const defaultBranch = meta.default_branch || 'main';
      const branchRefsBySha = new Map<string, string[]>();
      const branches: BranchRef[] = fgBranches.map((b, idx) => {
        const list = branchRefsBySha.get(b.commit.id) ?? [];
        list.push(b.name === defaultBranch ? `HEAD -> ${b.name}` : b.name);
        branchRefsBySha.set(b.commit.id, list);
        return {
          name: b.name,
          sha: b.commit.id,
          isHead: b.name === defaultBranch,
          laneColorIndex: idx % 6
        };
      });

      let headFiles: DiffFile[] = [];
      const headCommit = fgCommits[0];
      if (headCommit) {
        try {
          const diffHeaders: Record<string, string> = { Accept: 'text/plain' };
          if (token) diffHeaders.Authorization = `token ${token}`;
          const rawDiff = await fetchAdapterText(
            `${base}/git/commits/${encodeURIComponent(headCommit.sha)}.diff`,
            remote.host,
            provider,
            diffHeaders
          );
          if (rawDiff.trim()) {
            headFiles = parseUnifiedDiff(rawDiff);
          }
        } catch {
          // Non-fatal if commit diff cannot be fetched
        }
      }

      const commits: CommitNode[] = fgCommits.map((c, idx) => {
        const lines = (c.commit.message || '').split(/\r?\n/);
        const subject = lines[0] || '(no commit message)';
        const body = lines.slice(1).join('\n').trim() || undefined;
        const authorName = c.commit.author?.name || 'Author';
        const authorLogin = c.author?.login || c.author?.username;
        const dateIso = c.commit.author?.date || new Date().toISOString();
        const files = idx === 0 ? headFiles : [];
        return {
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          parents: (c.parents ?? []).map((p) => p.sha),
          author: authorName,
          authorHandle: authorLogin
            ? `@${authorLogin}`
            : `@${authorName.toLowerCase().replace(/\s+/g, '-')}`,
          timestamp: dateIso,
          relativeTime: relativeTimeFromIso(dateIso),
          subject,
          body,
          refs: branchRefsBySha.get(c.sha) ?? [],
          signed: Boolean(c.commit.verification?.verified),
          files,
          totalAdditions: files.reduce((s, f) => s + f.additions, 0),
          totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
        };
      });

      const activePr = fgPulls[0];
      const fullName = meta.full_name || remote.fullPath;
      const headSha = commits[0]?.sha ?? fgBranches[0]?.commit.id ?? '';

      return {
        id: `${provider}:${remote.host}/${fullName}`,
        org: meta.owner?.login || meta.owner?.username || remote.owner,
        name: meta.name || remote.repo,
        fullName,
        defaultBranch,
        headBranch: defaultBranch,
        headSha,
        license: 'Open Source',
        dirtyCount: 0,
        workingTree: [],
        branches,
        commits,
        pr: activePr
          ? {
              number: activePr.number,
              title: activePr.title,
              baseRef: activePr.base.ref,
              headRef: activePr.head.ref,
              author: activePr.user?.login || activePr.user?.username || 'contributor',
              summary: activePr.body?.slice(0, 280) || `Live ${provider} Pull Request.`,
              comments: []
            }
          : {
              number: 0,
              title: `Live branch inspection (${defaultBranch})`,
              baseRef: defaultBranch,
              headRef: defaultBranch,
              author: commits[0]?.author ?? remote.owner,
              summary: `Connected live to ${remote.host}/${fullName} via hypergit ${provider} adapter.`,
              comments: []
            }
      };
    },

    async connectOrg(ns: ParsedGitNamespace, token?: string): Promise<RepoSnapshot[]> {
      const headers = buildHeaders(token);
      const encoded = encodeURIComponent(ns.namespace);
      let repos: { full_name: string }[];
      try {
        repos = await fetchAdapterJson<{ full_name: string }[]>(
          `${ns.origin}/api/v1/orgs/${encoded}/repos?limit=8`,
          ns.host,
          provider,
          headers
        );
      } catch {
        repos = await fetchAdapterJson<{ full_name: string }[]>(
          `${ns.origin}/api/v1/users/${encoded}/repos?limit=8`,
          ns.host,
          provider,
          headers
        );
      }

      if (!Array.isArray(repos) || repos.length === 0) {
        throw new Error(`No public repositories found for "${ns.namespace}" on ${ns.host}.`);
      }

      return Promise.all(
        repos.slice(0, 5).map((r) => {
          const parsed = parseGitRemoteUrl(`${ns.origin}/${r.full_name}`, {
            providerHint: provider
          });
          if (!parsed) {
            throw new Error(`Invalid ${provider} repository path: ${r.full_name}`);
          }
          return this.connectRepo(parsed, token);
        })
      );
    }
  };
}
