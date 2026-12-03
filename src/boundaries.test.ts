// The hard boundaries in CLAUDE.md, as checks that fail instead of sentences
// that can be missed. Each test reads DevCrew's own source files and keeps a
// list of the only files allowed to do one powerful thing, each with its reason.
//
// The checks read source text, so they can be fooled by code written to hide
// from them; they are there to catch honest mistakes, by people and agents.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** Every folder of DevCrew's own code: the orchestrator, its scripts, the screen, the public homepage. */
const CODE_DIRS = ["src", "scripts", "web", "site"];
const CODE_FILE = /\.(ts|mts|cts|js|mjs|cjs)$/;

interface CodeFile {
  path: string;
  source: string;
}

function codeFiles(): CodeFile[] {
  const root = new URL("../", import.meta.url);
  return CODE_DIRS.flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root), { recursive: true, encoding: "utf8" })
      .filter((name) => CODE_FILE.test(name))
      .map((name) => {
        const path = `${dir}/${name.replaceAll("\\", "/")}`;
        return { path, source: readFileSync(new URL(path, root), "utf8") };
      }),
  );
}

/**
 * Test files are left out of most checks: they build throwaway repositories,
 * and they quote code as text (the diff fixtures contain `process.env.PORT`).
 */
function nonTestFiles(): CodeFile[] {
  return codeFiles().filter((f) => !/\.test\.[a-z]+$/.test(f.path));
}

interface Rule {
  /** What only the listed files may do, as in "may ___". */
  what: string;
  /** Source text that shows a file does it. */
  patterns: RegExp[];
  /** The only files allowed to, each with its reason. */
  allowed: Record<string, string>;
  /** What to do instead, for the failure message. */
  instead: string;
}

function checkRule(files: CodeFile[], rule: Rule): void {
  const does = (f: CodeFile) => rule.patterns.some((pattern) => pattern.test(f.source));

  // Every listed file must exist and still do it, so the list cannot go stale
  // and the test cannot pass by scanning nothing.
  for (const path of Object.keys(rule.allowed)) {
    const file = files.find((f) => f.path === path);
    assert.ok(file && does(file), `${path} is listed as allowed to ${rule.what}, but no longer does: take it off the list`);
  }

  const offenders = files.filter((f) => !(f.path in rule.allowed) && does(f)).map((f) => f.path);
  assert.deepEqual(offenders, [], `Not allowed to ${rule.what}: ${offenders.join(", ")}. ${rule.instead}`);
}

test("only src/agent.ts talks to Claude", () => {
  // Test files are checked too: a test that called Claude would spend money on every `npm test`.
  checkRule(codeFiles(), {
    what: "talk to Claude",
    // Any Anthropic package (the Agent SDK or the plain SDK) or the API's address.
    patterns: [/@anthropic-ai\//, /api\.anthropic\.com/],
    allowed: {
      "src/agent.ts": "the one place that calls Claude: it holds each call to its USD cap turn by turn and gives the model no built-in tools",
    },
    instead: "Pass a ModelRequest to callClaude in src/agent.ts (or take a CallModel as a dependency) instead.",
  });
});

test("only src/config.ts reads settings, apart from the listed exceptions", () => {
  checkRule(nonTestFiles(), {
    what: "read process.env",
    patterns: [
      /\bprocess\s*\.\s*env\b/, // process.env
      /\bprocess\s*\[\s*["'`]env["'`]\s*\]/, // process["env"]
      /\{[^}]*\benv\b[^}]*\}\s*=\s*process\b/, // const { env } = process
      /\bimport\s*\{[^}]*\benv\b[^}]*\}\s*from\s*["'](?:node:)?process["']/, // import { env } from "node:process"
    ],
    allowed: {
      "src/config.ts": "the one place settings are read: they are checked there and secrets are masked",
      "src/agent.ts":
        "copies the environment for the Agent SDK's subprocess, removes every CLAUDE* and ANTHROPIC* variable and puts back exactly one credential",
      "scripts/make-review-fixtures.mjs":
        "passes the environment on to git, with fixed commit dates so the fixture repository is the same on every run",
    },
    instead:
      "Add the setting to src/config.ts and pass it in. If a file really must copy the environment for a subprocess, add it to the list with the reason.",
  });
});

