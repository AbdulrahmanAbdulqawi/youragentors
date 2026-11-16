// DevCrew command line. Commands are added as the MVP checklist lands
// (see PROGRESS.md).

import path from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, redactConfig } from "./config.ts";
import { connect, migrate } from "./db.ts";
import { createEmbedder } from "./embed.ts";
import { indexRepo } from "./indexer.ts";
import { retrieve } from "./retrieve.ts";

const usage = `Usage: npm run devcrew -- <command>

Commands:
  config                          Validate the configuration and print it with secrets masked
  index <path> [--name <name>]    Chunk a local git repository and embed it into pgvector.
                                  <name> defaults to the directory name.
  search <name> <query> [--limit <n>]
                                  Show the chunks nearest to a query (retrieval only, no model call)
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      limit: { type: "string", default: "8" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;

  if (values.help || command === undefined || command === "help") {
    console.log(usage);
    return 0;
  }

  if (command === "config") {
    console.log(JSON.stringify(redactConfig(loadConfig()), null, 2));
    return 0;
  }

  if (command === "index" || command === "search") {
    const config = loadConfig();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const embed = await createEmbedder(config.embedding);

      if (command === "index") {
        const [root] = rest;
        if (!root) throw new UsageError("index needs the path of a git repository");
        const name = values.name ?? path.basename(path.resolve(root)).toLowerCase();
        const result = await indexRepo(db, embed, config, root, name);
        console.log(
          `INDEX_OK repo=${result.repo} files=${result.files} chunks=${result.chunks} ` +
            `duration=${(result.durationMs / 1000).toFixed(1)}s cost=$0.00 (local embeddings)`,
        );
        return 0;
      }

      const [name, ...words] = rest;
      const query = words.join(" ");
      if (!name || !query) throw new UsageError("search needs a repository name and a query");
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive integer");
      for (const hit of await retrieve(db, embed, name, query, limit)) {
        const firstLine = hit.content.trim().split("\n")[0]!.slice(0, 90);
        console.log(`${hit.similarity.toFixed(3)}  ${hit.path}:${hit.startLine}-${hit.endLine}  ${firstLine}`);
      }
      return 0;
    } finally {
      await db.end();
    }
  }

  throw new UsageError(`Unknown command: ${command}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`${error.message}\n\n${usage}`);
    process.exitCode = 2;
  } else {
    // One line starting with ERROR, so a log monitor can catch any failure.
    const message = error instanceof ConfigError ? error.message : ((error as Error).stack ?? String(error));
    console.error(`ERROR ${message}`);
    process.exitCode = 1;
  }
}
