"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Module = require("node:module");
const { createFakeDb } = require("../test-support/fakeDb");

let fake = createFakeDb();
const configPath = require.resolve("../src/config/firebase");
const configModule = new Module(configPath);
configModule.filename = configPath;
configModule.loaded = true;
configModule.exports = { db: { ref: (...args) => fake.db.ref(...args) } };
require.cache[configPath] = configModule;

const TOKEN = "123456:TEST-TOKEN";
process.env.TELEGRAM_BOT_TOKEN = TOKEN;
const { requireTelegramAuth, readPlayerAccount, PLAYER_ACCOUNT_FIELDS } = require("../src/auth/telegramAuth");

function signedInitData(user) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: "AAA",
    user: JSON.stringify(user)
  });
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(TOKEN).digest();
  params.set("hash", crypto.createHmac("sha256", secret).update(check).digest("hex"));
  return params.toString();
}

function run(userId) {
  const req = { headers: { "x-telegram-init-data": signedInitData({ id: userId, first_name: "T" }) } };
  const result = { status: null, body: null, nextCalled: false };
  const res = {
    status(code) { result.status = code; return this; },
    json(body) { result.body = body; return this; }
  };
  return requireTelegramAuth(req, res, () => { result.nextCalled = true; }).then(() => ({ req, ...result }));
}

const bigHistory = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["PB-" + i, { status: "charged", paidAt: i + 1 }]));

test("verified player passes auth using only field reads (history is never downloaded)", async () => {
  fake = createFakeDb({ players: { 77: {
    phoneVerified: true, phoneNumber: "+251911000000", displayName: "Abebe", firstName: "A",
    username: "abe", balance: 25, bonusBalance: 2, playBingoPayments: bigHistory, tournamentStuff: { x: 1 }
  } } });
  const out = await run(77);
  assert.equal(out.nextCalled, true);
  assert.deepEqual(out.req.playerAccount, {
    phoneVerified: true, phoneNumber: "+251911000000", displayName: "Abebe", firstName: "A",
    username: "abe", balance: 25, bonusBalance: 2
  });
  const reads = fake.paths("once").sort();
  assert.deepEqual(reads, PLAYER_ACCOUNT_FIELDS.map(f => "players/77/" + f).sort());
  assert.equal(reads.includes("players/77"), false);
});

test("unverified or missing players are still rejected with the same 403", async () => {
  fake = createFakeDb({ players: { 5: { phoneVerified: false, phoneNumber: "+251911000000" }, 6: { phoneVerified: true } } });
  for (const id of [5, 6, 404]) {
    const out = await run(id);
    assert.equal(out.nextCalled, false);
    assert.equal(out.status, 403);
    assert.match(out.body.error, /Phone verification is required/);
  }
});

test("readPlayerAccount returns null when none of the fields exist", async () => {
  fake = createFakeDb({});
  assert.equal(await readPlayerAccount("1"), null);
});
