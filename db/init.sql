-- Runs once, when the Postgres data volume is first created.
-- Tables are created by the orchestrator (item 4).
CREATE EXTENSION IF NOT EXISTS vector;
