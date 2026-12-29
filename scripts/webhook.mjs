const [action, rawUrl] = process.argv.slice(2);
const token = process.env.BOT_TOKEN?.trim();
const secret = process.env.WEBHOOK_SECRET?.trim();

if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
  console.error("Set BOT_TOKEN in .dev.vars");
  process.exit(1);
}

let method, payload;
if (action === "set") {
  let url;
  try {
    url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    if (url.pathname !== "/" && url.pathname !== "/webhook") throw new Error();
    url.pathname = "/webhook";
  } catch {
    console.error("Usage: npm run webhook -- set https://YOUR-WORKER.workers.dev");
    process.exit(1);
  }
  if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    console.error("Set a valid WEBHOOK_SECRET in .dev.vars");
    process.exit(1);
  }
  method = "setWebhook";
  payload = {
    url: url.href,
    secret_token: secret,
    allowed_updates: ["message", "edited_message"],
    max_connections: 1,
    drop_pending_updates: false
  };
} else if (action === "info") {
  method = "getWebhookInfo";
  payload = {};
} else if (action === "delete") {
  method = "deleteWebhook";
  payload = { drop_pending_updates: false };
} else {
  console.error("Usage: npm run webhook -- set URL | info | delete");
  process.exit(1);
}

try {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    console.error("Telegram API rejected the request:", data.error_code ?? response.status);
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(data.result, null, 2));
  }
} catch {
  console.error("Telegram API request failed; check connectivity");
  process.exitCode = 1;
}
