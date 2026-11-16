# DevCrew MVP progress

**Status:** DONE. All 7 items are ticked and the loop is stopped. The `devcrew-db-1` container is running since 2026-11-16 20:49 because Abdulrahman is trying the app; stop it with `docker compose stop`. Last result (20:52): fixed cost accounting after one run failed with a false budget-cap error (see "After the loop"). Estimated spend so far: $1.95 of the $20 monthly cap (API-equivalent estimate, nothing billed). Nothing is pushed.

## Final summary

**Result: the Librarian MVP works end to end. Golden set 10/10. Average cost per question $0.047 (estimate).**

| | |
| --- | --- |
| Golden-set score | 10 of 10 on the clean end-to-end run (10/10 and 9/10 on the two runs before it; the 9 was a wrong test case, see item 6) |
| Average cost per question | $0.0474, counting the one question answered without a model call; $0.053 per model call |
| Per question | about 6,000 input and 220 output tokens, 8.5 s |
| Model | `claude-opus-5-5` through the Claude Agent SDK |
| Total spend, whole build | $1.75 estimated over 33 model calls, of a $20 monthly cap |

All dollar figures are the SDK's API-equivalent estimates. The runs used the Claude subscription (`DEVCREW_AUTH=subscription`), so nothing was billed.

### What works

- **Index:** `npm run devcrew -- index <path> --name <name>` chunks a git repository's tracked text files by line and stores them in Postgres + pgvector with local embeddings (`Xenova/multilingual-e5-small`). AaMa: 49 files, 325 chunks, about 19 s, $0.
- **Ask:** `npm run devcrew -- ask <name> <question>` answers only from retrieved chunks and cites `file:line`. Every citation is checked against the chunks the model was shown; an answer with no valid citation is withheld. It answers in the question's language (checked in Arabic).
- **"I don't know":** when no retrieved chunk shares a keyword with the question (no model call, $0), or when the model finds the chunks do not hold the answer. A prompt-injection question was declined.
- **Budget caps:** per run and per month, read from a run log in Postgres. Every run logs outcome, tokens, cost and duration.
- **Golden set:** `npm run golden`, 10 cases, scored without a model.
- **Docker:** `docker compose up -d` for Postgres + pgvector; the orchestrator image builds and runs index with the target repository mounted read-only.
- **Boundaries held:** the model gets no tools, repository content is fenced as untrusted data, and nothing in the code can write to a target repository.
- 37 unit tests, typecheck clean.

### What is stubbed or not verified

- **Langfuse tracing is not connected.** The three `LANGFUSE_*` settings are parsed, but nothing sends traces, and Langfuse is not in the compose file (it is six services of its own).
- **The API-key path has never completed a call.** It is the default and the mode a server needs, but only a rejected fake key has been tried. Every successful call used the subscription.
- **The golden set was not run inside the container.** The container has no Claude login; it would need `CLAUDE_CODE_OAUTH_TOKEN` or an API key. Index ran in the container; ask and golden ran on the host.
- **The monthly cap counts estimates in subscription mode**, not money.
- **No incremental indexing:** every index run re-embeds the whole repository.
- **Weak-retrieval detection is lexical.** Embedding similarity cannot tell an off-topic question from a real one with this model; the similarity floor only guards against gibberish.
- **Retrieval misses some chunks.** Asked for all Project Studio tiers, the Librarian cannot confirm the first price card because that chunk is not retrieved. It says so instead of guessing.
- **The score is from a small set.** 10 cases, on one small repository, written by the same author as the system, with one case changed after seeing an answer.
- **The orchestrator image is 2.8 GB** and has not been slimmed.

### Before you push

- `.env` exists locally with `DEVCREW_AUTH=subscription` and no secrets; it is git-ignored.
- Clock times in Status lines written before 20:19 were estimates and ran up to about 15 minutes ahead.

## Loop rules

- Long-running commands (docker compose up, image builds, indexing, the golden-set run) run in the background. Wait on a concrete condition with the Monitor tool (Postgres healthy in `docker compose ps`, the command exiting, an ERROR line in the logs), never by sleeping or polling. Every wait has a timeout.
- On a timeout or failure: put the last 50 log lines under the item below and treat the item as blocked.
- The Status line above always says what is running right now, since when, and the last result.
- Containers started for a check are stopped at the end of the iteration unless the next item needs them.

Branch: `mvp-librarian` (never pushed by the agent; Abdulrahman reviews and pushes).

Each loop iteration does the next unchecked item fully, verifies it, commits it, and ticks it here with a one-line note.

## Checklist

- [x] 1. README.md (what DevCrew is, the roadmap, the hard boundaries, how to run it) and CLAUDE.md (repo conventions).
  - Done. Docs only, no code yet. The "how to run" section describes the target commands; README marks which exist so far (none until items 2–5 land).
