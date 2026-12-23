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
// Endpoints (all need  Authorization: Bearer <API_TOKEN>, except /health):
//   GET /messages?to=<address>&since=<unix ms>&limit=<n>   newest first: id, rcpt, mail_from, subject, received_at
//   GET /message?id=<id>                                    one mail with its full raw MIME source
//   GET /stats                                              mail count + newest time
//   GET /health                                             {"ok": true}

const MAX_RAW = 900000; // characters kept per mail (Google mails are ~20-80 KB)

let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS mails (id INTEGER PRIMARY KEY AUTOINCREMENT, rcpt TEXT NOT NULL, mail_from TEXT, subject TEXT, received_at INTEGER NOT NULL, raw TEXT)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS mails_rcpt ON mails (rcpt, id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS mails_time ON mails (received_at)"),
  ]);
  ready = true;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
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
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true });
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
