# DevCrew orchestrator. Node 24 runs the TypeScript sources directly,
# so there is no build stage.
FROM node:24-slim

# git is needed to list the files of the repository being indexed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && apt-get clean

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
# The screen's page, for the serve command.
COPY web ./web
# The learning section's practice project, its bugs and their fixes (src/practice.ts reads them; each lesson works in
# its own copy under .cache). src/dockerfile.test.ts fails when a folder the code reads is missing here.
COPY practice ./practice

# Folders DevCrew writes, each a volume in docker-compose.coolify.yml:
# .cache holds the embedding model (downloaded on first use) and the screen's
# jobs, proposals the implementer's proposals, and /repos the projects'
# clones on a server.
RUN mkdir -p /app/.cache /app/proposals /repos && chown node:node /app/.cache /app/proposals /repos

# Never run agents as root.
USER node

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["help"]