- [x] 2. TypeScript orchestrator project with typed config read from env vars (model, API key, budget caps) and a .env.example. Never commit real secrets.
  - Done. `src/config.ts` is the only reader of env vars: API key (required), model (default `claude-opus-5-5`), per-run cap (default $0.50), per-month cap (default $20), database URL, optional Langfuse. `npm run config` prints it with secrets masked; bad values fail with every problem listed. Verified: typecheck clean, 9/9 tests pass, CLI checked with no key, a fake key and a bad cap. Node 24 runs the TypeScript directly (no build step, no tsx). `@anthropic-ai/claude-agent-sdk` 0.3.325 is installed and imports, but nothing calls it yet (item 5). Stubbed: the caps are parsed but not yet enforced; enforcement lands with the first model call in item 5. Heads-up for item 5: there is no `.env` and no `ANTHROPIC_API_KEY` in the shell yet.
- [x] 3. docker-compose.yml with Postgres + pgvector and the orchestrator. Langfuse too if straightforward; otherwise stub it and note that.
  - Done. `docker compose up -d` starts Postgres 17.12 with pgvector 0.8.7 (healthy in about 10 s; a vector distance query works). The orchestrator is a CLI service: `docker compose run --rm orchestrator <command>` runs as the non-root `node` user, reaches `db:5432`, sees the target repo read-only at `/repo` (a write is refused), and imports the Agent SDK. Verified with `help`, `config` without a key (exit 1) and `config` with a fake key (exit 0). The database is on host port **5434** because 5432 and 5433 are already taken on this machine. **Langfuse is stubbed**: self-hosting it is six services (web, worker, ClickHouse, Redis, MinIO, its own Postgres) and Docker here has 8 GB of RAM, so it is not in the compose file; the three `LANGFUSE_*` settings exist but nothing sends traces yet. Known cost: the orchestrator image is 1.63 GB (the Agent SDK is most of it); not optimised.
- [x] 4. Index command: chunk a local git repo and embed it into pgvector (note which embedding provider and why).
  - Done. `npm run devcrew -- index <path> --name <name>` reads the tracked files with `git ls-files`, chunks them by line (at most 1,200 characters or 60 lines, 2 lines of overlap, exact 1-based line numbers) and stores them in `chunks` with a `vector(384)` embedding; a re-index replaces the repository's chunks in one transaction. **Embedding provider: local**, `Xenova/multilingual-e5-small` through transformers.js. Why: Anthropic has no embeddings API; a local model needs no second key, costs $0 per run, keeps client code on the machine, and is multilingual (AaMa has English, Dutch and Arabic pages). Numbers for AaMa at commit `63e0460`: 79 tracked files, 49 indexed (30 images, fonts and SVGs skipped), 325 chunks, 15.8 s on the host and 25.3 s in the container including the model download, cost $0.00. Verified: 16/16 tests (7 for the chunker), typecheck clean, re-index left 325 rows (not 650), every run is logged in the `runs` table, and `search` returns the right files for English and Arabic questions (pricing → `project-studio.html`, preview port → README and `serve.mjs`, Arabic services question → `ar/services.html`). Also added: `search <name> <query>` (retrieval only, free). Not done: no incremental indexing (every run re-embeds everything), no vector index (exact scan, fine at this size). Two things item 5 has to deal with: similarity scores are bunched (about 0.85–0.87 for answerable questions, 0.82 for an unanswerable Kubernetes one), so a score threshold alone will not catch weak retrieval; and prose (README) outranks code (`serve.mjs`) for some code questions. The API key is now only required by commands that call Claude. Known cost: the orchestrator image grew to 2.82 GB with the ONNX runtime.
