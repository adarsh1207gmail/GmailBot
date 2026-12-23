// Gmail Wallet - Withdraw Mini App + relay to the bot.
//
// The bot runs behind NAT (no incoming connections), so it keeps ONE outgoing WebSocket open to this Worker
// (a Durable Object holds it). The Mini App page calls /api/<op>; the request is passed over that WebSocket to the
// bot, which checks Telegram's signed initData itself and answers. Nothing is stored here.
//
// Bindings:  RELAY       Durable Object namespace (class Relay, SQLite-backed)
//            RELAY_TOKEN secret - the bot connects with  Authorization: Bearer <RELAY_TOKEN>
// Routes:    GET  /            the Mini App page
//            POST /api/state   balance, methods, fees, history       (header x-init-data = Telegram.WebApp.initData)
//            POST /api/withdraw {method, detail}
//            GET  /bot         WebSocket for the bot (needs the token)
//            GET  /health      {"ok": true, "bot": true|false}
import { DurableObject } from "cloudflare:workers";

// The page itself lives in the repo (cloudflare/miniapp.html) - a git push updates it, no redeploy needed.
const PAGE_URL = "https://raw.githubusercontent.com/adarsh1207gmail/gmailbot/main/cloudflare/miniapp.html";

async function page(env) {
  const r = await fetch(env.PAGE_URL || PAGE_URL, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!r.ok) return new Response("The page is temporarily unavailable. Please try again.", { status: 502 });
  return new Response(await r.text(), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
const OPS = new Set(["state", "withdraw"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pending = new Map();
    this.seq = 0;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  bot() {
    const all = this.ctx.getWebSockets("bot");
    return all.length ? all[all.length - 1] : null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/bot") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      for (const old of this.ctx.getWebSockets("bot")) {
        try { old.close(1012, "replaced by a new connection"); } catch (e) {}
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ["bot"]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === "/status") return json({ ok: true, bot: !!this.bot() });

    // an API call from the Mini App -> the bot
    const ws = this.bot();
    if (!ws) return json({ ok: false, error: "offline" }, 503);
    const req = await request.json();
    const id = `${Date.now().toString(36)}-${++this.seq}`;
    const answer = new Promise((resolve) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: "offline" });
      }, 25000);
      this.pending.set(id, { resolve, t });
    });
    try {
      ws.send(JSON.stringify({ id, op: req.op, initData: req.initData, body: req.body || {} }));
    } catch (e) {
      const p = this.pending.get(id);
      if (p) { clearTimeout(p.t); this.pending.delete(id); }
      return json({ ok: false, error: "offline" }, 503);
    }
    const res = await answer;
    return json(res, res && res.error === "offline" ? 503 : 200);
  }

  async webSocketMessage(ws, message) {
    let m;
    try { m = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)); } catch (e) { return; }
    const p = m && this.pending.get(m.id);
    if (!p) return;
    clearTimeout(p.t);
    this.pending.delete(m.id);
    p.resolve(m.res || { ok: false, error: "Bad answer from the bot" });
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (e) {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, "error"); } catch (e) {}
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const relay = () => env.RELAY.get(env.RELAY.idFromName("main"));

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/withdraw")) {
      return page(env);
    }
    if (url.pathname === "/bot") {
      const auth = request.headers.get("authorization") || "";
      if (!env.RELAY_TOKEN || auth !== `Bearer ${env.RELAY_TOKEN}`) return new Response("unauthorized", { status: 401 });
      return relay().fetch(request);
    }
    if (url.pathname === "/health") {
      return relay().fetch("https://relay/status");
    }
    if (url.pathname.startsWith("/api/") && request.method === "POST") {
      const op = url.pathname.slice(5);
      if (!OPS.has(op)) return json({ ok: false, error: "not found" }, 404);
      const initData = request.headers.get("x-init-data") || "";
      if (!initData || initData.length > 4096) return json({ ok: false, error: "auth" }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      if (JSON.stringify(body).length > 2048) return json({ ok: false, error: "too large" }, 413);
      return relay().fetch("https://relay/api", { method: "POST", body: JSON.stringify({ op, initData, body }) });
    }
    return new Response("not found", { status: 404 });
  },
};
