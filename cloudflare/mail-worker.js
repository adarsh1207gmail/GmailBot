// Gmail Wallet - catch-all recovery mailboxes on your own domain (unlimited addresses).
//
// Cloudflare Email Routing sends EVERY mail for *@yourdomain to this Worker (catch-all -> "Send to a Worker").
// The Worker stores it in a D1 database; the bot reads it over HTTPS with a secret token.
// Nothing ever needs to be "created": any address on the domain works the moment the bot hands it out.
//
// Bindings (Worker -> Settings):
//   D1 database  : variable name  DB
//   Secret       : API_TOKEN      (a long random string - the same value goes into the bot's CFMAIL_TOKEN)
//   Variable     : KEEP_DAYS      (optional, default 60 - older mails are deleted by the daily cron)
// Bot endpoints (need  Authorization: Bearer <API_TOKEN>):
//   GET  /messages?to=<address>&since=<unix ms>&limit=<n>   newest first: id, rcpt, mail_from, subject, received_at
//   GET  /message?id=<id>                                    one mail with its full raw MIME source
//   GET  /stats                                              mail count + newest time
//   POST /links  {"to": ["a@domain", ...]}                   private inbox link token for each address
//   POST /block  {"to": "a@domain"} or {"token": "<token>"}  kills that address's link (a new one is made next time)
// Public:
//   GET /health                                              {"ok": true}
//   GET /i/<token>                                           private inbox page of ONE address (anyone with the link)
//   GET /i/<token>/list   GET /i/<token>/raw?id=<id>         data for that page

const MAX_RAW = 900000; // characters kept per mail (Google mails are ~20-80 KB)
const PAGE_URL = "https://raw.githubusercontent.com/adarsh1207gmail/gmailbot/main/cloudflare/inbox.html";
const TOKEN_RE = /^[A-Za-z0-9]{24}$/;

let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS mails (id INTEGER PRIMARY KEY AUTOINCREMENT, rcpt TEXT NOT NULL, mail_from TEXT, subject TEXT, received_at INTEGER NOT NULL, raw TEXT)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS mails_rcpt ON mails (rcpt, id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS mails_time ON mails (received_at)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS links (token TEXT PRIMARY KEY, rcpt TEXT NOT NULL, created_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS link_ver (rcpt TEXT PRIMARY KEY, ver INTEGER NOT NULL DEFAULT 0)"),
  ]);
  ready = true;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

// the private link of an address: HMAC(API_TOKEN, address [+ version]) -> 24 letters/digits. The same address always gets
// the same link, until /block raises its version - then the old link is dead and the next one is new.
async function tokenFor(env, rcpt, ver = 0) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.API_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("inbox:" + rcpt + (ver ? ":" + ver : ""))));
  const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < 24; i++) s += A[sig[i] % 62];
  return s;
}

async function versions(env, list) {
  const out = {};
  if (!list.length) return out;
  const { results } = await env.DB.prepare(`SELECT rcpt, ver FROM link_ver WHERE rcpt IN (${list.map((_, i) => "?" + (i + 1)).join(",")})`)
    .bind(...list).all();
  for (const r of results || []) out[r.rcpt] = r.ver || 0;
  return out;
}

async function saveLink(env, rcpt) {
  const token = await tokenFor(env, rcpt, (await versions(env, [rcpt]))[rcpt] || 0);
  await env.DB.prepare("INSERT OR IGNORE INTO links (token, rcpt, created_at) VALUES (?1, ?2, ?3)").bind(token, rcpt, Date.now()).run();
  return token;
}

const PUBLIC = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src https://fonts.gstatic.com; img-src * data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'";

let pageCache = { at: 0, html: "" };
async function inboxPage() {
  if (pageCache.html && Date.now() - pageCache.at < 60000) return pageCache.html;
  try {
    const r = await fetch(PAGE_URL, { cf: { cacheTtl: 60 } });
    if (r.ok) pageCache = { at: Date.now(), html: await r.text() };
  } catch (e) {}
  return pageCache.html || "<!doctype html><meta charset=utf-8><title>Inbox</title><p style='font-family:sans-serif'>The inbox page could not load. Please try again in a minute.</p>";
}

