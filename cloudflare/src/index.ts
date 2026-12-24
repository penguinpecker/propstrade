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
}

export class PropstradeContainer extends Container<Env> {
  defaultPort = 8080;
  pingEndpoint = "ping/v1/health";
  sleepAfter = "30m";
  enableInternet = true;

  constructor(ctx: DurableObjectState, env: Env) {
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
    };
  }
}

async function handleStateBridge(request: Request, env: Env, subPath: string): Promise<Response> {
  const auth = request.headers.get("authorization") || "";
  if (!env.STATE_BRIDGE_SECRET || auth !== `Bearer ${env.STATE_BRIDGE_SECRET}`) {
    return new Response("Not found", { status: 404 });
  }

  if (subPath === "/latest" && request.method === "GET") {
    const meta = await env.DB.prepare(
      "SELECT generation, total_chunks, sha256, created_at FROM pg_snapshots GROUP BY generation HAVING count(*) = total_chunks ORDER BY generation DESC LIMIT 1",
    ).first<{ generation: number; total_chunks: number; sha256: string; created_at: string }>();
    if (!meta) return Response.json({ found: false });
    const rows = (
      await env.DB.prepare("SELECT chunk, data FROM pg_snapshots WHERE generation = ? ORDER BY chunk ASC")
        .bind(meta.generation)
        .all<{ chunk: number; data: string }>()
    ).results;
    return Response.json({
      found: true,
      generation: meta.generation,
      sha256: meta.sha256,
      createdAt: meta.created_at,
      chunks: rows.map((r) => r.data),
    });
  }

  if (subPath === "/upload" && request.method === "POST") {
    const body = (await request.json()) as {
      sha256: string;
      chunks: string[];
    };
    if (!body?.sha256 || !Array.isArray(body.chunks) || !body.chunks.length) {
      return Response.json({ error: "Invalid snapshot" }, { status: 400 });
    }
    const latest = await env.DB.prepare("SELECT max(generation) AS g FROM pg_snapshots").first<{ g: number | null }>();
    const nextGen = (latest?.g || 0) + 1;
    const now = new Date().toISOString();
    const stmts = body.chunks.map((data, idx) =>
      env.DB.prepare(
        "INSERT OR REPLACE INTO pg_snapshots (generation, chunk, total_chunks, sha256, created_at, data) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(nextGen, idx, body.chunks.length, body.sha256, now, data),
    );
    // Keep only the latest 3 generations to keep D1 compact.
    if (nextGen > 3) {
      stmts.push(env.DB.prepare("DELETE FROM pg_snapshots WHERE generation <= ?").bind(nextGen - 3));
    }
    await env.DB.batch(stmts);
    return Response.json({ ok: true, generation: nextGen, chunks: body.chunks.length });
  }

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__state/")) {
      return handleStateBridge(request, env, url.pathname.slice(8));
    }
    const id = env.PROPSTRADE_CONTAINER.idFromName("primary-v3");
    const container = env.PROPSTRADE_CONTAINER.get(id);
    const headers = new Headers(request.headers);
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) {
      const prev = headers.get("x-forwarded-for");
      headers.set("x-forwarded-for", prev ? `${prev}, ${ip}` : ip);
    }
    return container.fetch(new Request(request, { headers }));
  },
};
