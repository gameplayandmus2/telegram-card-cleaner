import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker, { isCommand, processQueue } from "../src/index.js";

const migration = readFileSync(new URL("../migrations/0001_queue.sql", import.meta.url), "utf8");
const now = Math.floor(Date.now() / 1000);

function setup(t, overrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  t.after(() => sqlite.close());
  function prepare(sql) {
    const statement = sqlite.prepare(sql);
    return {
      bind(...args) {
        return {
          async run() { return statement.run(...args); },
          async all() { return { results: statement.all(...args) }; }
        };
      }
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const env = {
    DB, BOT_TOKEN: "123:test", WEBHOOK_SECRET: "test-secret",
    DELETE_DELAY_MINUTES: "5", ALLOWED_CHAT_ID: "", ...overrides
  };
  const rows = () => sqlite.prepare("SELECT * FROM deletion_queue ORDER BY message_id").all();
  return { env, rows };
}

function update(text, overrides = {}, kind = "message") {
  return {
    [kind]: {
      chat: { id: -1001, type: "supergroup" },
      message_id: 1, date: now, from: { is_bot: false }, text, ...overrides
    }
  };
}
function send(env, data, secret = "test-secret") {
  return worker.fetch(new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": secret, "Content-Type": "application/json" },
    body: JSON.stringify(data)
  }), env);
}
function ok() { return Response.json({ ok: true, result: true }); }

test("only exact commands; trim and case-insensitive", () => {
  for (const text of ["/карта", ".карта", " /КАРТА ", ".Карта"]) assert.equal(isCommand(text), true);
  for (const text of ["карта", "/карта текст", "/карта@bot", "выдай .карта", null, undefined]) {
    assert.equal(isCommand(text), false);
  }
});
test("reject unauthorized webhook and ignore other routes", async t => {
  const { env, rows } = setup(t);
  assert.equal((await send(env, update("/карта"), "wrong")).status, 403);
  assert.equal((await worker.fetch(new Request("https://worker.example/"), env)).status, 200);
  assert.equal(rows().length, 0);
});
test("duplicate update, other chats, bots, ordinary text", async t => {
  const { env, rows } = setup(t, { ALLOWED_CHAT_ID: "-1001" });
  await send(env, update("/карта"));
  await send(env, update("/карта"));
  await send(env, update(".карта", { message_id: 2 }));
  await send(env, update(".карта", { message_id: 3, chat: { id: -1002, type: "group" } }));
  await send(env, update(".карта", { message_id: 4, chat: { id: 1, type: "private" } }));
  await send(env, update(".карта", { message_id: 5, from: { is_bot: true } }));
  await send(env, update("текст /карта", { message_id: 6 }));
  assert.deepEqual(rows().map(r => r.message_id), [1, 2]);
  assert.equal(rows()[0].due_at, now + 300);
});
test("edited command into ordinary message cancels deletion", async t => {
  const { env, rows } = setup(t);
  await send(env, update("/карта"));
  await send(env, update("обычный текст", {}, "edited_message"));
  assert.equal(rows().length, 0);
});
test("due only; successful deletion clears queue", async t => {
  const { env, rows } = setup(t);
  await send(env, update("/карта"));
  let calls = 0;
  const fetcher = async (_url, options) => {
    calls++;
    assert.deepEqual(JSON.parse(options.body), { chat_id: -1001, message_id: 1 });
    return ok();
  };
  await processQueue(env, fetcher, now + 299);
  assert.equal(calls, 0);
  await processQueue(env, fetcher, now + 300);
  assert.equal(calls, 1);
  assert.equal(rows().length, 0);
});
test("429 delays retry and later success removes row", async t => {
  const { env, rows } = setup(t);
  await send(env, update(".карта"));
  await processQueue(env, async () => Response.json({
    ok: false, error_code: 429, parameters: { retry_after: 120 }
  }, { status: 429 }), now + 300);
  assert.equal(rows()[0].attempts, 1);
  assert.equal(rows()[0].due_at, now + 420);
  await processQueue(env, async () => ok(), now + 420);
  assert.equal(rows().length, 0);
});
test("already missing, expired, network failure", async t => {
  const { env, rows } = setup(t);
  await send(env, update("/карта"));
  await send(env, update("/карта", { message_id: 2, date: now - 172799 }));
  await send(env, update("/карта", { message_id: 3 }));
  await processQueue(env, async (_url, options) => {
    const { message_id } = JSON.parse(options.body);
    assert.notEqual(message_id, 2);
    if (message_id === 3) throw new Error("network");
    return Response.json({ ok: false, error_code: 400, description: "Bad Request: message to delete not found" }, { status: 400 });
  }, now + 300);
  assert.deepEqual(rows().map(r => r.message_id), [3]);
  assert.equal(rows()[0].attempts, 1);
});
test("D1 error returns 503 so Telegram can retry", async t => {
  const { env } = setup(t, { DB: { prepare() { throw new Error("test"); } } });
  assert.equal((await send(env, update("/карта"))).status, 503);
});
