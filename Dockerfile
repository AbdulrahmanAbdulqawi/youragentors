# DevCrew orchestrator. Node 24 runs the TypeScript sources directly,
# so there is no build stage.
FROM node:24-slim

# git is needed to list the files of the repository being indexed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && apt-get clean

# The Docker command line and its buildx plugin, from Docker's own image of them: the screen builds and runs test
# boxes with them in DevCrew's own Docker (the docker service in docker-compose.coolify.yml, over TLS). Without a
# Docker to talk to they do nothing, and DEVCREW_TEST_BOXES keeps test boxes off.
COPY --from=docker:28-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:28-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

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
# clones on a server. /scratch holds a test run's copy of the project while it
# runs, shared with DevCrew's own Docker at the same path (TMPDIR points here).
RUN mkdir -p /app/.cache /app/proposals /repos /scratch && chown node:node /app/.cache /app/proposals /repos /scratch

# Never run agents as root.
USER node

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["help"]
