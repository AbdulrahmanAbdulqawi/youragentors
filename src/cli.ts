// DevCrew command line. Commands are added as the MVP checklist lands
// (see PROGRESS.md).

import { ConfigError, loadConfig, redactConfig } from "./config.ts";

const usage = `Usage: npm run devcrew -- <command>

Commands:
  config    Validate the configuration and print it with secrets masked
`;

function main(argv: string[]): number {
  const [command] = argv;
  switch (command) {
    case "config":
      console.log(JSON.stringify(redactConfig(loadConfig()), null, 2));
      return 0;
    case undefined:
    case "help":
    case "--help":
      console.log(usage);
      return 0;
    default:
      console.error(`Unknown command: ${command}\n\n${usage}`);
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
