import { Container } from "@cloudflare/containers";

interface Env {
  PROPSTRADE_CONTAINER: DurableObjectNamespace<PropstradeContainer>;
  DB: D1Database;
  APP_ORIGIN: string;
  PUBLIC_ORIGIN: string;
  SOLANA_CLUSTER: string;
  ORDER_FEE_USDC: string;
  ORDER_FEE_BPS: string;
  TRUST_PROXY_HOPS: string;
  PROGRAM_ID: string;
  GMTRADE_DEPLOY_SLOT: string;
  SESSION_SECRET: string;
  ADMIN_API_TOKEN: string;
  RPC_URL: string;
  RISK_AUTHORITY_KEYPAIR: string;
  KYC_AUTHORITY_KEYPAIR: string;
  STATE_BRIDGE_SECRET: string;
  // Optional secrets the server reads when set (server/src/config.ts, modules/keeper/alerts.ts).
  RPC_WS_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  SENTRY_DSN?: string;
  HEARTBEAT_URL?: string;
}

/** The one container every request reaches (its Durable Object stays where it was first created). */
const CONTAINER_NAME = "primary-v3";
/** The snapshot streams the container keeps in D1 (schema.sql): the database, and its chart history apart from it. */
const SNAPSHOT_TABLES: Record<string, string> = { state: "pg_snapshots", candles: "candle_snapshots" };

export class PropstradeContainer extends Container<Env> {
  defaultPort = 8080;
  pingEndpoint = "ping/v1/health";
  sleepAfter = "30m";
  enableInternet = true;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      PORT: "8080",
      HOST: "0.0.0.0",
      NODE_ENV: "production",
      DATABASE_URL: "postgres://postgres@127.0.0.1:5432/railway",
      APP_ORIGIN: env.APP_ORIGIN,
      SOLANA_CLUSTER: env.SOLANA_CLUSTER,
      ORDER_FEE_USDC: env.ORDER_FEE_USDC,
      ORDER_FEE_BPS: env.ORDER_FEE_BPS,
      TRUST_PROXY_HOPS: env.TRUST_PROXY_HOPS,
      PROGRAM_ID: env.PROGRAM_ID,
      GMTRADE_DEPLOY_SLOT: env.GMTRADE_DEPLOY_SLOT,
      STATE_BRIDGE_URL: `${env.PUBLIC_ORIGIN}/__state`,
      ...(env.STATE_BRIDGE_SECRET ? { STATE_BRIDGE_SECRET: env.STATE_BRIDGE_SECRET } : {}),
      ...(env.SESSION_SECRET ? { SESSION_SECRET: env.SESSION_SECRET } : {}),
      ...(env.ADMIN_API_TOKEN ? { ADMIN_API_TOKEN: env.ADMIN_API_TOKEN } : {}),
      ...(env.RPC_URL ? { RPC_URL: env.RPC_URL } : {}),
      ...(env.RISK_AUTHORITY_KEYPAIR ? { RISK_AUTHORITY_KEYPAIR: env.RISK_AUTHORITY_KEYPAIR } : {}),
      ...(env.KYC_AUTHORITY_KEYPAIR ? { KYC_AUTHORITY_KEYPAIR: env.KYC_AUTHORITY_KEYPAIR } : {}),
      ...(env.RPC_WS_URL ? { RPC_WS_URL: env.RPC_WS_URL } : {}),
      ...(env.TELEGRAM_BOT_TOKEN ? { TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN } : {}),
      ...(env.TELEGRAM_CHAT_ID ? { TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID } : {}),
      ...(env.SENTRY_DSN ? { SENTRY_DSN: env.SENTRY_DSN } : {}),
      ...(env.HEARTBEAT_URL ? { HEARTBEAT_URL: env.HEARTBEAT_URL } : {}),
    };
  }
}

