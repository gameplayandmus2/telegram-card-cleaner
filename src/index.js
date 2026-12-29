const COMMANDS = new Set(["/карта", ".карта"]);
const MAX_AGE = 48 * 60 * 60;
const BATCH_SIZE = 15;
const CONCURRENCY = 5;

export function isCommand(text) {
  return typeof text === "string" && COMMANDS.has(text.trim().toLowerCase());
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function config(env) {
  const minutes = Number(env.DELETE_DELAY_MINUTES ?? "5");
  const chat = String(env.ALLOWED_CHAT_ID ?? "").trim();
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 2820) {
    throw new Error("DELETE_DELAY_MINUTES must be in (0, 2820]");
  }
  if (chat && (!/^-\d+$/.test(chat) || !Number.isSafeInteger(Number(chat)))) {
    throw new Error("ALLOWED_CHAT_ID must be a negative group ID or empty");
  }
  return { delay: Math.ceil(minutes * 60), chat };
}

function groupMessage(message, allowedChat) {
  return message &&
    ["group", "supergroup"].includes(message.chat?.type) &&
    Number.isSafeInteger(message.chat.id) &&
    Number.isSafeInteger(message.message_id) &&
    message.message_id > 0 &&
    !message.from?.is_bot &&
    (!allowedChat || String(message.chat.id) === allowedChat);
}

export async function handleWebhook(request, env) {
  if (!env.WEBHOOK_SECRET || !env.BOT_TOKEN) {
    console.error("Required Worker secrets are missing");
    return new Response("Not configured", { status: 503 });
  }
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (!update || typeof update !== "object") {
    return new Response("Invalid update", { status: 400 });
  }

  try {
    const { delay, chat } = config(env);
    const message = update.message;
    const edited = update.edited_message;

    // If a queued command was edited into ordinary text, cancel its deletion.
    // Edited ordinary messages are not scheduled as new commands.
    if (groupMessage(edited, chat) && !isCommand(edited.text)) {
      await env.DB.prepare(
        "DELETE FROM deletion_queue WHERE chat_id = ? AND message_id = ?"
      ).bind(edited.chat.id, edited.message_id).run();
    }

    if (groupMessage(message, chat) && isCommand(message.text) &&
        Number.isSafeInteger(message.date) && message.date > 0 &&
        message.date + MAX_AGE > nowSeconds()) {
      // The composite key makes Telegram retries idempotent while queued.
      await env.DB.prepare(
        "INSERT OR IGNORE INTO deletion_queue (chat_id, message_id, due_at, expires_at) VALUES (?, ?, ?, ?)"
      ).bind(message.chat.id, message.message_id,
        message.date + delay, message.date + MAX_AGE).run();
      console.log("Queued", { chat_id: message.chat.id, message_id: message.message_id });
    }
    return new Response("OK");
  } catch {
    // Non-2xx tells Telegram to retry. Do not log request data or secrets.
    console.error("Webhook processing failed; check D1 and Worker configuration");
    return new Response("Temporary failure", { status: 503 });
  }
}

async function deleteFromTelegram(env, row, fetcher) {
  try {
    const response = await fetcher(
      `https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: row.chat_id, message_id: row.message_id }),
        signal: AbortSignal.timeout(8000)
      }
    );
    let data;
    try { data = await response.json(); } catch { data = {}; }
    if (response.ok && data.ok === true) return { type: "done" };

    const code = Number(data.error_code ?? response.status);
    const description = String(data.description ?? "").toLowerCase();
    if (code === 400 && description.includes("message to delete not found")) {
      return { type: "done" };
    }
    if (code === 429) {
      const retry = Number(data.parameters?.retry_after);
      return { type: "retry", code, seconds: Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 60 };
    }
    // Retry network errors, temporary API errors and missing rights/token.
    // Telegram will no longer allow deletion after 48 hours.
    return { type: "retry", code };
  } catch {
    // The URL contains the bot token; never log raw fetch errors.
    return { type: "retry", code: "network" };
  }
}

export async function processQueue(env, fetcher = fetch, now = nowSeconds()) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is missing");
  const { chat } = config(env);
  const { results = [] } = await env.DB.prepare(
    "SELECT chat_id, message_id, due_at, expires_at, attempts FROM deletion_queue WHERE due_at <= ? ORDER BY due_at LIMIT ?"
  ).bind(now, BATCH_SIZE).all();

  for (let i = 0; i < results.length; i += CONCURRENCY) {
    const chunk = results.slice(i, i + CONCURRENCY);
    const outcomes = await Promise.all(chunk.map(async row => {
      if (row.expires_at <= now || (chat && String(row.chat_id) !== chat)) {
        return { row, result: { type: "expired_or_disallowed" } };
      }
      return { row, result: await deleteFromTelegram(env, row, fetcher) };
    }));

    const statements = outcomes.map(({ row, result }) => {
      if (result.type !== "retry") {
        console.log(result.type, { chat_id: row.chat_id, message_id: row.message_id });
        return env.DB.prepare(
          "DELETE FROM deletion_queue WHERE chat_id = ? AND message_id = ?"
        ).bind(row.chat_id, row.message_id);
      }
      const backoff = Math.min(900, 60 * 2 ** Math.min(row.attempts, 4));
      const next = Math.min(row.expires_at, now + Math.max(backoff, result.seconds ?? 0));
      console.warn("Retry scheduled", { chat_id: row.chat_id, message_id: row.message_id, code: result.code });
      return env.DB.prepare(
        "UPDATE deletion_queue SET attempts = attempts + 1, due_at = ? WHERE chat_id = ? AND message_id = ?"
      ).bind(next, row.chat_id, row.message_id);
    });
    if (statements.length) await env.DB.batch(statements);

    // Avoid sending another batch immediately after Telegram rate-limits us.
    if (outcomes.some(({ result }) => result.code === 429)) break;
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/" && request.method === "GET") return new Response("Card Cleaner is running");
    if (path !== "/webhook") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    return handleWebhook(request, env);
  },
  async scheduled(_controller, env) {
    await processQueue(env);
  }
};
