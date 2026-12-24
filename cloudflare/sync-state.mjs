import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const BRIDGE_URL = (process.env.STATE_BRIDGE_URL || '').replace(/\/+$/, '');
const BRIDGE_SECRET = process.env.STATE_BRIDGE_SECRET || '';
const DB_NAME = 'railway';
const CHUNK_SIZE = 64_000;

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
      '-U', 'postgres', '-h', '127.0.0.1', '-d', DB_NAME, '-tAc',
      "SELECT coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0) FROM pg_stat_user_tables WHERE relname NOT IN ('price_bars', 'candle_windows')",
    ],
    { encoding: 'utf8' },
  ).trim();
  return out || '0';
}

async function restore() {
  if (!BRIDGE_URL || !BRIDGE_SECRET) {
    console.log('[state] bridge not configured; skipping restore');
    return;
  }
  const res = await fetch(`${BRIDGE_URL}/latest`, {
    headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`restore fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.found) {
    console.log('[state] no snapshot found in D1; fresh database');
    return;
  }
  const b64 = data.chunks.join('');
  const gz = Buffer.from(b64, 'base64');
  const sha = createHash('sha256').update(gz).digest('hex');
  if (sha !== data.sha256) {
    throw new Error(`snapshot checksum mismatch: expected ${data.sha256}, got ${sha}`);
  }
  const sql = gunzipSync(gz);
  execFileSync('psql', ['-U', 'postgres', '-h', '127.0.0.1', '-d', DB_NAME, '-v', 'ON_ERROR_STOP=0', '-q'], {
    input: sql,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  console.log(`[state] restored generation ${data.generation} (${sql.length} bytes SQL, sha=${sha.slice(0, 12)})`);
}

let lastSha = '';
let lastCounter = '';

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
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const gz = gzipSync(sql, { level: 6 });
  const sha = createHash('sha256').update(gz).digest('hex');
  lastCounter = counter;
  if (!force && sha === lastSha) return;
  const b64 = gz.toString('base64');
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK_SIZE) {
    chunks.push(b64.slice(i, i + CHUNK_SIZE));
  }
  const res = await fetch(`${BRIDGE_URL}/upload`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ sha256: sha, chunks }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`backup upload failed: HTTP ${res.status}`);
  const out = await res.json();
  lastSha = sha;
  console.log(`[state] backed up generation ${out.generation} (${chunks.length} chunks, ${gz.length} B gz, sha=${sha.slice(0, 12)})`);
}

const cmd = process.argv[2];
if (cmd === 'restore') {
  await restore();
} else if (cmd === 'backup') {
  await backup(process.argv.includes('--force'));
} else if (cmd === 'watch') {
  lastCounter = getWriteCounter();
  setInterval(async () => {
    try {
      await backup(false);
    } catch (e) {
      console.error('[state] periodic backup error:', e?.message || e);
    }
  }, 15_000);
}
