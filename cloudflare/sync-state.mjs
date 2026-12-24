import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';

const BRIDGE_URL = (process.env.STATE_BRIDGE_URL || '').replace(/\/+$/, '');
const BRIDGE_SECRET = process.env.STATE_BRIDGE_SECRET || '';
const DB_NAME = 'railway';
const PSQL = ['-U', 'postgres', '-h', '127.0.0.1', '-d', DB_NAME];
const CHUNK_SIZE = 64_000;
// Chunks per bridge request (about 4 MB): the Worker holds a whole request or response in its 128 MB.
const PART_CHUNKS = 64;

// Chart history (candle_windows) is its own snapshot stream: tens of MB of JSON, so it is dumped every hour and at
// shutdown instead of riding every 15 s database backup (whose pg_dump it would push past its buffer within days).
// Only what the history backfill keeps (marketdata/index.ts BACKFILL_BARS: 1,000 bars of 5m/15m, 2,000 of the others,
// plus a 300-bar page) and every series' latest window; the backfill refetches anything older on demand.
const CANDLE_COLS = 'symbol, resolution, start_time, end_time, candles, fetched_at, settled';
const CANDLE_ROWS = `SELECT ${CANDLE_COLS} FROM candle_windows WHERE NOT settled
  OR end_time >= extract(epoch FROM now())::bigint - resolution * CASE WHEN resolution <= 900 THEN 1300 ELSE 2300 END`;
const CANDLES_EVERY_MS = 60 * 60_000;
// Simplification: a bigger history snapshot is skipped (logged); tighten CANDLE_ROWS if that is ever seen.
const CANDLES_MAX_GZ = 64 * 1024 * 1024;
// Written once this container's history restore has finished: until then a history backup would replace the stored
// history with the part restored so far.
const CANDLES_RESTORED = '/tmp/candles-restored';
const DUMP_BUFFER = 512 * 1024 * 1024;

function headers() {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${BRIDGE_SECRET}`,
  };
}

function getWriteCounter() {
  const out = execFileSync(
    'psql',
    [
      ...PSQL, '-tAc',
      "SELECT coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0) FROM pg_stat_user_tables WHERE relname NOT IN ('price_bars', 'candle_windows')",
    ],
    { encoding: 'utf8' },
  ).trim();
  return out || '0';
}

/** The newest complete snapshot of `kind`, read in parts of one generation; null when there is none. A database
 *  stream with rows but no complete generation throws: booting empty would then back the empty database up. */
async function fetchLatest(kind) {
  let meta = null;
  const chunks = [];
  do {
    const pin = meta ? `&generation=${meta.generation}` : '';
    const res = await fetch(`${BRIDGE_URL}/v2/latest?kind=${kind}&from=${chunks.length}&limit=${PART_CHUNKS}${pin}`, {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${kind} restore fetch failed: HTTP ${res.status}`);
    const page = await res.json();
    if (!page.found) {
      if (meta) throw new Error(`${kind} snapshot generation ${meta.generation} vanished while being read`);
      if (page.incomplete && kind === 'state') throw new Error('state snapshots exist in D1 but none is complete');
      return null;
    }
    if (!page.chunks.length) throw new Error(`${kind} snapshot generation ${page.generation} ended at chunk ${chunks.length}`);
    meta ??= page;
    chunks.push(...page.chunks);
  } while (chunks.length < meta.totalChunks);
  const gz = Buffer.from(chunks.join(''), 'base64');
  const sha = createHash('sha256').update(gz).digest('hex');
  if (sha !== meta.sha256) {
    throw new Error(`${kind} snapshot checksum mismatch: expected ${meta.sha256}, got ${sha}`);
  }
  return { generation: meta.generation, gz, sha };
}

/** Uploads one snapshot of `kind` in parts; the first allocates its generation. */
async function upload(kind, gz, sha) {
  const b64 = gz.toString('base64');
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK_SIZE) {
    chunks.push(b64.slice(i, i + CHUNK_SIZE));
  }
  let generation;
  for (let offset = 0; offset < chunks.length; offset += PART_CHUNKS) {
    const res = await fetch(`${BRIDGE_URL}/v2/upload?kind=${kind}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ sha256: sha, chunks: chunks.slice(offset, offset + PART_CHUNKS), offset, total: chunks.length, generation }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${kind} backup upload failed: HTTP ${res.status}`);
    ({ generation } = await res.json());
  }
  return { generation, chunks: chunks.length };
}

