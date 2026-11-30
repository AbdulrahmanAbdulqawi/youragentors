// Reading GitHub (v3, item 4.1, decision D5): a small client for the REST
// API that only reads. It lists issues by label, failed CI runs (and, for
// item 4.3, a run's failed jobs and steps), and reads a pull request and its
// comments. It sends only GET requests (one function makes every
// request, with the method fixed), with the GitHub token (decision D18) from
// config when one is set. The token goes only into the Authorization header
// of requests to the configured API host; it is never logged or put in an
// error message.
//
// Everything it returns was written by other people: issue and comment text
// is untrusted data. Callers fence it as data and never act on what it says.

/** Pages followed at most for one list. */
export const MAX_PAGES = 5;
/** Items per page asked for. */
export const PER_PAGE = 50;
/** The most characters of one issue or comment body kept. */
export const MAX_BODY_CHARS = 20_000;

/** Owner and repository names as GitHub allows them; anything else is refused before a request. */
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

export class GitHubError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface FailedRun {
  id: number;
  name: string;
  branch: string;
  commit: string;
  event: string;
  url: string;
  createdAt: string;
}

export interface Comment {
  /** "conversation" for a comment on the pull request, "review" for one on a line of its diff. */
  kind: "conversation" | "review";
  author: string;
  body: string;
  /** For a review comment: the file and line it is on. */
  path?: string;
  line?: number;
  url: string;
  createdAt: string;
}

export interface PullRequest {
  number: number;
  title: string;
  /** "open" or "closed" (a merged pull request is closed too). */
  state: string;
  draft: boolean;
  author: string;
  /** The branch the change is on, the commit it is at, and the repository that branch is in ("owner/repo"). */
  headBranch: string;
  headCommit: string;
  headRepo: string;
  /** The branch it goes into. */
  baseBranch: string;
  url: string;
}

/** A job of a CI run that failed, with the steps in it that failed. */
export interface FailedJob {
  name: string;
  steps: string[];
  url: string;
}

export interface GitHubReader {
  issuesWithLabel(owner: string, repo: string, label: string): Promise<Issue[]>;
  failedRuns(owner: string, repo: string, branch?: string): Promise<FailedRun[]>;
  pullRequestComments(owner: string, repo: string, number: number): Promise<Comment[]>;
  pullRequest(owner: string, repo: string, number: number): Promise<PullRequest>;
  failedJobs(owner: string, repo: string, runId: number): Promise<FailedJob[]>;
  /** The repositories the GitHub token can see, newest change first (the Projects page's "From GitHub", 2026-11-29). */
  repositories(): Promise<Repository[]>;
  /**
   * For a person's own token (decision D19, G7): the repositories they gave the Your Agentors App when they installed
   * it, from their installations (GET /user/installations, then each one's repositories), and how many installations
   * there are; none means they have not installed it yet.
   */
  installedRepositories(): Promise<{ installations: number; repositories: Repository[] }>;
  /** A repository's size as GitHub counts it, in KB (GET /repos/{owner}/{repo}): a person's copy is refused when too big. */
  repositorySizeKb(owner: string, repo: string): Promise<number>;
}

