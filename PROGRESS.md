# DevCrew MVP progress

Branch: `mvp-librarian` (never pushed by the agent; Abdulrahman reviews and pushes).

Each loop iteration does the next unchecked item fully, verifies it, commits it, and ticks it here with a one-line note.

## Checklist

- [x] 1. README.md (what DevCrew is, the roadmap, the hard boundaries, how to run it) and CLAUDE.md (repo conventions).
  - Done. Docs only, no code yet. The "how to run" section describes the target commands; README marks which exist so far (none until items 2–5 land).
- [ ] 2. TypeScript orchestrator project with typed config read from env vars (model, API key, budget caps) and a .env.example. Never commit real secrets.
- [ ] 3. docker-compose.yml with Postgres + pgvector and the orchestrator. Langfuse too if straightforward; otherwise stub it and note that.
- [ ] 4. Index command: chunk a local git repo and embed it into pgvector (note which embedding provider and why).
- [ ] 5. Ask command: answer only from retrieved chunks, cite file:line, say "I don't know" when retrieval is weak; log tokens, cost and duration for every run.
- [ ] 6. Golden set of 5–10 questions with expected answers about `C:\Users\Abdulrahman\Documents\personal\AaMa`, plus a script that runs them and reports the score and the average cost per question.
- [ ] 7. End-to-end check: docker compose up, index the AaMa repo, run the golden set, and record the results.