async function publicRoute(url, env) {
  const m = url.pathname.match(/^\/i\/([^/]+)(\/list|\/raw)?\/?$/);
  if (!m || !TOKEN_RE.test(m[1])) return null;
  await init(env);
  const link = await env.DB.prepare("SELECT rcpt FROM links WHERE token = ?1").bind(m[1]).first();
  if (!link) {
    if (!m[2]) return new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Not found</title>" +
      "<body style='font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#334155;background:#f4f6fb'>" +
      "<div style='text-align:center'><div style='font-size:44px'>📭</div><h2 style='margin:8px 0 4px'>Link not found</h2><p>This inbox link is wrong or no longer exists.</p></div>",
      { status: 404, headers: { "content-type": "text/html; charset=utf-8", ...PUBLIC } });
    return json({ error: "not found" }, 404, PUBLIC);
  }
  const rcpt = link.rcpt;
  if (!m[2]) {
    return new Response(await inboxPage(), { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": PAGE_CSP, ...PUBLIC } });
  }
  if (m[2] === "/list") {
    const since = parseInt(url.searchParams.get("since") || "0", 10) || 0;
    const { results } = await env.DB.prepare(
      "SELECT id, mail_from, subject, received_at FROM mails WHERE rcpt = ?1 AND id > ?2 ORDER BY id DESC LIMIT 50"
    ).bind(rcpt, since).all();
    return json({ address: rcpt, messages: results || [], now: Date.now() }, 200, PUBLIC);
  }
  const id = parseInt(url.searchParams.get("id") || "0", 10) || 0;
  const row = await env.DB.prepare("SELECT raw FROM mails WHERE id = ?1 AND rcpt = ?2").bind(id, rcpt).first();
  if (!row) return json({ error: "not found" }, 404, PUBLIC);
  return new Response(row.raw || "", { headers: { "content-type": "text/plain; charset=utf-8", ...PUBLIC } });
}

export default {
  // a mail arrived for any address @yourdomain
  async email(message, env, ctx) {
    await init(env);
    const rcpt = String(message.to || "").trim().toLowerCase();
    let raw = await new Response(message.raw).text();
    if (raw.length > MAX_RAW) raw = raw.slice(0, MAX_RAW);
    await env.DB.prepare(
      "INSERT INTO mails (rcpt, mail_from, subject, received_at, raw) VALUES (?1, ?2, ?3, ?4, ?5)"
    )
      .bind(
        rcpt,
        message.headers.get("from") || message.from || "",
        message.headers.get("subject") || "",
        Date.now(),
        raw
      )
      .run();
    if (env.API_TOKEN) ctx.waitUntil(saveLink(env, rcpt).catch(() => {}));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname.startsWith("/i/") && request.method === "GET") {
      if (!env.API_TOKEN) return json({ error: "not configured" }, 503);
      const r = await publicRoute(url, env);
      if (r) return r;
      return json({ error: "not found" }, 404, PUBLIC);
    }
    const auth = request.headers.get("authorization") || "";
    if (!env.API_TOKEN || auth !== `Bearer ${env.API_TOKEN}`) return json({ error: "unauthorized" }, 401);
    await init(env);

    if (url.pathname === "/messages") {
      const to = (url.searchParams.get("to") || "").trim().toLowerCase();
      if (!to) return json({ error: "to is required" }, 400);
      const since = parseInt(url.searchParams.get("since") || "0", 10) || 0;
      const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 1), 300);
      const { results } = await env.DB.prepare(
        "SELECT id, rcpt, mail_from, subject, received_at FROM mails WHERE rcpt = ?1 AND received_at >= ?2 ORDER BY id DESC LIMIT ?3"
      )
        .bind(to, since, limit)
        .all();
      return json({ messages: results || [] });
    }

    if (url.pathname === "/message") {
      const id = parseInt(url.searchParams.get("id") || "0", 10) || 0;
      const row = await env.DB.prepare(
        "SELECT id, rcpt, mail_from, subject, received_at, raw FROM mails WHERE id = ?1"
      )
        .bind(id)
        .first();
      return row ? json(row) : json({ error: "not found" }, 404);
    }

    if (url.pathname === "/links" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const list = [...new Set((Array.isArray(body.to) ? body.to : [body.to]).map(a => String(a || "").trim().toLowerCase()).filter(a => /^[^@\s]+@[^@\s]+$/.test(a)))].slice(0, 2000);
      const out = {};
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50);
        const ver = await versions(env, part);
        const toks = await Promise.all(part.map(a => tokenFor(env, a, ver[a] || 0)));
        await env.DB.batch(part.map((a, k) =>
          env.DB.prepare("INSERT OR IGNORE INTO links (token, rcpt, created_at) VALUES (?1, ?2, ?3)").bind(toks[k], a, Date.now())));
        part.forEach((a, k) => (out[a] = toks[k]));
      }
      return json({ links: out, base: `${url.origin}/i/` });
    }

    if (url.pathname === "/block" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      let rcpt = String(body.to || "").trim().toLowerCase();
      if (!rcpt && TOKEN_RE.test(String(body.token || ""))) {
        const row = await env.DB.prepare("SELECT rcpt FROM links WHERE token = ?1").bind(String(body.token)).first();
        rcpt = row ? row.rcpt : "";
      }
      if (!rcpt) return json({ ok: false, error: "not found" });
      const res = await env.DB.batch([
        env.DB.prepare("DELETE FROM links WHERE rcpt = ?1").bind(rcpt),
        env.DB.prepare("INSERT INTO link_ver (rcpt, ver) VALUES (?1, 1) ON CONFLICT(rcpt) DO UPDATE SET ver = ver + 1").bind(rcpt),
      ]);
      return json({ ok: true, rcpt, removed: (res[0] && res[0].meta && res[0].meta.changes) || 0 });
    }

    if (url.pathname === "/stats") {
      const row = await env.DB.prepare("SELECT COUNT(*) AS mails, MAX(received_at) AS newest FROM mails").first();
      return json(row || {});
    }

    return json({ error: "not found" }, 404);
  },

  // daily cleanup (add a Cron Trigger, e.g. "0 3 * * *")
  async scheduled(event, env, ctx) {
    await init(env);
    const days = parseInt(env.KEEP_DAYS || "60", 10) || 60;
    await env.DB.prepare("DELETE FROM mails WHERE received_at < ?1")
      .bind(Date.now() - days * 86400000)
      .run();
  },
};