export interface Repository {
  /** "owner/name". */
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

type Fetch = (url: string, init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

const body = (text: unknown): string => {
  const s = typeof text === "string" ? text : "";
  return s.length > MAX_BODY_CHARS ? `${s.slice(0, MAX_BODY_CHARS)}\n…(cut at ${MAX_BODY_CHARS} characters)` : s;
};

function checkName(what: string, name: string): string {
  if (!NAME.test(name) || name.includes("..")) throw new GitHubError(`"${name}" is not a GitHub ${what} name.`);
  return name;
}

/** The next page's URL from a Link header, only when it is on the same API host. */
function nextLink(link: string | null, origin: string): string | undefined {
  const next = link?.split(",").find((part) => /rel="next"/.test(part));
  const url = next && /<([^>]+)>/.exec(next)?.[1];
  return url && new URL(url).origin === origin ? url : undefined;
}

/**
 * A read-only GitHub client. `fetchImpl` is for tests; the default is the
 * global fetch. Requests time out after `timeoutMs`.
 */
export function createGitHubReader(
  options: { apiUrl: string; token?: string; fetchImpl?: Fetch; timeoutMs?: number },
): GitHubReader {
  const api = new URL(options.apiUrl);
  const origin = api.origin;
  const doFetch: Fetch = options.fetchImpl ?? ((url, init) => fetch(url, init));

  /** The only way this client talks to GitHub: a GET, to the configured host. */
  async function get(url: string): Promise<{ data: unknown; next?: string }> {
    if (new URL(url).origin !== origin) throw new GitHubError(`Refused a request to ${new URL(url).origin}: only ${origin} is read.`);
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "devcrew",
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let response: Response;
    try {
      response = await doFetch(url, { method: "GET", headers, signal: AbortSignal.timeout(options.timeoutMs ?? 20_000) });
    } catch (error) {
      throw new GitHubError(`GitHub could not be reached: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const path = new URL(url).pathname;
      const why =
        response.status === 401
          ? "the token was refused: check DEVCREW_GITHUB_TOKEN"
          : response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0"
            ? "the rate limit is used up; try again later"
            : response.status === 403 || response.status === 404
              ? `not found or not allowed: ${options.token ? "the token may not have read access to it" : "set DEVCREW_GITHUB_TOKEN for a private repository"}`
              : `GitHub answered ${response.status}`;
      throw new GitHubError(`Reading ${path} failed: ${why}.`, response.status);
    }
    return { data: await response.json(), next: nextLink(response.headers.get("link"), origin) };
  }

  /** Every page of a list, up to MAX_PAGES. `pick` takes the array out of a page. */
  async function list(path: string, query: Record<string, string>, pick: (data: unknown) => unknown[] = (d) => d as unknown[]) {
    const url = new URL(`${api.pathname.replace(/\/+$/, "")}${path}`, origin);
    for (const [k, v] of Object.entries({ ...query, per_page: String(PER_PAGE) })) url.searchParams.set(k, v);
    const items: unknown[] = [];
    let next: string | undefined = url.toString();
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const got = await get(next);
      const found = pick(got.data);
      if (!Array.isArray(found)) throw new GitHubError(`Reading ${path} gave an answer that is not a list.`);
      items.push(...found);
      next = got.next;
    }
    return items as Record<string, unknown>[];
  }

  const repoPath = (owner: string, repo: string) => `/repos/${checkName("owner", owner)}/${checkName("repository", repo)}`;
  const login = (user: unknown) => String((user as { login?: unknown } | null)?.login ?? "unknown");
  const checkNumber = (what: string, n: number) => {
    if (!Number.isSafeInteger(n) || n < 1) throw new GitHubError(`${n} is not a ${what} number.`);
    return n;
  };

  const asRepository = (r: Record<string, unknown>): Repository => ({
    fullName: String(r.full_name ?? ""),
    private: r.private === true,
    defaultBranch: String(r.default_branch ?? "main"),
  });

  return {
    async installedRepositories() {
      if (!options.token) throw new GitHubError("Sign in with GitHub again to list your repositories.");
      const installations = await list("/user/installations", {}, (data) => (data as { installations?: unknown[] } | null)?.installations ?? []);
      const seen = new Map<string, Repository>();
      for (const installation of installations) {
        const id = Number(installation.id);
        if (!Number.isSafeInteger(id) || id < 1) continue;
        const repos = await list(`/user/installations/${id}/repositories`, {}, (data) => (data as { repositories?: unknown[] } | null)?.repositories ?? []);
        for (const r of repos.map(asRepository)) if (/^[\w.-]+\/[\w.-]+$/.test(r.fullName)) seen.set(r.fullName, r);
      }
      return { installations: installations.length, repositories: [...seen.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)) };
    },

    async repositorySizeKb(owner, repo) {
      const { data } = await get(new URL(`${api.pathname.replace(/\/+$/, "")}${repoPath(owner, repo)}`, origin).toString());
      const size = Number((data as { size?: unknown } | null)?.size);
      if (!Number.isFinite(size) || size < 0) throw new GitHubError(`GitHub did not say how big ${owner}/${repo} is.`);
      return size;
    },

    async repositories() {
      if (!options.token) throw new GitHubError("Save the GitHub token on Settings to list your repositories, or paste a public repository's link.");
      const items = await list("/user/repos", { sort: "updated" });
      return items.map((r) => ({
        fullName: String(r.full_name ?? ""),
        private: r.private === true,
        defaultBranch: String(r.default_branch ?? "main"),
      })).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r.fullName));
    },

    async issuesWithLabel(owner, repo, label) {
      if (!label.trim() || label.length > 100) throw new GitHubError("A label is 1 to 100 characters.");
      const items = await list(`${repoPath(owner, repo)}/issues`, { labels: label, state: "open", sort: "created", direction: "asc" });
      return items
        .filter((i) => i.pull_request === undefined) // the issues list includes pull requests
        .map((i) => ({
          number: Number(i.number),
          title: String(i.title ?? ""),
          body: body(i.body),
          labels: ((i.labels as unknown[]) ?? []).map((l) => String((l as { name?: unknown }).name ?? l)),
          author: login(i.user),
          url: String(i.html_url ?? ""),
          createdAt: String(i.created_at ?? ""),
          updatedAt: String(i.updated_at ?? ""),
        }));
    },

    async failedRuns(owner, repo, branch) {
      const query: Record<string, string> = { status: "failure" };
      if (branch !== undefined) query.branch = branch;
      const items = await list(`${repoPath(owner, repo)}/actions/runs`, query, (d) => (d as { workflow_runs?: unknown[] }).workflow_runs ?? []);
      return items.map((r) => ({
        id: Number(r.id),
        name: String(r.name ?? ""),
        branch: String(r.head_branch ?? ""),
        commit: String(r.head_sha ?? ""),
        event: String(r.event ?? ""),
        url: String(r.html_url ?? ""),
        createdAt: String(r.created_at ?? ""),
      }));
    },

    async pullRequestComments(owner, repo, number) {
      if (!Number.isInteger(number) || number < 1) throw new GitHubError(`${number} is not a pull request number.`);
      const base = repoPath(owner, repo);
      const [conversation, review] = await Promise.all([
        list(`${base}/issues/${number}/comments`, {}),
        list(`${base}/pulls/${number}/comments`, {}),
      ]);
      const all: Comment[] = [
        ...conversation.map((c) => ({ kind: "conversation" as const, author: login(c.user), body: body(c.body), url: String(c.html_url ?? ""), createdAt: String(c.created_at ?? "") })),
        ...review.map((c) => ({
          kind: "review" as const,
          author: login(c.user),
          body: body(c.body),
          path: typeof c.path === "string" ? c.path : undefined,
          line: typeof c.line === "number" ? c.line : undefined,
          url: String(c.html_url ?? ""),
          createdAt: String(c.created_at ?? ""),
        })),
      ];
      return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async pullRequest(owner, repo, number) {
      const path = `${repoPath(owner, repo)}/pulls/${checkNumber("pull request", number)}`;
      const { data } = await get(new URL(`${api.pathname.replace(/\/+$/, "")}${path}`, origin).toString());
      const pr = (data ?? {}) as Record<string, unknown>;
      const head = (pr.head ?? {}) as { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
      const base = (pr.base ?? {}) as { ref?: unknown };
      return {
        number: Number(pr.number),
        title: String(pr.title ?? ""),
        state: String(pr.state ?? ""),
        draft: pr.draft === true,
        author: login(pr.user),
        headBranch: String(head.ref ?? ""),
        headCommit: String(head.sha ?? ""),
        // A fork that was deleted has no head repository.
        headRepo: String(head.repo?.full_name ?? ""),
        baseBranch: String(base.ref ?? ""),
        url: String(pr.html_url ?? ""),
      };
    },

    async failedJobs(owner, repo, runId) {
      const path = `${repoPath(owner, repo)}/actions/runs/${checkNumber("CI run", runId)}/jobs`;
      const jobs = await list(path, { filter: "latest" }, (d) => (d as { jobs?: unknown[] }).jobs ?? []);
      return jobs
        .filter((j) => j.conclusion === "failure")
        .map((j) => ({
          name: String(j.name ?? ""),
          steps: ((j.steps as Record<string, unknown>[] | undefined) ?? []).filter((s) => s.conclusion === "failure").map((s) => String(s.name ?? "")),
          url: String(j.html_url ?? ""),
        }));
    },
  };
}

/**
 * The git options that send DEVCREW_GITHUB_TOKEN to github.com for one command (decision D18, 2026-11-30): a header
 * given to that git call only, never in a URL, a repository's settings or a log, with the person's own credential
 * helper switched off so a missing or wrong token fails instead of asking.
 */
export function gitTokenOptions(token: string): string[] {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`, "-c", "credential.helper="];
}

/** What a program said, with the token taken out, as itself and as git's header carries it. */
export function hideToken(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.replaceAll(token, "…").replaceAll(Buffer.from(`x-access-token:${token}`).toString("base64"), "…");
}
