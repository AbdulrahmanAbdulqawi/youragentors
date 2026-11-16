# DevCrew MVP progress

**Status:** Running since 2026-11-16 20:04: the `devcrew-db-1` Postgres container (healthy, `127.0.0.1:5434`), left up because item 4 needs it. No command in progress. Last result (20:08): item 3 committed; image built, Postgres healthy, pgvector 0.8.7 answering queries. Next: item 4 (index command).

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
- [ ] 4. Index command: chunk a local git repo and embed it into pgvector (note which embedding provider and why).
- [ ] 5. Ask command: answer only from retrieved chunks, cite file:line, say "I don't know" when retrieval is weak; log tokens, cost and duration for every run.
- [ ] 6. Golden set of 5–10 questions with expected answers about `C:\Users\Abdulrahman\Documents\personal\AaMa`, plus a script that runs them and reports the score and the average cost per question.
- [ ] 7. End-to-end check: docker compose up, index the AaMa repo, run the golden set, and record the results.