async function handleStateBridge(request: Request, env: Env, url: URL, subPath: string): Promise<Response> {
  const auth = request.headers.get("authorization") || "";
  if (!env.STATE_BRIDGE_SECRET || auth !== `Bearer ${env.STATE_BRIDGE_SECRET}`) {
    return new Response("Not found", { status: 404 });
  }
  // The paged protocol (kind, from/limit/generation, offset/total) is served under /v2/: a Worker without it (a rollback
  // to the first version) answers 404 there, so a newer container fails before writing instead of being misread. The
  // first paths stay, for the state stream, for an older container.
  const v2 = subPath.startsWith("/v2/");
  if (v2) subPath = subPath.slice(3);
  const table = SNAPSHOT_TABLES[(v2 && url.searchParams.get("kind")) || "state"];
  if (!table) return new Response("Not found", { status: 404 });

  // A large snapshot travels in parts (a Worker holds a whole request or response in its 128 MB): /latest answers
  // the chunks from `from` (at most `limit`) of one complete generation, `generation` pinning it after the first part.
  if (subPath === "/latest" && request.method === "GET") {
    const wanted = url.searchParams.get("generation");
    const meta = await env.DB.prepare(
      `SELECT generation, total_chunks, sha256, created_at FROM ${table} WHERE generation = coalesce(?, generation) GROUP BY generation HAVING count(*) = max(total_chunks) AND count(DISTINCT sha256) = 1 ORDER BY generation DESC LIMIT 1`,
    )
      .bind(wanted ? Number(wanted) : null)
      .first<{ generation: number; total_chunks: number; sha256: string; created_at: string }>();
    if (!meta) {
      // Rows without a complete generation are not "no snapshot": the container must not boot an empty database.
      const any = await env.DB.prepare(`SELECT 1 FROM ${table} LIMIT 1`).first();
      return Response.json({ found: false, incomplete: any !== null });
    }
    const rows = (
      await env.DB.prepare(`SELECT chunk, data FROM ${table} WHERE generation = ? AND chunk >= ? ORDER BY chunk ASC LIMIT ?`)
        .bind(meta.generation, Number(url.searchParams.get("from")) || 0, Number(url.searchParams.get("limit")) || -1)
        .all<{ chunk: number; data: string }>()
    ).results;
    return Response.json({
      found: true,
      generation: meta.generation,
      totalChunks: meta.total_chunks,
      sha256: meta.sha256,
      createdAt: meta.created_at,
      chunks: rows.map((r) => r.data),
    });
  }

  // The first part of an upload allocates the generation; later parts name it with their offset. A generation is
  // complete (and /latest can pick it) once all `total` chunks are in, all of one snapshot (one sha256).
  if (subPath === "/upload" && request.method === "POST") {
    const body = (await request.json()) as {
      sha256: string;
      chunks: string[];
      generation?: number;
      offset?: number;
      total?: number;
    };
    if (!body?.sha256 || !Array.isArray(body.chunks) || !body.chunks.length) {
      return Response.json({ error: "Invalid snapshot" }, { status: 400 });
    }
    const offset = body.offset ?? 0;
    const total = body.total ?? body.chunks.length;
    const stmts: D1PreparedStatement[] = [];
    let generation = body.generation;
    if (generation === undefined) {
      const latest = await env.DB.prepare(`SELECT max(generation) AS g FROM ${table}`).first<{ g: number | null }>();
      generation = (latest?.g || 0) + 1;
    }
    const now = new Date().toISOString();
    for (const [idx, data] of body.chunks.entries()) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO ${table} (generation, chunk, total_chunks, sha256, created_at, data) VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(generation, offset + idx, total, body.sha256, now, data),
      );
    }
    // Once this part completes its generation: keep the latest 3 complete generations (and nothing older, finished or
    // not) to keep D1 compact. An unfinished upload never removes a complete snapshot.
    if (offset + body.chunks.length === total) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM ${table} WHERE generation < (SELECT min(generation) FROM (SELECT generation FROM ${table} GROUP BY generation HAVING count(*) = max(total_chunks) AND count(DISTINCT sha256) = 1 ORDER BY generation DESC LIMIT 3))`,
        ),
      );
    }
    await env.DB.batch(stmts);
    return Response.json({ ok: true, generation, chunks: body.chunks.length });
  }

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__state/")) {
      return handleStateBridge(request, env, url, url.pathname.slice(8));
    }
    const id = env.PROPSTRADE_CONTAINER.idFromName(CONTAINER_NAME);
    const container = env.PROPSTRADE_CONTAINER.get(id);
    // The server trusts this one hop (TRUST_PROXY_HOPS=1): X-Forwarded-For carries only CF-Connecting-IP, which
    // Cloudflare sets itself (a client-sent one is refused, error 1000), and the Pages Function passes through its
    // service binding, so a client-sent X-Forwarded-For never becomes the server's req.ip.
    const headers = new Headers(request.headers);
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("x-forwarded-for", ip);
    else headers.delete("x-forwarded-for");
    // @cloudflare/containers routes on this header (Container.fetch): only this Worker picks the port.
    headers.delete("cf-container-target-port");
    return container.fetch(new Request(request, { headers }));
  },

  // Every 5 minutes (wrangler.jsonc triggers): a proxied request renews sleepAfter, so the container (keeper, sim and
  // chain loops included) never sleeps, and it starts again after a crash without waiting for a visitor.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const container = env.PROPSTRADE_CONTAINER.get(env.PROPSTRADE_CONTAINER.idFromName(CONTAINER_NAME));
    ctx.waitUntil(
      container.fetch(new Request("http://container/v1/health")).then(async (res) => {
        await res.text();
        if (!res.ok) console.error(`keep-awake: /v1/health answered ${res.status}`);
      }),
    );
  },
};
