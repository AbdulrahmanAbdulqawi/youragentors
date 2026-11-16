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

# The embedding model is downloaded here on first use. It is a volume in
# docker-compose.yml, so the download happens once.
RUN mkdir -p /app/.cache && chown node:node /app/.cache

# Never run agents as root.
USER node

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["help"]
