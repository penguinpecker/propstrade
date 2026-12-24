-- D1 propstrade-state-db: the snapshots the container writes through the Worker's /__state bridge (src/index.ts),
-- one stream per table (SNAPSHOT_TABLES). Apply with:
--   npx wrangler d1 execute propstrade-state-db --remote --file schema.sql
CREATE TABLE IF NOT EXISTS pg_snapshots (generation INTEGER NOT NULL, chunk INTEGER NOT NULL, total_chunks INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (generation, chunk));
CREATE TABLE IF NOT EXISTS candle_snapshots (generation INTEGER NOT NULL, chunk INTEGER NOT NULL, total_chunks INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (generation, chunk));