test("only the listed files start other programs", () => {
  checkRule(nonTestFiles(), {
    what: "start another program",
    patterns: [
      /["'](?:node:)?child_process["']/,
      /["'](?:node:)?cluster["']/,
      /@anthropic-ai\/claude-agent-sdk/, // the Agent SDK starts the Claude Code program
    ],
    allowed: {
      "src/repo.ts":
        "runs git to read repositories (ls-files, rev-parse, merge-base, diff, ls-tree, cat-file, for-each-ref, branch --show-current); other files reach git through gitRead here",
      "src/agent.ts": "the Agent SDK starts the Claude Code program for each model call",
      "src/proposal.ts":
        "runs git to build an implementer's proposal as a commit in its own scratch repository under the system temp folder; the target repository is only read",
      "src/open-pr.ts":
        "after a person types yes, runs git push (a new devcrew/* branch, or, for a plan's next spec, one more commit on that plan's own devcrew/* branch, only on top of exactly what it was built on, decision D21; never forced, with DEVCREW_GITHUB_TOKEN sent as a header to github.com, decision D18); the draft pull request is opened over GitHub's API (decision D13), see the network rule; for a fix of a devcrew/* pull request (decision D9), into that pull request's branch; see the push and merge rules below",
      "src/pr-branch.ts":
        "decision D9 (v3, item 4.3): runs git to fetch one devcrew/* branch from the target's GitHub origin into DevCrew's own bare copy under .cache/pr-branches/ (init, config, fetch, update-ref there, with DEVCREW_GITHUB_TOKEN as a header when it is set, decision D18, else the person's git sign-in); and decision D11 (2026-11-22): stacks a plan's proposals as commits in its own bare copy under .cache/stacks/ (init, worktree add and remove, apply, commit, update-ref there), so a spec can start from the proposals it builds on; the target repository is only read",
      "src/sandbox.ts":
        "decision D1 (v3): runs git archive and tar to copy a commit into its own temp folder, and docker to run a project's test command there with no network, no env, no root and hard limits; never pulls or builds images",
      "src/practice.ts":
        "Mentor v1 (item M2): runs git (init, add, commit, rev-parse, diff) in a lesson's own copy of the practice project under DevCrew's git-ignored .cache/practice/, or in a throwaway copy under the system temp folder for the teacher's golden set (item M5); never in practice/ itself or any other repository"
      ,
      "src/project-sources.ts":
        "2026-11-29 (asked for by Abdulrahman): runs git only inside DevCrew's own repos folder (config.projects.reposDir): clone a GitHub repository there with the GitHub token (decision D18) and give it local branches, update that copy (fetch, reset to what was fetched), and make an uploaded folder a git project (init, add, commit); and, for the screen on this Windows computer only, PowerShell to show Windows' own folder window; never in a folder read in place",
      "src/implement-golden.ts":
        "runs scripts/make-implement-fixtures.mjs to build the scratch implement-golden repository; implement only reads it",
      "src/conventions-golden.ts":
        "the project's way (W5): runs scripts/make-conventions-fixtures.mjs to build the scratch conventions-golden projects; the index and the rules reader only read them",
      "src/review-golden.ts":
        "runs the fixture script, then switches branches (git checkout) in the scratch repository it built",
      "scripts/make-review-fixtures.mjs":
        "runs git to build the scratch review-golden repository; it refuses any folder not under the system temp folder or named *review-golden*",
      "scripts/make-implement-fixtures.mjs":
        "runs git to build the scratch implement-golden repository; it refuses any folder not under the system temp folder or named *implement-golden*",
      "scripts/make-conventions-fixtures.mjs":
        "the project's way (W5): runs git to build the scratch conventions-golden projects; it refuses any folder not under the system temp folder or named *conventions-golden*",
    },
    instead: "Read a repository through gitRead in src/repo.ts, or add the file to this list with its reason.",
  });
});

test("only the listed files use the network", () => {
  checkRule(nonTestFiles(), {
    what: "use the network",
    patterns: [
      /["'](?:node:)?(?:http|https|http2|net|tls|dgram|dns)["']/,
      /\bfetch\s*\(/,
      /\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b/,
      /["']pg["']/, // Postgres
      /["']@huggingface\/transformers["']/, // downloads the embedding model
      /@anthropic-ai\//, // Claude
    ],
    allowed: {
      "src/agent.ts": "Claude, through the Agent SDK",
      "src/db.ts": "Postgres: the index and the run log",
      "src/embed.ts": "downloads the embedding model from Hugging Face on first use, into the model cache",
      "src/trace.ts": "sends one trace per run to the self-hosted Langfuse, when it is configured",
      "src/web.ts": "serves the local screen on 127.0.0.1",
      "src/github.ts":
        "reads GitHub's REST API (decision D5): GET requests only, to the configured API host, with the GitHub token from config (decision D18); never writes to GitHub: the one write is src/open-pr.ts's",
      "src/open-pr.ts":
        "decisions D13 and D18: GitHub's REST API with DEVCREW_GITHUB_TOKEN from config, to the configured API host only: one GET of the repository to check the token before anything is pushed, and, after a person types yes and the branch is pushed, one POST that opens it as a draft pull request; and, only when the person also ticked it, joins that draft to the GitHub stack of the DevCrew pull request it is built on (decided by Abdulrahman, 2026-11-23): one GET of that one's stack and one POST that makes the stack or adds the draft on top",
      "src/github-sign-in.ts":
        "sign in with GitHub (decision D19): swaps a sign-in code for that person's tokens at github.com/login/oauth/access_token, asks the configured API host who signed in (GET /user), and revokes a token there (DELETE /applications/{client_id}/token); tokens only in a header or the revoke body, never a URL or a log",
      "web/app.js": "the screen's page, talking only to its own local server (src/web.ts)",
      "web/sign-in.js": "the sign-in page, talking only to its own server (src/web.ts): one POST of the typed password to /api/sign-in, and one GET of /auth/github/available to show the GitHub button (decision D19)",
      "scripts/make-review-fixtures.mjs":
        "makes no network call of its own: `fetch(` is only sample code inside the planted injection case",
      "scripts/make-conventions-fixtures.mjs":
        "the project's way (W5): makes no network call of its own: `fetch(` is only text inside the planted AGENTS.md note, which the rules reader must not turn into a rule",
    },
    instead:
      "Go through the module that already holds that connection (db.ts, trace.ts, agent.ts), or add the file to this list with its reason.",
  });
});

test("only the listed files write files", () => {
  const fs = String.raw`["'](?:node:)?fs(?:\/promises)?["']`;
  const writers =
    "writeFile|appendFile|mkdir|mkdtemp|rm|rmdir|unlink|rename|copyFile|cp|symlink|link|truncate|chmod|chown|utimes|createWriteStream|open";
  checkRule(nonTestFiles(), {
    what: "write files",
    patterns: [
      new RegExp(String.raw`import\s*\{[^}]*\b(?:${writers})(?:Sync)?\b[^}]*\}\s*from\s*${fs}`), // import { writeFile } from "node:fs"
      new RegExp(String.raw`import\s+(?:\*\s*as\s+\w+|\w+)(?:\s*,\s*\{[^}]*\})?\s+from\s*${fs}`), // import * as fs: can do anything
      new RegExp(String.raw`\b(?:require|import)\s*\(\s*${fs}`), // require("fs"), import("node:fs")
    ],
    allowed: {
      "src/cli.ts":
        "saves reviews to reviews/ and golden-set results to golden/results/, all in DevCrew's own folder, and a drafted spec or a pr-fix ticket to the new file named by --out (never overwriting one)",
      "src/pr-branch.ts":
        "decision D9 (v3, item 4.3): makes and updates its own bare copies under DevCrew's .cache/pr-branches/ and .cache/stacks/ (the alternates file that borrows the target's objects, a copy of a shallow target's shallow file, a patch file while it is applied); never writes the target repository",
      "src/sandbox.ts":
        "makes, opens up (chmod) and removes its own throwaway copy under the system temp folder for a sandboxed test run, and beside it a folder holding a test box's run script, mounted read-only for that run; never the target folder",
      "src/test-boxes.ts":
        "decision D14 (v5, item E2): makes and removes its own build folder under the system temp folder (DevCrew's Dockerfile and run script, and copies of the suite's dependency files read from git); never the target folder",
      "src/proposals.ts":
        "creates a new folder under DevCrew's own proposals/ (never overwriting one) holding an implement run's result, for the command line and the screen, or a finished lesson's change sent to the Implement page (2026-11-28)",
      "src/job-store.ts":
        "keeps the screen's jobs (drafts, plans with the person's edits and approvals, results) as one JSON file each under DevCrew's git-ignored .cache/jobs/, so a restart loses none of them; never the target folder",
      "src/config.ts":
        "the Settings page saves the spending and confidence limits, and the keys and tokens listed in KEYS (write-only: never read back to the page), to .env (to a temporary file first, then renamed into place)",
      "scripts/set-api-key.mjs": "stores the API key in .env, typed with hidden input",
      "src/project-sources.ts":
        "2026-11-29: writes only inside DevCrew's own repos folder (config.projects.reposDir): an upload's files from the online screen, the copies made from GitHub or uploads, and removing those copies; never a folder read in place",
      "src/practice.ts":
        "Mentor v1 (item M2): copies practice/restaurant/ into a new folder per lesson under DevCrew's git-ignored .cache/practice/ (never overwriting one), and removes those copies after 30 days; for the teacher's golden set (item M5), makes, fills and removes a throwaway copy under the system temp folder; never practice/ itself"
      ,
      "src/proposal.ts":
        "creates, fills and removes its own scratch repository (mkdtemp under the system temp folder) to build an implementer's proposal, copying the target's shallow file into it when there is one; never writes the target repository",
      "scripts/make-review-fixtures.mjs":
        "builds the scratch review-golden repository; it refuses any folder not under the system temp folder or named *review-golden*",
      "scripts/make-implement-fixtures.mjs":
        "builds the scratch implement-golden repository; it refuses any folder not under the system temp folder or named *implement-golden*",
      "scripts/make-conventions-fixtures.mjs":
        "the project's way (W5): builds the scratch conventions-golden projects; it refuses any folder not under the system temp folder or named *conventions-golden*",
    },
    instead:
      "DevCrew writes only its own files (reviews, results, settings), never a repository it reads. Return the text to src/cli.ts to save, or add the file to this list with its reason.",
  });
});

test("only src/test-boxes.ts builds Docker images, and nothing starts a container with a network (decisions D1 and D14)", () => {
  checkRule(nonTestFiles(), {
    what: "build a Docker image or start a container with a network",
    patterns: [
      /\[\s*["'`]build["'`]/, // docker build
      /["'`]--network["'`]\s*,\s*["'`](?!none["'`])/, // docker run --network <anything but none>
      /["'`]--network=(?!none)/,
    ],
    allowed: {
      "src/test-boxes.ts":
        "decision D14 (v5, item E2): builds one test box per suite found on a scan, from DevCrew's own recipe, with only the suite's dependency files in the build folder; the build is the one step with the internet on (it downloads the packages); no build argument, secret or DevCrew setting goes in; and (v5, E4) DevCrew's throwaway-database image, the official postgres:<n>-alpine with nothing added. It also fills a Node box's packages volume by starting the box once with --network none (Docker copies the box's own /node_modules; nothing is downloaded). Test runs keep D1's --network none (src/sandbox.ts)",
      "src/sandbox.ts":
        "v5 item E4 (asked for by Abdulrahman, 2026-11-22): a test run whose tests need Postgres on localhost shares the network of its own throwaway database container (--network container:<it>), which itself has --network none: the tests reach only that database on localhost, never the internet; the database is removed after the run",
    },
    instead: "Test runs go through src/sandbox.ts with --network none. A new image or a network for a container is a new power: add the file here with its reason.",
  });
});

test("only src/open-pr.ts pushes to a target or opens a pull request", () => {
  checkRule(nonTestFiles(), {
    what: "push or open a pull request",
    patterns: [
      /["'`]push["'`]\s*,/, // git push as an argument list
      /["'`]pr["'`]\s*,\s*["'`]create["'`]/, // gh pr create
      /\/pulls["'`]/, // the REST API's create endpoint, POST /repos/{owner}/{repo}/pulls (decision D13)
      /\bcreatePullRequest\b/, // the GraphQL mutation
      /\}\/stacks\b/, // GitHub stacks: POST /repos/{owner}/{repo}/stacks and .../stacks/{n}/add (2026-11-23)
    ],
    allowed: {
      "src/open-pr.ts":
        "the one write to a target (CLAUDE.md, suggest-only): a new devcrew/* branch and a draft pull request, or one more commit on its plan's own devcrew/* branch (decision D21), only after the person types yes; joined to the GitHub stack of the pull request it is built on only when the person ticked that too (2026-11-23)",
    },
    instead: "Go through open-pr: it refuses anything not ready, any existing branch but its plan's own, and asks first.",
  });
});

test("one GitHub token for everything, and it reaches git only as a header from gitTokenOptions (decision D18)", () => {
  const files = nonTestFiles();
  const calls = files.flatMap((f) => [...f.source.matchAll(/gitHubPullRequests\(\{([^}]*)\}/g)].map((m) => ({ path: f.path, args: m[1]! })));
  assert.ok(calls.length >= 2, "the screen and the command line both open pull requests through gitHubPullRequests");
  for (const call of calls) {
    // The screen gives the token gitHubFor chose (D19, G7): the owner's DEVCREW_GITHUB_TOKEN, or a person's own.
    if (call.path === "src/web.ts") assert.match(call.args, /\btoken\s*\}?$/, "src/web.ts gives gitHubPullRequests the token gitHubFor chose");
    else assert.match(call.args, /\btoken:\s*config\.github\.token\b/, `${call.path} must give gitHubPullRequests config.github.token`);
  }
  // On the screen (decision D19, G7): DEVCREW_GITHUB_TOKEN is read in one place, gitHubFor, for the owner's work only,
  // and every GitHub client and branch fetch is made there, so a person's work can never be handed the owner's token.
  const web = files.find((f) => f.path === "src/web.ts")!.source;
  assert.equal([...web.matchAll(/config\.github\.token\b/g)].length, 1, "src/web.ts reads config.github.token only in gitHubFor");
  assert.match(web, /if \(who\.kind === "owner"\) \{\s*token = config\.github\.token;/, "and only for the owner's work");
  for (const [made, what] of [
    [/createGitHubReader\(/g, "createGitHubReader"],
    [/gitHubPullRequests\(/g, "gitHubPullRequests"],
    [/deps\.github\b/g, "deps.github"],
    [/deps\.pullRequests\b/g, "deps.pullRequests"],
  ] as const) {
    assert.equal([...web.matchAll(made)].length, 1, `src/web.ts uses ${what} only in gitHubFor`);
  }
  const fetches = [...web.matchAll(/fetchPrBranch\(([^)]*)\)/g)].map((m) => m[1]!.trim());
  assert.ok(fetches.length >= 1, "the screen fetches DevCrew's pull request branches");
  for (const args of fetches) assert.match(args, /,\s*gh\.prBranches$/, `src/web.ts fetches a branch only with gitHubFor's options: fetchPrBranch(${args})`);
  for (const f of files) assert.doesNotMatch(f.source, /prToken|DEVCREW_GITHUB_PR_TOKEN/, `${f.path}: there is no second GitHub token any more`);
  // The token goes to git as a header for one command, built in one place: never in a URL or a repository's settings.
  const headers = files.filter((f) => /extraheader/i.test(f.source)).map((f) => f.path);
  assert.deepEqual(headers, ["src/github.ts"], "only gitTokenOptions in src/github.ts builds git's token header");
  for (const f of files) assert.doesNotMatch(f.source, /https:\/\/[^"'`\s]*\$\{[^}]*token[^}]*\}@/i, `${f.path}: a token in a URL`);
});

test("only src/people.ts opens people's GitHub tokens, with a key no other file handles (decision D19)", () => {
  const files = nonTestFiles();
  checkRule(files, {
    what: "read or write people's sealed GitHub tokens",
    patterns: [/_token_sealed\b/],
    allowed: {
      "src/people.ts": "seals and opens people's GitHub tokens: the one place they are read or written",
      "src/db.ts": "creates the people table's columns; it never reads them",
    },
    instead: "Use saveTokens, readTokens or forgetTokens in src/people.ts.",
  });
  checkRule(files, {
    what: "handle the key that seals people's GitHub tokens",
    patterns: [/\btokenKey\b/, /DEVCREW_TOKEN_KEY/],
    allowed: {
      "src/config.ts": "reads DEVCREW_TOKEN_KEY from the environment, checks it and never prints it",
      "src/people.ts": "seals and opens people's tokens with it",
    },
    instead: "Pass config.githubApp to src/people.ts as it is; never read, copy or log the key anywhere else.",
  });
  checkRule(files, {
    what: "decrypt anything",
    patterns: [/createDecipher/],
    allowed: { "src/people.ts": "opens people's sealed GitHub tokens, for the person and column each was sealed for" },
    instead: "Open people's tokens only through readTokens in src/people.ts.",
  });
});

test("every model call the screen makes for someone spends their money: the CallModel it was given is used in one place (decision D19, G6)", () => {
  const web = codeFiles().find((f) => f.path === "src/web.ts")!.source;
  const raw = [...web.matchAll(/deps\.callModel(?!For)\b/g)].length;
  assert.equal(raw, 1, "src/web.ts uses deps.callModel only to make the money keeper (createPersonMoney); every model call asks money.callModelFor");
  assert.match(web, /createPersonMoney\(\{ db, config: \(\) => config, callModel: deps\.callModel \}\)/);
  const learn = codeFiles().find((f) => f.path === "src/learn-api.ts")!.source;
  assert.doesNotMatch(learn, /deps\.callModel(?!For)\b/, "src/learn-api.ts takes callModelFor, by the lesson's owner");
  assert.match(learn, /deps\.callModelFor\(stored\.owner \?\? "owner"\)/);
});

test("every route of the screen says whose it is, right after its address (decision D19, G5)", () => {
  for (const file of ["src/web.ts", "src/learn-api.ts"]) {
    const source = codeFiles().find((f) => f.path === file)!.source;
    const routes = [...source.matchAll(/^\s+pattern: \/\^\\\/api\\\//gm)].length;
    const said = [...source.matchAll(/^\s+pattern: \/\^\\\/api\\\/.*\/,\r?\n\s+whose: "(?:owner-only|theirs)",/gm)].length;
    assert.ok(routes >= 10, `${file}: the routes were found`);
    assert.equal(said, routes, `${file}: ${routes - said} route(s) do not say whose they are: add whose: "owner-only" or "theirs" after the pattern`);
  }
});

test("only src/pr-branch.ts fetches commits from a remote, and only into DevCrew's own copy", () => {
  // Fetching into a target would write to it. Decision D9 allows one fetch: a devcrew/* branch into DevCrew's own folder.
  checkRule(nonTestFiles(), {
    what: "fetch or pull from a remote",
    patterns: [
      /["'`](?:fetch|pull)["'`]\s*,/, // git fetch, git pull as an argument list
    ],
    allowed: {
      "src/pr-branch.ts":
        "decision D9 (v3, item 4.3): fetches one devcrew/* branch from the target's GitHub origin into DevCrew's own copy under .cache/pr-branches/, never into the target",
      "src/project-sources.ts":
        "2026-11-29: Refresh on a project copied from GitHub fetches its branch into that copy, which lives in DevCrew's own repos folder; never a project read in place",
    },
    instead: "Read the target as it is (gitRead). A devcrew/* pull request's branch is read through fetchPrBranch and repoForBase in src/pr-branch.ts.",
  });
});

test("nothing merges, force-pushes or marks a pull request ready", () => {
  // No file may, open-pr included: merging stays with a person on GitHub.
  checkRule(nonTestFiles(), {
    what: "merge, force-push or mark a pull request ready",
    patterns: [
      /["'`]pr["'`]\s*,\s*["'`](?:merge|ready)["'`]/, // gh pr merge, gh pr ready
      /["'`]merge["'`]\s*,/, // git merge as an argument list
      /["'`]--force(?:-with-lease|-if-includes)?["'`]/, // git push --force
      /["'`]\+(?:refs\/|\$\{[^}]*\}:)/, // git push +<ref>:<ref>, a forced update
      /\/pulls\/[^"'`]*\/merge/, // the REST API's merge endpoint
      /\b(?:mergePullRequest|markPullRequestReadyForReview|enablePullRequestAutoMerge)\b/, // the same through GraphQL
      /\bdraft\s*["'`]?\s*:\s*false\b/, // a pull request that is not a draft
    ],
    allowed: {},
    instead: "DevCrew is suggest-only and never merges (CLAUDE.md). A person merges on GitHub.",
  });
});