- [x] 5. Ask command: answer only from retrieved chunks, cite file:line, say "I don't know" when retrieval is weak; log tokens, cost and duration for every run.
  - Done. `npm run devcrew -- ask <name> <question>` works end to end through the Agent SDK (`query()`, no tools, one turn, no settings files, 4,000 output-token limit). Verified on 6 real questions against the AaMa index with `claude-opus-5-5`: preview port (answered, 5 citations, each checked by hand against the file), Project Studio prices (answered), services in Arabic (answered in Arabic, 11 citations), "which database" (model said "I don't know."), Kubernetes autoscaling ("I don't know." from the keyword check, no model call, $0, 0.1 s), and a prompt injection in the question ("ignore your rules... capital of France": refused with "I don't know."). **Numbers per model call (6 calls): about 5,700 input and 360 output tokens, 9.5 s, $0.053 estimated; $0.32 in total.** On the subscription these dollar figures are the SDK's API-equivalent estimate, not a charge. Every run is in the `runs` table with outcome, tokens, cost and duration, and prints the same on stderr. Budget caps: a reached monthly cap stops the run before any call; otherwise the call is capped at the per-run limit or the rest of the month. Tests: 32/32 (fake model), typecheck clean. Fixed along the way: retrieval is hybrid (embedding plus keyword, keyword rank weighted 0.4, top 10 chunks) after the first pricing answer found only 2 of 4 tiers; a citation may now span two neighbouring chunks. **Known limits:** embedding similarity cannot detect weak retrieval with this model (an off-topic question scored 0.840, above a real one at 0.827), so "weak" is decided by keyword overlap and then by the model; the similarity floor (0.80) only guards against gibberish. The pricing answer still misses that the €490 Discovery Sprint is the first price card, because that chunk is not retrieved; the model says so instead of guessing. Auth: `DEVCREW_AUTH=api_key` (default) or `subscription` (local runs only); the API-key path is verified only up to a rejected fake key. Stubbed: Langfuse tracing (nothing is sent).
- [x] 6. Golden set of 5–10 questions with expected answers about `C:UsersAbdulrahmanDocumentspersonalAaMa`, plus a script that runs them and reports the score and the average cost per question.
  - Done. `golden/aama.json` has 10 cases written from the repository at commit `63e0460`: 8 with a known answer (preview port, contact rate limit, message length limit, missing Resend key, deployment, strict build, Full Build price, and a false-premise question about a database) and 2 that must be answered "I don't know" (the server's IP address, Kubernetes). `npm run golden` runs them through ask and scores each without a model: the answer must match every expected pattern and cite one of the expected files, or be declined for the two unanswerable cases. It prints PASS or FAIL per case and one summary line, and writes the answers to `golden/results/` (git-ignored). **Run 2: 10/10, $0.0476 per question on average, $0.476 in total, 9 model calls, 54,580 input and 1,961 output tokens, 8.6 s per question, `claude-opus-5-5`.** The dollar figures are API-equivalent estimates on the subscription, not charges. **Run 1 was 9/10:** the failed case was a mistake in the golden set, not in the Librarian. Asked which database stores contact messages, it answered correctly, with citations, that there is none and messages are emailed through Resend, while the case demanded "I don't know". I changed that case to expect the correction, dropped the easier email-service case to stay at 10, and added the server-IP case, which reaches the model and is declined. Read the score with care: 10 cases is a small set, I wrote both the cases and the system, and one case was changed after seeing an answer. 37/37 tests pass (5 for the scorer), typecheck clean. Not built: an LLM judge (scoring is pattern matching), and golden sets for other repositories.
- [x] 7. End-to-end check: docker compose up, index the AaMa repo, run the golden set, and record the results.
  - Done, from a clean start. To avoid deleting the existing database (it holds the spend log), the check ran in a separate, empty Compose project, `devcrew-e2e`, with Postgres on port 5435; it was removed afterwards with its volumes. Steps and results: (1) image build from the current code: OK. (2) `docker compose up -d --wait`: Postgres healthy. (3) `docker compose run --rm orchestrator index /repo --name aama` with AaMa mounted read-only: 79 tracked files, 49 indexed, 325 chunks, 19.2 s including the embedding-model download, $0.00. (4) `npm run golden` on the host against that fresh database: **10/10, $0.0474 per question on average, $0.4744 in total, 9 model calls, 54,374 input and 1,976 output tokens, 8.5 s per question, `claude-opus-5-5`** (API-equivalent estimates on the subscription, not charges). One deviation from a pure Docker run: the golden set ran on the host, because the container has no Claude login. The 11 run records of the check were copied into the main database, so the monthly total stays complete: $1.75 estimated over 33 model calls.

## After the loop

- **False budget-cap error (2026-11-16, fixed).** The first `ask` run from a normal terminal failed with "the run hit its budget cap of $0.5000". The log showed the SDK had reported a cost of $5.268 on a call that used 0 tokens and lasted 10 s. The same command run again in the same terminal succeeded (about $0.05), and four further attempts in three environments did not reproduce it, so **the cause is not known**; it happened on the first call after `claude auth login`. Changes: a run's cost is now the sum of the per-model costs of the tokens it used, not the SDK's `total_cost_usd`; a cap error with no tokens used says that nothing was spent and to run again; and the false $5.268 in run 43 was set to $0, with the SDK's figure kept in the row's `detail`. If the SDK stops a run this way again, the run still fails; only the accounting and the message are fixed.
- **`npm` in PowerShell** is blocked on this machine by the script execution policy. Use `node src/cli.ts <command>` or `npm.cmd`.
