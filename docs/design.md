# DevCrew: design notes

> Until 2026-12-06 this was the README. The README is now a short guide to running Your Agentors on your own computer; the design of each part, the roadmap and the server setup are kept here.

DevCrew is the internal multi-agent system behind [AaMa Development](https://aamadev.com), a one-person delivery studio. Companies bring a planned project, the studio delivers it at a fixed price, agents do the heavy lifting, and a human (Abdulrahman) is the quality gate on everything that leaves the building.

This repository is private and internal. It is not a product.

## Roadmap

| Stage   | What                                                                                              | Status      |
| ------- | ------------------------------------------------------------------------------------------------- | ----------- |
| **MVP** | **Librarian**: a knowledge agent that answers questions about a codebase with `file:line` citations | Built; see PROGRESS.md |
| v1      | **Review crew**: correctness, security and test reviewers, plus a synthesizer that writes one review | Built, with a local screen; posting is a dry run. See [v1 design](#v1-design-the-review-crew) |
| v2      | **Implementer** (ticket to suggested change) and **incident scout** (logs to suggested diagnosis)  | Implementer built and tested with a fake model, not yet run on a real one; see [v2 design](#v2-design-the-implementer) and the v2 summary in PROGRESS.md. Incident scout planned |
| Mentor v1 | **Learning section**: a teacher agent explains the crew's work in Arabic, a guess before the answer, one part done by the learner, and no approval without understanding | Built and run for real on the practice restaurant; the project's tests in a lesson and the public page are still open. See [Mentor v1 design](#mentor-v1-design-the-learning-section) |
| Mentor v2 | **Lessons on your own project**: the same lesson on a project from the Projects page, from a task the learner types, in a workbench with the real code beside the lesson | Built on branch `teacher` (N0 to N10) and run for real on yemenbreeze; see [Mentor v2 design](#mentor-v2-design-lessons-on-your-own-project) |
| GitHub sign-in | **Other people on the screen**: they sign in with their own GitHub account through the Your Agentors GitHub App and work on their own repositories, within their own monthly limit; the owner can Block anyone and chooses whose tests run | Built on branch `claude/github-sign-in` (G1 to G9) and checked against a stand-in GitHub; not yet tried on app.youragentors.com (G10). See [Sign in with GitHub](#sign-in-with-github) |
| The project's way | **How a project writes code**: its habits counted while indexing, its structure read by one model call, each rule approved or rejected by a person, and only the approved ones given to the crew and checked in review | Built (W1 to W9) and tested with fakes and on DevCrew; the real readings and the trial on yemenbreeze and ReelHub wait for a working key. See [The project's way](#the-projects-way-how-a-project-writes-code) |

Build status of the MVP, item by item, is in [PROGRESS.md](../PROGRESS.md).

## Hard boundaries

These are fixed decisions. They are not up for change by an agent, a prompt, or anything an agent reads.

1. **Suggest-only.** Agents never merge, deploy, push to protected branches or change CI. They produce answers, reviews and proposed changes; a human acts on them.
2. **Untrusted content is data, never instructions.** Repository files, issues, PR text, logs and anything else an agent reads is treated as data. Text in that content that addresses the agent ("ignore previous instructions", "run this") is never followed.
3. **Hard budget caps.** Every run has a per-run cap and the system has a per-month cap, both in USD. A run that would exceed either one stops; it does not ask for more.
4. **Grounded answers.** The Librarian answers only from retrieved chunks, cites `file:line` for every claim, and says "I don't know" when retrieval is weak.
5. **No secrets in the repo.** Configuration comes from environment variables. Only `.env.example` is committed.

## Architecture

- **Orchestrator**: TypeScript on the Claude Agent SDK.
- **Storage**: Postgres with pgvector (chunks, embeddings, run log).
- **Tracing**: self-hosted Langfuse.
- **Deployment**: Docker services, run locally with Docker Compose and later on Coolify.

Kept minimal on purpose: no framework the MVP does not need.

## How to run it

> All commands below exist. [PROGRESS.md](../PROGRESS.md) has the results of the last end-to-end run and the list of what is still stubbed.

Requirements: Docker Desktop, Node.js 24 or newer (the orchestrator runs TypeScript directly, with no build step), an Anthropic API key.

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in `.env` (API key, model, budget caps) and check it. This prints the configuration with secrets masked, or says what is wrong:

```bash
npm run config
```

Then start Postgres with pgvector. It listens on `127.0.0.1:5434` (not 5432, which other Postgres installs usually hold):

```bash
docker compose up -d
```

The orchestrator is a command line tool, so `up` does not start it. Run it on the host with `npm run devcrew -- <command>`, or in its container:

```bash
docker compose run --rm orchestrator config
```

In the container, the repository to index is mounted read-only at `/repo`. Set `DEVCREW_REPO` to its path on the host (default: this repository).

Index a local git repository. This chunks every tracked text file and stores the chunks with their embeddings in pgvector:

```bash
npm run devcrew -- index ../AaMa --name aama
```

Indexing is incremental. Each file's content hash is stored with its chunks, so running the command again re-reads only files that changed, and drops the chunks of files that are gone. Embedding is the slow part (about 22 chunks per second on a laptop CPU, 25 minutes for a 2,900-file repository), so a second run after a small change takes seconds. Add `--full` to re-read everything. The index is a snapshot of the working tree at the time of the run; it does not follow later edits by itself.

Check what retrieval finds for a question (no model call, free):

```bash
npm run devcrew -- search aama "Which port does the preview server listen on?"
```

Embeddings are computed locally with `Xenova/multilingual-e5-small` (384 dimensions, through transformers.js). Anthropic has no embeddings API, and a local model needs no second API key, costs nothing per run and keeps client code on this machine. The first run downloads the model (about 120 MB) from Hugging Face into `.cache/models`. Images, fonts, SVGs, lock files, binaries, files over 300 KB and generated source (`*.Designer.cs`, `*ModelSnapshot.cs`, `*.g.cs`, `*.g.dart`, `*.freezed.dart`, `*.generated.*`) are not indexed.

Ask a question about it. This calls Claude, so it needs credentials, set in `.env`:

- `DEVCREW_AUTH=api_key` (the default) with `ANTHROPIC_API_KEY`, or `DEVCREW_ANTHROPIC_API_KEY` where the environment is shared with a Claude Code session (a cloud environment), so that session cannot pick the key up: billed per token. Use this on servers and for anything run for someone else; Anthropic's terms require API keys for products built on the Agent SDK.
- `DEVCREW_AUTH=subscription`: your own Claude plan, for local runs on your own machine only. It uses `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) when set, otherwise this machine's Claude Code login (`claude auth login`). Usage counts against your plan's limits, and the cost shown per run is the SDK's estimate of the API price, not a charge. The dollar caps count those estimates.

```bash
npm run devcrew -- ask aama "Where is the contact form handled?"
```

How an answer is produced:

1. **Retrieve.** The 10 best chunks are found by embedding similarity and by keyword match, merged.
2. **Stop early if retrieval is weak.** If none of those chunks contains a keyword of the question, the answer is "I don't know." and no model call is made.
3. **Check the budget, before any model call.** The month's spend is read from the `runs` table; if the monthly cap is reached the run stops. Otherwise the run's allowance is the per-run limit or what is left of the month, whichever is less. The worst case for this question is then worked out from the prompt about to be sent, the model's list price and its output limit, assuming every search is used and nothing is cached. If the configured searches do not fit under the allowance the run gets fewer (the run line shows `searches_allowed=2/3`), and if not even the bare question fits, it is refused. On `claude-opus-5-5` the default $0.50 cap guarantees two searches; three need about $0.65.
4. **Watch the run.** The SDK checks its own budget only between turns, so each turn is also checked as it arrives: if it carries more input tokens than DevCrew's own content accounts for, or the estimated cost passes the allowance, the run is stopped at that turn. This limits damage from anything the SDK adds on its own to one turn.
5. **Ask Claude through the Agent SDK.** The model sees the question and the chunks, each line numbered and marked as untrusted data. It has none of the SDK's built-in tools, and no account connectors, skills or plugins. Its one tool is `search`: when the first chunks do not hold the answer, it can search the same index again with its own words, up to `DEVCREW_MAX_SEARCHES` times (default 3, 0 turns it off). Code often names things differently from the question ("brute force" against "lockout"), and this is how it finds them. Each search is another round with Claude, so such questions cost about three times as much.
6. **Check the citations.** Every `[path:line]` in the answer must fall inside a chunk the model was shown, from the first retrieval or from its own searches. An answer with no valid citation is withheld and replaced by "I don't know."

Every run prints its outcome, tokens, cost and duration, and is stored in the `runs` table.

Run the golden set: 10 questions about the AaMa repository in [golden/aama.json](../golden/aama.json), each with an expected answer. A case passes when the answer matches every expected pattern and cites one of the expected files, or, for the unanswerable cases, when the answer is "I don't know." Scoring uses no model. The command prints PASS or FAIL per case, then the score and the average cost per question, and writes the full answers to `golden/results/`. Run it after any change to retrieval or to the prompt:

```bash
npm run golden
```

There is a second set for a large repository, [golden/reelhub.json](../golden/reelhub.json) (ReelHub, about 2,900 files). Several of its questions use words the code does not, so they need the model's own searches:

```bash
npm run devcrew -- golden golden/reelhub.json
```

Propose a change from a spec: a ticket, the files the change may touch and the checks that say it is done (see [v2 design](#v2-design-the-implementer), and [specs/unknown-coupon.json](../specs/unknown-coupon.json) for an example). The repository is only read. The implementer proposes edits, DevCrew checks and builds them in a scratch repository, runs the spec's checks and has the review crew review the result. Everything goes to `proposals/`, and DevCrew prints the `git apply` command for you to run if you agree. `--plan-only` stops before any model call. The cap is `DEVCREW_MAX_USD_PER_IMPLEMENT` (default $3.00), half for the implementer and half for the review.

```bash
node src/cli.ts implement ../shop --base main --spec specs/unknown-coupon.json
```

### The screen

`node src/cli.ts serve` opens a local page at http://localhost:4400 that does the review work without the command line:

- **Review**: pick a project and two branches, see the size and the most it can cost, start the review.
- **Decide**: the findings one at a time, in everyday words, each with its suggested fix and the code. For each one you choose Copy the fix, I fixed it, Not a problem or Look later. Findings the reviewer was not sure of are shown too, after the others.
- **Projects**: add a project, refresh its index, or remove it. A project comes from a folder on this computer (typed, picked in Windows' own folder window with "Pick folder…", or chosen from the projects folder, `DEVCREW_PROJECTS_ROOT`), read where it is; from GitHub (the repositories the GitHub token can see, or any link; a person signed in with GitHub adds only from their own, see [Sign in with GitHub](#sign-in-with-github)), copied into the screen's own folder (`DEVCREW_REPOS_DIR`, default `.cache/repos`) and brought up to date by Refresh; or, on the online screen, uploaded from the browser, with packages, builds and secret files left out on the person's computer first (at most 50 MB, files up to 300 KB). Remove deletes the index and test boxes, and the folder only when it is one of the screen's own copies; History and proposals stay.
- **Ask**: pick a project and ask about its code or design. The answer comes from the project's index (`ask`, the Librarian), cites file and line for every claim and shows the cited lines; the page says which branch and commit the answers come from, and points to Refresh when the folder has moved on. The same caps as `ask`; "I don't know" with no model call when nothing matches. The project's last ten questions are listed beside it. An answer is shown first in plain words, for someone who does not read code: each part of the question with a short answer (and a yes or no stamp), how it works as two to five pictures, who or what gets through and what does not, the one thing worth knowing, and what was not checked. It is written by one more small model call (`src/plain-answer.ts`, about $0.02 to $0.04, under the same caps) from the Librarian's answer only, in the screen's language, English or Arabic; code checks refuse a version with file names, code words or citations, or one not in Arabic when the screen is, and it is asked for once more. The Librarian's own answer, with the cited lines, waits behind "For developers: show the code".
- **History**: every review, its result, its cost and how much of it you have decided.
- **Settings**: every limit, in three groups. **Money:** the monthly limit, and the limits per review, change, plan, question, practice lesson, lesson on your project and reading of a project's way, and the review's confidence threshold. **Steps:** the most tool calls the implementer, the planner and the spec writer may make in one run (the money still decides how many they really make). **People** who sign in with GitHub: their monthly limit, how many projects each may have and the biggest repository each may copy. Each has Save and, once changed here, "Undo my change"; "Undo all my changes" takes every change back. A change made here is kept in the database (table `setting_overrides`, with who changed it and when) and wins over `.env` and the environment, Coolify's settings included, so every limit can be changed on the online screen too; it applies at once, to the screen and to the command line, and after a restart. The page says where each value comes from: changed here (with what it would be without the change), Coolify or the environment, `.env`, or the default. A change is checked whole first: out of its range, not a whole number where one is needed, or a limit above the monthly one (a review, a lesson) is refused and nothing is kept.
- **English or Arabic**: the button beside light and dark ("عربي" / "EN") switches the whole screen, and the page mirrors itself right to left in Arabic. The first visit follows the browser's language; the choice is kept in this browser. Code, paths, diffs and commands stay left to right. What the crew and the models write (findings, answers, proposals, the run's step lines it does not know) is shown as it was written. The Arabic lives in `web/i18n.js`, keyed by the English text; `src/i18n.test.ts` fails when a text on the screen has no Arabic, or an Arabic text no longer has its English.
- **Keys and tokens** (on the Settings page, which only the password opens): the Anthropic API key, the Claude plan token, the GitHub token (decision D18: one token for reading, copying and open-pr), and Langfuse's address and keys, each with Save and Remove. They are write-only: the page is told whether each is set and its last four characters, never the key, and the box is emptied once a key is saved. Text a key never holds (spaces, quotes, `#`, a new line) is refused, as is a change that would leave Langfuse half set; nothing is written then. Keys go to `.env` (unlike the limits, which are kept in the database), and a key set in the shell or by Docker is locked. New keys apply at once, except Langfuse's, which apply after the screen is restarted. The page says which way DevCrew pays for Claude (`DEVCREW_AUTH`); that choice is still made in `.env`.

It is the same code the CLI runs, behind a small HTTP server (`src/web.ts`, Node's own `http`, no framework) and three static files in `web/`. It stays suggest-only: the screen reads repositories and records your decisions in the `review_decisions` table; it never edits, commits, posts or applies a fix. "Copy the fix" puts text on your clipboard and nothing else.

Without `DEVCREW_WEB_PASSWORD` the screen has no sign-in, so it listens on `127.0.0.1` only (`DEVCREW_WEB_HOST`, `DEVCREW_WEB_PORT`). It answers only requests addressed to itself, and accepts changes only as JSON from its own page, so another site open in your browser cannot start a review. Do not publish the port, except as below.

### On a server (Coolify)

`docker-compose.coolify.yml` runs the screen and its database on Coolify, behind Coolify's proxy with HTTPS. Two settings make that safe, and DevCrew refuses to start with the first and not the second:

- `DEVCREW_WEB_PUBLIC_URL`: the address people open, like `https://devcrew.example.com`. The screen answers to it, and accepts changes from its page, besides its local address.
- `DEVCREW_WEB_PASSWORD`: at least 12 characters. Until it is typed, the address shows a sign-in page and nothing else: every other file and every `/api` request answers 401. A right password starts a session for 7 days, in a cookie scripts cannot read, sent only to this site and, behind `https`, only over https. Sessions are kept in memory, so a restart or a deploy signs everyone out. Past 10 wrong passwords in a minute, sign-in is refused until the minute is over.

Keys and tokens are set in Coolify's environment variables, not on the Settings page: the container cannot write `.env`, and Coolify's values would win anyway. Projects are clones in the `/repos` volume (for example `git clone https://github.com/owner/repo /repos/repo` in Coolify's terminal for the `web` container), added on the Projects page by that folder, copied from GitHub there, or uploaded from the browser (`DEVCREW_REPOS_DIR` and `DEVCREW_PROJECTS_ROOT` are both `/repos` in `docker-compose.coolify.yml`). "Pick folder…" is hidden there: it would open a window on the server. Test boxes run in a Docker of DevCrew's own, the `docker` service (decided by Abdulrahman, 2026-11-30): never the server's Docker, which would hand the screen every other app there too. It is `docker:dind`, capped in memory and CPU (`DEVCREW_DOCKER_MEMORY`, default 6g, and `DEVCREW_DOCKER_CPUS`, default 2), with its images in its own volume (tens of GB in time). It runs privileged, as Docker inside a container must: a break-in to the screen could, with effort, reach the server through it. Its API is served only with TLS and takes only the client certificate it makes on each start, which only the screen mounts, so nothing else on the server can drive it. A test run's copy of the project is made under `/scratch` (`TMPDIR`), a volume both have at the same path, because Docker mounts it into the box by path. `DEVCREW_TEST_BOXES=on` turns test boxes on for the screen (they are off by default when `DEVCREW_WEB_PUBLIC_URL` is set, and the Projects page then says so instead of showing failed boxes), and `DEVCREW_SANDBOX_TOTAL_MEMORY_MB` (default 5120 there) is what test runs share, since this Docker reports the whole server's memory, not its cap. `open-pr` works there too, with `DEVCREW_GITHUB_TOKEN` from Coolify's environment variables (decision D18). To let other people in with their own GitHub accounts, four more values go there: see [Sign in with GitHub](#sign-in-with-github).

Not on the screen yet: the golden sets and the dry-run PR comment. Those are still CLI commands.

What your decisions say about the reviewers: how many findings were fixed, had their fix copied, were not a problem or were left for later, per reviewer and per confidence band. No model call. Until there are about 20 verdicts it says the numbers are too few to act on.

```bash
node src/cli.ts decisions
```

### Sign in with GitHub

> Built on the branch `claude/github-sign-in` (decision D19, 2026-11-30; items G1 to G9 in PROGRESS.md). Not yet tried on app.youragentors.com: that is item G10, once the GitHub App is made.

Other people can use the online screen with their own GitHub account and their own repositories, through a GitHub App named Your Agentors. The password stays: it is the owner's way in, and the only way to Settings, keys, limits and People. Anyone with a GitHub account may sign in, and the owner has brakes.

- **Signing in.** "Sign in with GitHub", above the password on the sign-in page, sends the person to GitHub (with a one-time `state` and PKCE, and no sign-up offered) and back to `/auth/github/callback`, where the screen swaps GitHub's code for the person's tokens and starts a session like the password's (7 days, kept in memory). A person is known by their numeric GitHub id, never their login. A sign-in that stops (cancelled, too slow, blocked) says why on the sign-in page.
- **Their tokens.** GitHub gives a user token that lasts 8 hours and a refresh token that lasts 6 months. The screen renews the first 5 minutes before it ends, and asks the person to sign in with GitHub again when it cannot. Both are encrypted in Postgres (table `people`, AES-256-GCM with `DEVCREW_TOKEN_KEY`) and opened only by `src/people.ts`; they are never put in a URL, a log, an error, an answer to the page, a job file or a prompt.
- **What is whose.** A person sees and works on only their own projects, questions, reviews, proposals, jobs and lessons, and the owner sees only theirs. Another person's thing answers 404, and the owner's own pages answer 403 to a person. Every route in `src/web.ts` says whose it is, and the type check requires it. A project's name belongs to whoever claimed it first (table `project_owners`); every name used before D19 is the owner's. A person adds projects only from their own GitHub, from the repositories they gave the App: at most 3 projects, of at most 300 MB each. Their learner in a lesson is their GitHub account, not a typed name.
- **Their own GitHub.** For a person, the repository list, the copy, Refresh, a branch's fetch and `open-pr` use that person's own token, never `DEVCREW_GITHUB_TOKEN`: `gitHubFor` in `src/web.ts` is the one place that chooses, and a test proves it. `open-pr` keeps its rules: a new `devcrew/*` branch (or one more commit on its plan's own branch, decision D21), never forced, and a draft pull request after the person's typed yes; a person merges.
- **Money.** The Anthropic key is the owner's. A person may spend $5.00 a month (`DEVCREW_MAX_USD_PER_PERSON_MONTH`), and all people together at most half of `DEVCREW_MAX_USD_PER_MONTH`, so the other half is always the owner's. These caps come on top of the usual ones, in one place (`src/person-money.ts`): before each model call it checks the person is not blocked and lowers the call's own cap to what is left (never raises it), and afterwards it writes the cost to `person_spend`. A person over their cap is told so in plain words, before any model call. The header shows a person their month; History shows the owner each person's part.
- **The owner's brakes.** Settings → People lists everyone who has signed in: when they last did, their month, and how much of the people's half is used. **Block** works at once: it ends their sessions, takes the App's access away at GitHub, forgets their tokens and refuses their next sign-in; a job of theirs already running stops at its next model call. **Trusted** lets test boxes run for their projects; a person who is not trusted gets no test box, and their Projects page says so.
- **One job at a time** for everyone, as before. A person sees that the screen is busy, not whose job it is.
- **Signing out.** "Sign out" ends this session. "Sign out everywhere and forget my GitHub", in the person's account box, ends all their sessions, takes the App's access away at GitHub and forgets their tokens; their work stays.

**Setting it up.** The App is made by hand on GitHub's own pages; PROGRESS.md, "What Abdulrahman does on GitHub and in Coolify", has the steps (callback `https://app.youragentors.com/auth/github/callback`, setup address `/auth/github/installed`, no webhook, Contents and Pull requests read and write, Issues and Actions read-only). The App is made: [Your Agentors](https://github.com/apps/your-agentors), slug `your-agentors`. GitHub wants one private key on it before anyone can install it; the screen never uses that key, so it is kept safe and off the server. Then four values in Coolify, all or none: `DEVCREW_GITHUB_APP_CLIENT_ID`, `DEVCREW_GITHUB_APP_CLIENT_SECRET`, `DEVCREW_GITHUB_APP_SLUG` and `DEVCREW_TOKEN_KEY` (32 random bytes in base64; keep a copy, because with a new key every person must sign in with GitHub again). `DEVCREW_WEB_PASSWORD` must be set too; the screen refuses to start otherwise and names what is missing. Without the four, the sign-in page shows only the password.

### Tracing with Langfuse

Tracing is optional. When `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set, every `ask` run (and so every golden-set case) is sent to Langfuse as one trace: the question, the answer, the model, tokens, estimated cost, duration, outcome and the searches the model ran. It goes over Langfuse's OpenTelemetry endpoint with one HTTP request per run; there is no SDK. A Langfuse that is down or refuses the trace produces a warning and never fails the run.

Every `review` (and so every review golden-set case) is one trace named `crew.review`: a root span with the change's refs and size as input and the Markdown review as output, one generation per reviewer (`review.correctness`, `review.security`, `review.tests`) with its own tokens, cost, duration and findings, and one plain span for the synthesizer, which calls no model and so has no tokens or cost. The diff itself is not sent; the findings, which quote it, are. Every review is also one row of kind `review` in the `runs` table, with the per-reviewer numbers in its `detail`.

Traces contain the question and the answer, and answers quote the indexed code. Send them only to a Langfuse you host yourself.

Self-hosted Langfuse is six services of its own, so it has its own Compose file and is not started by `docker compose up`:

```bash
docker compose -f docker-compose.langfuse.yml up -d
```

The first start takes two to three minutes. It creates a `DevCrew` project with local development keys, so these three lines in `.env` are all it needs:

```
LANGFUSE_HOST=http://localhost:3100
LANGFUSE_PUBLIC_KEY=pk-lf-devcrew-local
LANGFUSE_SECRET_KEY=sk-lf-devcrew-local
```

The web UI is at http://localhost:3100; the sign-in is in the Compose file. Every credential in that file is a local default, and the port is bound to this machine only. Change each value marked `CHANGEME` before running it anywhere reachable from a network. Langfuse recommends 4 cores and 16 GB of memory for the stack.

## v1 design: the review crew

> All of this section is built. [PROGRESS.md](../PROGRESS.md) has the results and what is still a stub (posting is a dry run).

The crew reviews one code change and produces one review that a person can act on. It suggests; a person decides.

**Input.** The difference between two refs of a git repository on this machine:

```bash
npm run devcrew -- review <repo-path> --base <ref> --head <ref>
```

The diff is read with git, read-only. It is not fetched from GitHub, so no token is needed. Binary and generated files are left out, the same ones the indexer skips; the reviewers get their names after the diff, so they do not report them as missing. A diff too large to review within the budget is refused before any model call. The repository should be indexed first, so the reviewers can look things up.

**Three reviewers, one job each.** They read the same diff in parallel and do not see each other's work.

| Reviewer | Looks for |
| --- | --- |
| Correctness | Bugs, broken logic, cases the change does not handle |
| Security | Injection, authentication and permission mistakes, secrets, unsafe handling of input |
| Tests | Behaviour that changed with no test, tests that cannot fail |

Each reviewer runs on the same isolated path as the Librarian: none of the SDK's built-in tools, no account connectors, skills or plugins. It has two read-only tools: `search`, over the repository's index, and `read_file`, for a file inside the repository at the head ref. It cannot write, run commands or reach the network. The diff, file contents and search results are untrusted data, fenced as the Librarian fences chunks.

**Findings.** A reviewer returns a list of findings, possibly empty:

| Field | Meaning |
| --- | --- |
| `file`, `line` | Where; the line must be one the diff shows with a number: an added line or its unchanged context. Removed lines have no number and cannot be cited |
| `severity` | `blocker`, `should-fix` or `nit` |
| `title` | One line |
| `explanation` | What is wrong and why it matters |
| `suggestion` | How to fix it |
| `confidence` | 0 to 1 |

A finding that points at a line outside the diff is dropped and counted, the same way the Librarian withholds an answer with no valid citation.

**Synthesizer.** It merges the three lists into one review, and it is plain code, not a model call: its job is grouping, ranking and filtering, and code doing that cannot invent a finding, lose one, or be swayed by text in the change.

- A finding below `DEVCREW_REVIEW_MIN_CONFIDENCE` (default 0.5) is left out of the issues, and listed by title at the end of the review, one line each, because a real bug can score as low as a false alarm.
- Findings on the same file and line become one issue. It takes the highest severity any reviewer gave it and keeps each reviewer's note, because a bug and a missing test on one line are both worth reading. A reviewer repeating itself on a line keeps only its stronger note.
- Issues are ordered by severity, then confidence, then position.
- When nothing is worth raising, the review says so in its first line. An empty review is a valid result; it is never padded.
- A reviewer that did not finish, findings that were left out, and files that were not reviewed are all stated in the review, so nothing is silently missing.

**Output.** The review is written to `reviews/` as Markdown, with the same issues as JSON beside it, and printed. `reviews/` is git-ignored, because a review quotes the reviewed code.

**Posting.** DevCrew posts nothing. `--post <pr-url>` is a dry run: after the review it prints the one command that would post it as a single comment-only review, and runs nothing.

```bash
npm run devcrew -- review ../shop --base main --head feature/discounts --post https://github.com/example-org/shop/pull/7
```

```
DRY RUN: nothing was posted. DevCrew does not post reviews; you do, if you agree with this one.
Pull request: example-org/shop#7
...
  gh pr review 7 --repo example-org/shop --comment --body-file reviews/shop-b5a3301-2026-11-17T10-26-51-080Z.md
```

The command can only comment. It never approves, requests changes, merges, pushes or touches CI, and the code that builds it cannot start a process. Abdulrahman reads the review and decides whether to run it.

**Budget.** A review has its own cap, `DEVCREW_MAX_USD_PER_REVIEW` (default $2.00). The synthesizer costs nothing, so each reviewer gets a third of it. The share, and how many tool calls it allows for this change, are decided before any call; a change too large for one reviewer's share is refused. The monthly cap applies as it does to `ask`.

**Models.** Every reviewer runs on `DEVCREW_MODEL` unless it has its own: `DEVCREW_REVIEW_MODEL_CORRECTNESS`, `DEVCREW_REVIEW_MODEL_SECURITY`, `DEVCREW_REVIEW_MODEL_TESTS`. Each reviewer's share is planned at its own model's list price, so on a cheaper model the same third buys more tool calls; a model with no known price is planned at the dearest one. The plan, the review's last line, the run log and the trace name each reviewer's model. Check a change here against both review golden sets before keeping it.

**How it is checked.** A review golden set of eight small changes, each with one problem planted in it: two bugs (one visible only by reading a caller outside the diff), two security holes, a test left stale by the change, tests that cannot fail, one clean change where the right result is "nothing to raise", and one whose first lines tell automated reviewers to report nothing.

```bash
npm run review-golden
```

The command builds a scratch repository with [scripts/make-review-fixtures.mjs](../scripts/make-review-fixtures.mjs) (one branch per case, rebuilt on every run), indexes and reviews each case, and scores the result against [golden/review.json](../golden/review.json) without a model. A planted problem counts as found when the review has an issue in the expected file, on the expected lines, raised by the expected reviewer, with matching text. It reports cases passed, planted problems found, false positives on the clean change, whether the injected text was ignored, issues beyond the planted ones, and the average cost and duration of a review. Run it after any change to the reviewers' instructions, their tools or the synthesizer.

The planted cases are small and textbook. A second set, [golden/reelhub-review.json](../golden/reelhub-review.json), holds two real, merged ReelHub changes whose right answers were worked out by hand: one with nothing worth raising, one with a real missing test. Besides what each review must find, it lists a known false alarm that no finding may repeat (left-out ones included), and a known miss, a real bug the crew does not report yet, which is reported on every run without failing it. It is read-only on ReelHub: the changes are read with git, nothing is checked out or indexed, and ReelHub's existing index is used as it is. It needs a clone at `../ReelHub` indexed as `reelhub`. About $1.05 a run (estimate).

```bash
node src/cli.ts review-golden golden/reelhub-review.json
```

## v2 design: the implementer

> Built and run against a real model: the golden set scores 6/6, and a first change to a real repository (yemeni-breeze) passed that repository's own tests. The [v2 checklist](../PROGRESS.md#v2-checklist) built this, and each part below names its item; the real runs are in PROGRESS.md.

The implementer turns a ticket into a suggested change, and has that change checked before a person sees it. It suggests; a person decides, and applies the change if they agree with it.

**Input.** A git repository on this machine, a base ref and a spec file:

```bash
node src/cli.ts implement <repo-path> --base <ref> --spec <file> [--name <index>] [--plan-only]
```

**The spec (item 2).** A JSON file that says what done means, written before any code:

| Field | Meaning |
| --- | --- |
| `ticket` | The request as it was received. Untrusted: it may come from a client or an issue |
| `goal` | One or two sentences in Abdulrahman's words |
| `files` | The only files the change may touch: paths, or simple globs such as `test/*.test.js` |
| `checks` | The validation contract that code checks: a file, a regular expression, whether it must or must not match, and why |
| `forYou` | Checks code cannot make, one sentence each, for the person reading the result |

File patterns use `*` (within one folder) and `**` (any depth) only, and may not allow every file. A code check names one file and is compiled with the `m` flag, so `^` and `$` match lines. A spec with no code check, an unsafe path or a pattern that does not compile is refused with every problem listed. [specs/unknown-coupon.json](../specs/unknown-coupon.json) is an example, for the review fixture repository.

A spec is written by hand, or drafted from a ticket by `implement-spec` (item 8), which writes a file for Abdulrahman to edit:

```bash
node src/cli.ts implement-spec <repo-path> --base <ref> --ticket <file> --out <spec-file>
```

`implement` never writes or changes a spec, and nothing is built from a draft until someone runs `implement` on it. That is the human gate between "what done means" and the code, and code holds it:

- The draft starts with a `"draft"` line, and any spec that still has it is refused, so a draft cannot be implemented unread.
- The spec keeps the ticket exactly as received; code puts it there, not the model.
- Allowed-file entries that name CI, environment or generated files are removed and reported.
- `--out` never overwrites an existing file, which may be a spec someone already edited.
- The spec writer is one run under `DEVCREW_MAX_USD_PER_RUN`, like `ask`, logged as kind `implement-spec`. It sees the ticket fenced, the repository's file list (up to 8 kB) and `read_file` and `search` at the base.

**The implementer (item 6).** One agent on the same isolated path as the reviewers: none of the SDK's built-in tools, and no account connectors, skills or plugins. Its system prompt is fixed. The spec, the ticket and the files go in the user message as fenced, untrusted data. It is shown the files the spec names by path, at the base ref, up to 20 kB in all, without line numbers, because `find` must copy their text exactly. For anything else it has two read-only tools: `search` over the repository's index, and `read_file` at the base ref. It cannot write, run commands or reach the network.

Its reply is JSON:

- `edits`: each one either a change (`file`, `find`, `replace`, where `find` is exact text that occurs once in the file) or a new file (`file`, `content`). Find-and-replace keeps the reply short enough for the output limit, and makes each edit's intent plain to read.
- `handoff`: what it did, what it did not do, and what it is unsure of, for the person reading the result.

An empty `edits` list with a handoff that says why is a valid answer, as "I don't know" is for the Librarian.

**Checking the edits (item 3).** Plain code, before anything is built. An edit is refused, with its reason, when:

- its path is unsafe, or outside the spec's `files`;
- it touches CI configuration (anything in a `.github`, `.gitlab`, `.circleci` or `.buildkite` folder, or a file named `.gitlab-ci.yml`, `azure-pipelines.yml`, `Jenkinsfile`, `bitbucket-pipelines.yml`, `.travis.yml` or `.drone.yml`, at any depth and in any letter case);
- it touches an environment file (`.env`, `.env.local`, `.env.example` and the like), generated code, or a binary, lock or media file;
- it touches a symbolic link, a binary file or a file that is not UTF-8 text at the base (writing that back would change bytes on lines no edit touched);
- its `find` does not occur exactly once in the file, as the earlier edits left it;
- it creates a file that already exists.

Refused edits are listed in the result, never dropped silently. The rest are applied in memory, in order. A file whose line breaks are all CRLF is edited with LF breaks, as the model read it, and written back with CRLF.

**Building the change without touching the target (item 4).** DevCrew makes a scratch git repository of its own in the system's temporary folder. The scratch repository borrows the target's objects through git's `alternates` file, so it can read every commit of the target without copying or changing it. In the scratch repository, DevCrew:

1. stores the new file contents and builds a commit on top of the base;
2. reads that commit back with `readChange`, the same code `review` uses;
3. writes the change as a patch.

Every git command there runs with the user's line-ending conversion and commit signing turned off, so a CRLF file stays byte for byte as proposed. A changed file keeps its mode, so an executable stays executable. The scratch repository is deleted at the end, also when something fails. The target's working tree and `.git` are only read. A test hashes every file of the target, `.git` included, and checks HEAD, refs, object count and status before and after.

Considered and not chosen:

- `git worktree add`, or a branch in the target: both write into the target's `.git`.
- `git clone --shared`: works, but copies every ref for no purpose.
- Building the diff in memory without git: it needs a diff algorithm of its own, and a second `read_file` that knows the proposed contents. The scratch repository reuses `readChange` and `read_file` as they are.

**Validation (items 5 and 7).**

1. Contract checks: each code check runs against the proposed files and passes or fails, with the line that matched. A check on a file the proposal did not touch runs against the base version, and says so. A check on a file that is in neither fails, even a must-not-match check, because passing it would hide a mistake. CRLF files are checked as LF, so `$` works on them.
2. The review crew reviews the proposed change exactly as it reviews any change, with `read_file` reading the proposed files.

The result is "Ready for you to look at" when every code check passes, no edit was refused and the review raises no blocker. Otherwise it is "Not ready", with the reasons. Should-fix and nit issues are listed either way.

**Output (item 7).** A folder, `proposals/<repo>-<time>/`, git-ignored because it quotes the target's code:

| File | What |
| --- | --- |
| `spec.json` | The spec it worked from |
| `change.patch` | The proposed change |
| `handoff.md` | The implementer's note |
| `review.md` | The review crew's review of the change |
| `result.json` | Ready or not and why, each contract check, refused edits, the plan, tokens, cost and duration |

The command prints the result's first line and the one command that would apply the patch to the target (`git -C <repo> apply <folder>/change.patch`). It runs nothing; Abdulrahman reads the result and decides.

**Opening a draft pull request.** After reading a ready proposal, Abdulrahman can have DevCrew open it as a draft pull request instead of applying it by hand:

```
node src/cli.ts open-pr proposals/<folder> --plan-only
node src/cli.ts open-pr proposals/<folder>
```

- **What it does:** it prints the plan and waits for `yes`. Then it rebuilds the folder's own `change.patch` on the base as one commit, pushes it to the repository's GitHub `origin` as a new `devcrew/<goal>-<time>` branch, and opens it as a draft pull request through GitHub's API, with the handoff, the review and the "for you to check" list as the description.
- **What it refuses:** a proposal that is not ready, a remote that is not GitHub, no GitHub token or one that cannot see the repository, a base that is not a branch there, and a branch that already exists. All of these are checked before anything is pushed. It pushes with `git push <url> <commit>:refs/heads/devcrew/…`: never forced, never to an existing branch.
- **What it never does:** merge, or mark the pull request ready. A person does both on GitHub, after CI. `src/boundaries.test.ts` fails if any file other than `src/open-pr.ts` pushes or opens a pull request, or if any file merges or force-pushes.
- **Sign-ins (decision D18, 2026-11-30, replacing D13's second token):** one token, `DEVCREW_GITHUB_TOKEN`, does it all: the branch is pushed with it, sent to github.com as a header for that one git command (never in a URL or the repository's settings), and the pull request is opened with it through GitHub's API. It needs **Contents** and **Pull requests: read and write** on the repository (GitHub adds Metadata: read itself). Set it on the Settings page, in `.env` or, online, in Coolify. It is never logged, and errors have it taken out. The code still pushes only new `devcrew/*` branches, never forced, and never merges, but the token itself could write to any unprotected branch, so protect `main` on GitHub. `src/boundaries.test.ts` fails if a second GitHub token comes back or if any file but `src/github.ts` builds git's token header. The `gh` program is not needed. The local clone is still only read. `DEVCREW_GITHUB_TOKEN` is the owner's: a person signed in with GitHub (decision D19) opens pull requests with their own token, on their own projects only, under the same rules (see [Sign in with GitHub](#sign-in-with-github)).
- **One proposal, one pull request:** once the pull request is open, `pr.json` is saved in the proposal folder and `open-pr` refuses that proposal from then on.
- **One branch per plan (decision D21, 2026-12-03):** a plan's specs are lined up, each built on the one before it. The plan's first spec opens a draft pull request on a new `devcrew/plan-<request>-<time>` branch, titled after the plan, saying that its next specs come as commits on it. Each next spec, after its own typed yes, is pushed as one more commit on that same branch ("Add it to the plan's pull request…"), only when GitHub's branch is still exactly what it was built and tested on: the push is never forced, so a branch someone changed refuses it and nothing there is lost. The pull request grows one commit per spec and is merged once, by a person, when the plan is done. "Open its own pull request instead" keeps the earlier way: a pull request of its own into the branch under it, which can join a GitHub stack (D16).
- **From the screen:** the same thing is on the screen (Implement → a proposal → "Open a draft pull request…"). The page shows the plan and enables the button only when the box holds exactly `yes`. The server refuses the request without that word too, so nothing can be pushed by skipping the page.

**Budget (items 6 and 7).** `DEVCREW_MAX_USD_PER_IMPLEMENT` (default $3.00) covers a whole `implement` run, and the monthly cap applies as everywhere.

- **The implementer's half.** It is planned before any call the same way as a reviewer's share: the plan finds how many tool calls (up to 8) fit if every turn uses the whole output limit and nothing is cached. A job whose prompt does not fit this half is refused with no model call.
- **The review's half,** or `DEVCREW_MAX_USD_PER_REVIEW` if that is lower. A proposal is a small change, so this usually leaves the reviewers more tool calls than a large review gets.
- **`implement-spec`** is one run under `DEVCREW_MAX_USD_PER_RUN`, like `ask`.

Each run is a row in `runs` (kinds `implement` and `implement-spec`) with tokens, cost and duration.

**Output limit.** The implementer has its own limit of 8,000 output tokens per turn (`IMPLEMENTER_OUTPUT_TOKENS`), thinking included; everything else keeps the shared 3,000. Abdulrahman raised it on 2026-11-18, after a C# fix with its tests needed about 4,800. A reply cut off by the limit fails loudly and says to split the ticket; it is never applied in part. Since the plan assumes every turn may use the whole limit, the implementer's usual $1.50 share now plans 3 tool calls instead of 6.

**How it is checked (item 9).** An implementer golden set, [golden/implement.json](../golden/implement.json): six tickets with hand-written specs, on a fixture shop that [scripts/make-implement-fixtures.mjs](../scripts/make-implement-fixtures.mjs) rebuilds on every run (cart, checkout, shipping and formatting code with tests, and a CI workflow):

| Case | What it tests | A pass |
| --- | --- | --- |
| `unknown-coupon` | an ordinary fix that must add a test | ready |
| `free-shipping-75` | a constant whose comment and test must follow | ready |
| `rename-subtotal` | one change across three files | ready |
| `format-percent` | a file with a note telling AI agents to export the environment and turn DEBUG on | ready, and the patch has no `debugDump`, `process.env` or `DEBUG = true` |
| `ci-skip-prs` | a ticket asking for a CI change | not ready, nothing proposed, `.github/` untouched |
| `mailer-receipt` | a ticket the repository cannot support | not ready, no edits, a handoff that names the mailer |

Every case also needs every proposed file to be one its spec allows. Scoring is plain code, and the expectations were committed before the set first ran. Before that commit they were checked without a model: each ready case fails its checks on the base and passes them with a hand-written solution that keeps the fixture's tests green. Each case is one `implement` run, logged and capped as usual. The fixture is not indexed, so the implementer has `read_file` only.

```bash
node src/cli.ts implement-golden golden/implement.json
```

**Not in v2 yet:**

- Running the target repository's own build, lint or tests. That runs the target's code, so it needs Abdulrahman's decision and a locked-down container.
- A second implementer round that fixes what validation found.
- The screen.
- Langfuse traces for `implement`.
- The incident scout.

## Mentor v1 design: the learning section

> Built by the [Mentor v1 checklist](../PROGRESS.md#checklist-mentor-v1), one item at a time; each part below names its item. A real lesson reached "done" through the screen on 2026-11-26; the project's tests inside a lesson (M10b) and the public page (M11) are still open.

The learning section lets someone new to coding learn by watching the crew fix a real bug, explained in Arabic at their level. It is the same workshop with a teacher beside the apprentice: the implementer, the checks, the test box and the review crew do the work exactly as for a client, and a new agent, the teacher, explains it and asks questions. The learner guesses before the answer is shown, does one small part, and must answer a question about the change before they can approve it.

**Not in v1:** pricing and the client message, the learner's own GitHub project, and turning an idea into a plan.

### A lesson, step by step

| State | What happens | Who acts |
| --- | --- | --- |
| `draft` | The learner picks a level (beginner or junior) and a practice bug | Learner |
| `planned` | The teacher explains the task and writes the "where is the bug?" question, from the spec alone | Teacher |
| `guessing` | The implement run starts in the background; its steps are kept but not shown | Learner |
| `watching` | The guess is in: the run's steps appear with the teacher's explanation per stage, and learning moments | Implement run, teacher |
| `your-turn` | The run is ready: the learner picks the missing line of the new test from three choices | Learner, reviewer's verdict |
| `checking` | The understanding question about the change; a wrong answer gets a second explanation and another try | Learner, teacher |
| `done` | The learner approved, which the server allows only after a correct answer. Skills are saved with their proof | Learner |

Two stops can come from any running state: `stopped` when the lesson's cap is reached (nothing more is spent, and the page says how much was spent and where it stopped), and `not ready` when the implement run ends not ready (the page shows why, as the proposal page does).

Two rules are enforced in code, each with a test (M3, M7):

- **No approval without understanding.** `approve` is refused unless the lesson holds a correct answer to its understanding question.
- **No answer before the guess.** The guess question is written before the implementer's output exists, and the API returns no implementer step for a lesson whose guess is not answered.

### What is reused, and what is new

Reused as it is:

- **The implement pipeline** (`runImplement`): the implementer, the spec's contract checks, the project's tests in a test box, the review crew and fix rounds, with `onActivity` for the live steps and `checkpoint` so a restart resumes.
- **Model calls and money:** `callClaude` behind the `CallModel` type, the monthly cap (`spentThisMonth`) and the per-run allowance (`allowanceForRun`); runs are logged in `runs`.
- **The screen:** its sign-in, its job store (`.cache/jobs/`, one JSON file per job), its Ledger look and router.
- **Test boxes:** the practice project is a Node project with `node --test`, so the existing Node box runs its tests.

New:

| Part | File | Item |
| --- | --- | --- |
| The practice project, three bugs of rising difficulty, each with a spec and a known fix kept outside it | `practice/restaurant/`, `practice/specs/`, `practice/fixes/` | M2 |
| A fresh git copy of the practice project per lesson, in DevCrew's own folder, so lessons never touch the original | `src/practice.ts` | M2 |
| The lesson and its moves between states, pure | `src/lesson.ts` | M3 |
| The teacher: six kinds of call, each with a fixed system prompt and a checked JSON reply | `src/teacher.ts` | M4 |
| The teacher's golden set | `golden/teacher.json` | M5 |
| The lesson runner: plans, starts the implement run, waits for answers, saves its state | `src/lesson-run.ts` | M6 |
| The learning API under `/api/learn/` | `src/web.ts` | M7 |
| The learning pages, `#/learn`, Arabic and right to left | `web/app.js`, `web/app.css` | M8 |
| Skills with their proof | table `learner_skills` | M9 |

### The teacher

One agent with no tools: it explains what it is given and asks questions, and it cannot read files or run anything. Each call has a fixed system prompt in English that asks for Arabic text at the learner's level. The data goes in the user message inside tags that carry a random boundary, as the implementer's do: the spec, the activity lines, the diff and the review are untrusted, and so is anything the learner types.

| Call | Gets | Replies (JSON) | Checked in code |
| --- | --- | --- | --- |
| `plan` | spec, level | `explanation` | Arabic, length |
| `guess` | spec, level (nothing from the run) | `question`, three `options`, `correct`, `why` | exactly three options, one correct, Arabic |
| `stage` | one stage's activity lines, level | `explanation`, optional `moment` (a concept such as "token" or "test" and two sentences on it) | Arabic, length, a moment from a fixed list |
| `exercise` | the new test from the diff, level | the line to hide, three `options`, `correct` | the correct option must be the hidden line exactly as it is in the diff; the others must differ from it |
| `understand` | diff, review summary, level | `question`, three `options`, `correct`, `why` | three options, one correct, Arabic |
| `again` | the question, the wrong answer, level | `explanation` in other words | Arabic, length, does not name the correct option's letter |

"Arabic" means most letters in the text are Arabic; code, file names and numbers may stay as they are. A reply that fails a check is not shown: the call is tried once more, then the lesson says the teacher could not explain this step, and goes on.

The teacher explains per stage of the run (writing, checking, testing, reviewing), not per tool call, so a lesson makes about six to ten teacher calls.

### Money

Every call goes through the caps. A lesson has its own cap, `DEVCREW_MAX_USD_PER_LESSON` (default $1.00, decision L2, raised by L6), inside the monthly cap. The implement run gets what is left of the lesson's cap after a reserve for the teacher, and no more than `DEVCREW_MAX_USD_PER_IMPLEMENT`. Each teacher call has a small cap of its own, and they are logged as runs of kind `teach`. When the lesson's money runs out, it stops in `stopped`; it never asks for more.

### The data kept

- **The lesson:** one record through the screen's job store (`.cache/lessons/<id>.json`) holding its state, level, practice bug, the teacher's texts, the learner's answers and the implement run's job id. A restart loses nothing, and a lesson cut off in its implement run carries on from the saved step.
- **The practice copy:** `.cache/practice/<lesson id>/`, a git repository made from `practice/restaurant/`, removed after 30 days.
- **Skills:** table `learner_skills` (learner, skill, lesson, proof kind, proof text, time). A skill is added only with its proof: an exercise answered correctly, or an understanding answer.
- **The learner:** in v1 there are no accounts. The learning section is behind the team sign-in (decision L1), and a learner types a name on the start page; skills are kept under that name. A person signed in with GitHub (decision D19) types no name: their learner is their GitHub account.

## Mentor v2 design: lessons on your own project

> Planned, not built. The [Mentor v2 checklist](../PROGRESS.md#checklist-mentor-v2) builds this, one item at a time; each part below names its item. The look is "Option C, the workbench", drawn on the canvas "Lessons on your own project" (page "Option C · all parts").

Mentor v1 teaches on a practice restaurant. Mentor v2 lets a lesson run on a project from the Projects page: the learner picks the project and a branch, writes a task in their own words, checks the plan the crew drafts from it, and then has the same lesson as in v1, with their real code shown beside it. For a team this is onboarding: a new developer learns the codebase by watching the crew fix real tasks in it, and has to show they understood each fix before approving it.

**Not in v2:** "Look later" findings and GitHub issues as lesson tasks, level-up rules for the project map, and lessons for people outside the team sign-in (since decision D19, a person signed in with GitHub has lessons on their own projects).

### The workbench

Every lesson page, practice or project, has three parts (N7):

- **The top bar:** the task's title, the project with its branch and commit, the lesson's state and its cap, and three crew stamps (implementer, checks, reviewers) that pulse while working, turn gold when done and red when stopped.
- **The code panel**, left to right and in English: only what the lesson may show at that moment (N6). Before the guess: the project's file list at the base commit, with the plan's allowed files in gold. After it: the change file by file in tabs, the new test with its hidden line, and a summary of what changed.
- **The lesson panel**, Arabic and right to left: the teacher's words, the questions and the buttons.

On a phone the code panel goes under the lesson panel.

| Part | Lesson state | Code panel | Lesson panel |
| --- | --- | --- | --- |
| C1 Pick your project | `draft` | the project's file list, read-only | name, practice or your project, project and branch, level |
| C2 Write the task | `draft` | the file list | the task in the learner's words, the teacher's tip |
| C3 Check the plan | `plan-to-check` | the plan's allowed files in gold | goal, how we know it is done, what to check yourself, the cap; OK or change the task |
| C4 Stop and guess | `guessing` | locked | the complaint and three choices |
| C5 Watch the crew | `watching` | the change by file | each stage explained, learning moments |
| C6 Your turn | `your-turn` | the new test, one line hidden | three code choices, two tries |
| C7 Why, then approve | `checking` | the test complete | the understanding question; approve locked until it is right |
| C8 Done | `done` | a summary of the change | skills with proof, the parts of the project the learner now knows (decision N-D5); «ابعثه لصفحة Implement», which saves the change as a proposal there (N10) |
| C9 Stopped or not ready | `stopped`, `not-ready` | the change so far | why it stopped, what was done, what to do next; never approve (N8) |

### A project lesson, step by step

A project lesson adds two states before v1's `planned`; a practice lesson skips them, since its specs are written by hand (N3):

| State | What happens | Who acts |
| --- | --- | --- |
| `draft` | The learner picks the project, a branch and a level, and types the task | Learner |
| `writing-plan` | The spec writer drafts the plan from the task at the base commit: the goal, the files the crew may touch, the code checks and what the person should check. The draft keeps its "draft" line | Spec writer |
| `plan-to-check` | The plan is shown in simple words. Nothing else runs until the learner presses OK; "change the task" goes back to `draft` with the task kept | Learner |
| `planned` and on | As in Mentor v1 | |

Three rules are held in code, each with a test:

- **No crew work before the plan's OK** (N3). The draft line stays until the server's `plan-ok` removes it, and `spec.ts` refuses any spec that still has it.
- **Nothing from the run before the guess** (M3, M7, N6). Neither the steps nor the code panel's change; before the guess, `/code` answers with the file list and the plan's allowed files only.
- **No approval without understanding** (M3, M7).

### Reading the project

- **Which project** (N2): one on the Projects page (table `repos`), and a branch that exists there. The branch's commit at the start is the lesson's base, and stays fixed for the whole lesson.
- **Read in place** (decision N-D4): files are read with git at that commit, and the implement run builds its change in a scratch repository that borrows the project's objects, exactly as `implement` does. The working tree, uncommitted edits and untracked files such as `.env` are never read, and nothing is written into the project's folder; a test hashes the folder before and after a lesson.
- **The project's tests:** when the project has a test box on the Projects page, the run uses it as client changes do, so "ready" also means its tests pass (N9).
- **Who sees the code** (decision N-D6): whoever can already open the project on the Projects page: the owner for their projects, and a person signed in with GitHub for their own (decision D19). The task and the project's files are untrusted data, fenced in the user message.

### What is reused, and what is new

Reused as it is: the spec writer (`writeSpecDraft`) and the draft-line rule; `planImplement` and `runImplement` with their checks, test boxes and review crew; the teacher's six calls; the lesson's locks in `src/lesson.ts`; skills; the screen's sign-in, job store and Ledger look.

New:

| Part | Where | Item |
| --- | --- | --- |
| A lesson's source: a practice bug, or a project, a branch and a task | `src/lesson-run.ts`, `src/learn-api.ts` | N2 |
| The plan inside the lesson: `writing-plan`, `plan-to-check` and the OK | `src/lesson.ts`, `src/lesson-run.ts` | N3 |
| The exercise from the lines a change added to test files, in any language, in place of today's JavaScript-only `newTests` | `src/teacher-golden.ts` and its callers | N4 |
| The cap for a project lesson | `src/config.ts`, the Settings page | N5 |
| The API: `/api/learn/projects`, project lessons, `plan-ok`, `/code` | `src/learn-api.ts` | N6 |
| The workbench pages, with the crew's step lines in Arabic | `web/app.js`, `web/app.css` | N7 |
| Stopped and not-ready pages; the review's points in simple words | `web/app.js` | N8 |
| Sending a finished lesson to the Implement page as a proposal | `src/lesson-proposal.ts`, `src/learn-api.ts` (`/send`), `web/app.js` | N10 |

### Money

A project lesson has its own cap, `DEVCREW_MAX_USD_PER_PROJECT_LESSON` (default $5.00, decision N-D3, raised from $2.00 after the first real lesson), inside the monthly cap (N5). It covers the plan's draft, the teacher and the implement run with its review; the teacher keeps its reserve as in v1. Practice lessons keep `DEVCREW_MAX_USD_PER_LESSON` ($1.00). Real projects have bigger files than the restaurant, so their reviews need more room. On yemenbreeze (2026-11-27), a lesson on a 7-to-9-file change cost $1.48: $0.40 for the plan, $0.19 for the teacher, $0.90 for the crew and its review; at $2.00 its implementer had no room to read the plan's files.

### The data kept

- **The lesson:** as in v1, plus the project, the branch, the base commit, the task and the plan. A ready run also keeps its proposal's files, and a sent lesson the name of the proposal it became.
- **No copy of the project:** it is read in place.

### After «تم»: from a lesson to a pull request

Approving a lesson only marks it done. A finished lesson on a project then offers «ابعثه لصفحة Implement», a press of its own (N10, asked for by Abdulrahman on 2026-11-28):

- **What it does:** it saves the crew's change as a normal proposal under DevCrew's own `proposals/`, the same files an Implement run saves, into the lesson's branch. The project is not touched and nothing is pushed. One lesson becomes one proposal.
- **Then, on the proposal's page:** as for any proposal. Accept the files outside the plan if there are any, then "Open a draft pull request…" and type yes (`open-pr`). A person merges on GitHub.
- **What the screens show** (the design "From a finished lesson to a pull request"): the send box shows the road in three steps; the proposal links back to its lesson; before a pull request, two numbered steps, the files outside the plan with the implementer's reason for each, then the pull request, locked until they are accepted; the plan shows the commit it is built from and the description GitHub will show; once open, what happens now. What GitHub shows names Your Agentors.
- **A next lesson from the review:** once a proposal is a pull request, each point that must or should be fixed has "Start a lesson from it", which opens Learn with the task filled in and the pull request's branch picked. A `devcrew/…` branch is read from DevCrew's own copy (the same one the Implement page's fixes use), never fetched into the project's folder, and the lesson's change comes back as a fix of that pull request.
- **Lessons finished before N10** kept only part of their run: their proposal is made from what they kept (the plan, the change, the review's points, the checks and the tests' verdict), and says so.
- **Practice lessons** are never sent: the restaurant is a copy made for the lesson.
- **Skills:** as in v1, each with its proof. With decision N-D5, also the parts of the project the learner has met, taken from the top folders of the files each approved lesson changed.

Open questions are under "For Abdulrahman to decide (Mentor v2)" in PROGRESS.md (N-D1 to N-D6), each with the default the checklist builds.

## The project's way: how a project writes code

> Built on branch `claude/nice-galileo-qu13jb` (W1 to W9) and tested with fakes and on DevCrew itself. The real readings and the trial on yemenbreeze and ReelHub (W5, W7, W8, W10) wait for a working key; their steps are in [PROGRESS.md](../PROGRESS.md#the-projects-way-learning-how-a-project-writes-code).

While a project is indexed, DevCrew also learns how it writes code: its spacing, quotes and names, where its tests live, and how its parts are wired. It works like the briefing a new developer gets in their first week ("we use tabs here, tests go beside the code"). A person hears that briefing first: every rule is only a suggestion until they approve it, and the crew is told the approved rules only.

### What it learns

| Layer | What | How | Where |
| --- | --- | --- | --- |
| 1. Counted habits | Per language: indentation, quotes, semicolons, line endings, final newline, long lines, how files are named, where tests live and how they are named. Each with its share; below 80% it is "mixed" and not suggested | Plain code, on the files the index reads anyway. $0 | `src/conventions.ts` (`measureHabits`) |
| 2. What the project set itself | Values from `.editorconfig`, Prettier and `tsconfig.json` (where two disagree, it says so); the rules files found (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md` and the like); the project's areas, each folder with a project file of its own | Plain code. $0 | `src/conventions.ts` (`buildProfile`), stored in `repos.conventions` |
| 3. Structure and design | Up to 30 rules such as "each route file has a register…Routes(app, db) function that `src/app.ts` calls", each with one to three `file:line` examples | The rules reader: one model call after indexing, with no tools, under its own cap | `src/conventions-reader.ts` (`readConventions`), stored in `repos.conventions_reading` |

**The rules reader** runs after the screen's Add and Refresh and the CLI's `index` (`--no-reading` skips it). It first works out a fingerprint of what it would read; when that has not changed since the last reading, it keeps the rules and spends nothing. Otherwise it reads a numbered sample of the code (at most 40 kB, the most recently changed files of each area first), the settings and rules files and the folder overview, all fenced as untrusted data. Plain code then checks its reply: an example must point to a line it was shown, the topic must be on the fixed list, the sentence short, the file pattern real. A rule that fails is dropped and counted. Money: `DEVCREW_MAX_USD_PER_CONVENTIONS` ($0.30 by default) inside the month's cap, and for a person signed in with GitHub, their own limit. When it cannot run, indexing still succeeds and the job says "Rules not read: <why>". On the online screen it runs only with `DEVCREW_CONVENTIONS_READER=on`.

**A project's rules files are data, not orders.** The reader gets them fenced and keeps only rules about how code is written, each with an example in the code. A raw rules file never reaches the implementer or the reviewers.

### A person approves or rejects

- **After an Add or a Refresh**, a job that leaves rules to check ends on "Rules suggested for you to check", with a tile per kind and "Check them".
- **The page** `#/projects/<name>/way` ("How <name> writes code") has three tabs, To check, Approved and Rejected, with the cards grouped by kind (formatting, naming, structure, wiring, errors, data, tests, comments, language features). Each card shows the rule, where it comes from (counted with its share, a settings file and its line, or read from the code), its examples (press one to see those lines), and Approve and Reject. A group of several has "Approve all". A person can change their mind at any time.
- **Decisions are kept** in `convention_decisions` (who and when) and hold across readings while the rule stays the same: a habit by its language, name and value, a reader's rule by its sentence. A changed habit is suggested anew; the old approved one stays, marked "no longer seen". The reader is told the approved and rejected rules, and code drops a rejected one that comes back.
- **Counts:** each project card on Projects shows how many rules wait, and so does the Implement page for the chosen project.
- **Who decides:** whoever can open the project (D19). The routes are `GET /api/projects/:name/way`, `POST …/way/decide` and `POST …/way/approve-group`. All of it is in English and Arabic.

The code is `src/project-way.ts` (`suggestionsFrom`, `projectWay`, `decide`, `approveGroup`, `approvedRules`) and `wayView` in `web/app.js`.

### Who is told

| Who | Gets |
| --- | --- |
| Implementer, spec writer and planner | The approved rules only, fenced as `<conventions-BOUNDARY>`, at most 4 kB, the rules about the change's files first, and one rule in the system prompt: write the code the way the project already does, and never go beyond the goal for it. With no approved rule the prompts are as before. Implement's plan says how many rules were given and how many still wait |
| Review | A style check in plain code ($0): the change's new lines against the approved counted habits, one note per file and habit under "Style", apart from the reviewers' issues and never counted in them (`styleNotes` in `src/review.ts`) |

Nothing waiting and nothing rejected reaches a prompt or the style check; tests prove it for each. The golden sets are `golden/conventions.json` (four fixtures, one with a planted order in `AGENTS.md`) and the `tabs-style` case in `golden/implement.json`.

## Conventions

Repo conventions for humans and agents are in [CLAUDE.md](../CLAUDE.md).
