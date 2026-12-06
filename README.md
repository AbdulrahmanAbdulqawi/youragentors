# Your Agentors

Your Agentors is a crew of AI agents that works on your code projects. It reviews changes, answers questions about the code, proposes changes and teaches. It only ever suggests: it never changes your project, and never pushes or merges on its own. ("DevCrew" is this repository's internal name.)

This page is how to run it on your own computer. The design of each part, the roadmap and how to run it on a server are in [docs/design.md](docs/design.md). What is built so far is in [PROGRESS.md](PROGRESS.md).

## What you need

- **Node.js 24 or newer.** Check with `node --version`.
- **Docker Desktop**, open. It holds the database.
- **Git.** Every project you add must be a git repository.
- **A way to pay for Claude**, one of these:
  - **Your Claude plan** (Pro or Max), with Claude Code signed in on this computer (`claude auth login`). Use counts against your plan; nothing extra is billed.
  - **An Anthropic API key** from [console.anthropic.com](https://console.anthropic.com). Billed for what you use.

## Set it up (once)

In this folder:

1. Install the packages:

   ```sh
   npm install
   ```

2. Make your settings file from the example:

   ```sh
   cp .env.example .env
   ```

3. Open `.env` and choose how to pay for Claude:

   - **Your Claude plan:** change the line to `DEVCREW_AUTH=subscription`. Nothing else is needed.
   - **An API key:** keep `DEVCREW_AUTH=api_key` and put your key after `ANTHROPIC_API_KEY=`.

   Everything else in `.env` works as it is. It also holds the spending limits: $20 a month in all, $0.50 a question, $2.00 a review. You can change them there, or later on the Settings page.

4. Check your settings. This shows them, with keys hidden, or says exactly what is wrong:

   ```sh
   npm run config
   ```

## Start it

1. Start the database. Docker Desktop must be open. The database keeps running in the background until you stop it:

   ```sh
   docker compose up -d
   ```

2. Start the screen:

   ```sh
   npm run serve
   ```

3. Open **http://localhost:4400** in your browser.

The screen runs until you press Ctrl+C in that window. Only this computer can open it, so it has no password.

## Use it

1. **Add a project.** On **Projects**, press **Add a project** and pick a folder on this computer, or copy a repository from GitHub. Your Agentors reads it once.
   - The first time takes a few minutes: it downloads a small model (about 120 MB) and reads every file. Reading the files is free.
   - It also makes one short model call to learn how the project writes code (at most $0.30). You approve or reject what it suggests under **How it writes code**.
   - Your folder is never changed.
2. **Open a project** to see its reviews and test boxes, and its buttons: Refresh, Review a change, How it writes code and Remove. Hover a button to see its name.
3. **Use the top bar:**
   - **Review:** pick a project and a change, see the most it can cost, and start. Then go through the findings one by one and decide on each.
   - **Ask:** ask about a project's code in plain words. Every answer points to the file and line it came from.
   - **Implement:** describe a change. The crew plans it, writes it, tests it and reviews it. You get a proposal to apply yourself or, with a GitHub token and after you type yes, a draft pull request.
   - **Learn:** lessons in Arabic, on a practice project or on your own.
   - **History:** every review, its result and what it cost.
   - **Settings:** every limit, and your keys and tokens.
4. **When a project changes,** press **Refresh** on its page. It re-reads only the files that changed, and makes the short model call again only if the project's code changed.

The top bar shows what this month has cost so far, against your monthly limit. The **عربي** button switches the screen to Arabic.

## Stop it

- **The screen:** press Ctrl+C in its window.
- **The database:** `docker compose stop`. Your projects, reviews and history are kept. `docker compose up -d` brings them back.

## Get the latest version

```sh
git pull
npm install
```

Then start the screen again. The database updates itself when the screen starts.

## If something goes wrong

- **`npm run config` says a setting is wrong:** it names the setting. Fix it in `.env`.
- **The screen cannot reach the database:** Docker Desktop is closed, or the database is not started. Open Docker Desktop, then run `docker compose up -d`.
- **Port 5434 or 4400 is already taken:** in `.env`, set `DEVCREW_WEB_PORT` to another port for the screen. For the database, set `DEVCREW_DB_PORT`, and the same port in `DATABASE_URL`.
- **A private GitHub repository cannot be copied:** add a GitHub token on **Settings**, under keys and tokens.
- **A test box fails:** test boxes need Docker Desktop open. The project's page says why a box failed.

## Also possible

- **The command line.** The same work without the screen. `npm run devcrew` lists every command, for example `npm run devcrew -- ask <project> "<question>"`.
- **Tracing with Langfuse.** See each run step by step in a Langfuse on your own computer: [docs/design.md](docs/design.md#tracing-with-langfuse).