async function restore() {
  if (!BRIDGE_URL || !BRIDGE_SECRET) {
    console.log('[state] bridge not configured; skipping restore');
    return;
  }
  const snap = await fetchLatest('state');
  if (!snap) {
    console.log('[state] no snapshot found in D1; fresh database');
    return;
  }
  const sql = gunzipSync(snap.gz);
  execFileSync('psql', [...PSQL, '-v', 'ON_ERROR_STOP=0', '-q'], {
    input: sql,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  console.log(`[state] restored generation ${snap.generation} (${sql.length} bytes SQL, sha=${snap.sha.slice(0, 12)})`);
}

/** Puts the stored chart history back beside the running server: copied into a temporary table first, so the windows
 *  the server has written since boot win, and the stored rows travel as COPY data, never as SQL. History backups wait
 *  for it: it is retried a few times, then given up (logged), and the backups go on from what this container fetches. */
async function restoreCandles() {
  if (!BRIDGE_URL || !BRIDGE_SECRET) return;
  for (let attempt = 1; ; attempt++) {
    try {
      const snap = await fetchLatest('candles');
      if (snap) {
        const rows = gunzipSync(snap.gz);
        execFileSync('psql', [
          ...PSQL, '-1', '-q', '-v', 'ON_ERROR_STOP=1',
          '-c', 'CREATE TEMP TABLE restored_candles (LIKE candle_windows) ON COMMIT DROP',
          '-c', `COPY restored_candles (${CANDLE_COLS}) FROM STDIN`,
          '-c', `INSERT INTO candle_windows (${CANDLE_COLS}) SELECT ${CANDLE_COLS} FROM restored_candles ON CONFLICT DO NOTHING`,
        ], { input: rows, stdio: ['pipe', 'ignore', 'pipe'] });
        console.log(`[state] restored chart history generation ${snap.generation} (${rows.length} bytes, sha=${snap.sha.slice(0, 12)})`);
      } else {
        console.log('[state] no chart history snapshot in D1');
      }
      break;
    } catch (e) {
      if (attempt >= 5) {
        console.error('[state] chart history restore FAILED 5 times, giving up; the next history backup replaces it:', e?.message || e);
        break;
      }
      console.error('[state] chart history restore failed, retrying in 60 s:', e?.message || e);
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
  }
  writeFileSync(CANDLES_RESTORED, '');
}

let lastSha = '';
let lastCounter = '';
let lastCandlesAt = 0;

async function backup(force = false) {
  if (!BRIDGE_URL || !BRIDGE_SECRET) return;
  const counter = getWriteCounter();
  if (!force && lastCounter && counter === lastCounter) return;
  const sql = execFileSync(
    'pg_dump',
    [
      '-U', 'postgres', '-h', '127.0.0.1',
      '--clean', '--if-exists',
      '--exclude-table-data=candle_windows',
      '--exclude-table-data=price_bars',
      DB_NAME,
    ],
    { maxBuffer: DUMP_BUFFER },
  );
  const gz = gzipSync(sql, { level: 6 });
  const sha = createHash('sha256').update(gz).digest('hex');
  if (force || sha !== lastSha) {
    const out = await upload('state', gz, sha);
    lastSha = sha;
    console.log(`[state] backed up generation ${out.generation} (${out.chunks} chunks, ${gz.length} B gz, sha=${sha.slice(0, 12)})`);
  }
  lastCounter = counter; // only once stored: a failed upload is tried again at the next tick
}

async function backupCandles(force = false) {
  if (!BRIDGE_URL || !BRIDGE_SECRET || !existsSync(CANDLES_RESTORED)) return;
  if (!force && Date.now() - lastCandlesAt < CANDLES_EVERY_MS) return;
  lastCandlesAt = Date.now();
  const rows = execFileSync('psql', [...PSQL, '-c', `COPY (${CANDLE_ROWS}) TO STDOUT`], { maxBuffer: DUMP_BUFFER });
  if (!rows.length) return;
  const gz = gzipSync(rows, { level: 6 });
  if (gz.length > CANDLES_MAX_GZ) {
    console.error(`[state] chart history snapshot skipped: ${gz.length} B gz is over ${CANDLES_MAX_GZ}`);
    return;
  }
  const sha = createHash('sha256').update(gz).digest('hex');
  const out = await upload('candles', gz, sha);
  console.log(`[state] backed up chart history generation ${out.generation} (${out.chunks} chunks, ${gz.length} B gz, sha=${sha.slice(0, 12)})`);
}

const cmd = process.argv[2];
if (cmd === 'restore') {
  await restore();
} else if (cmd === 'restore-candles') {
  await restoreCandles();
} else if (cmd === 'backup') {
  await backup(process.argv.includes('--force'));
} else if (cmd === 'backup-candles') {
  await backupCandles(process.argv.includes('--force'));
} else if (cmd === 'watch') {
  lastCounter = getWriteCounter();
  lastCandlesAt = Date.now();
  // One guard per stream: never two runs of one at once, and an hour's history upload never holds up the database's.
  const guarded = (what, run) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      try {
        await run();
      } catch (e) {
        console.error(`[state] periodic ${what} error:`, e?.message || e);
      } finally {
        busy = false;
      }
    };
  };
  const state = guarded('backup', () => backup(false));
  const candles = guarded('chart history backup', () => backupCandles(false));
  setInterval(() => {
    state();
    candles();
  }, 15_000);
}
