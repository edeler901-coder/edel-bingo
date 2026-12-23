"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { createFakeDb } = require("../test-support/fakeDb");

const configPath = require.resolve("../src/config/firebase");
const configModule = new Module(configPath);
configModule.filename = configPath;
configModule.loaded = true;
configModule.exports = { db: { ref() { throw new Error("not used"); } } };
require.cache[configPath] = configModule;

const { loadPendingSettlements } = require("../src/services/playBingoSettlementQueue");

const seed = () => createFakeDb({
  playBingoEngine: { settlements: {
    "PB-1-a": { status: "settled", match: { matchId: "PB-1-a" } },
    "PB-2-b": { status: "pending", match: { matchId: "PB-2-b" } },
    "PB-3-c": { status: "settled", match: { matchId: "PB-3-c" } },
    "PB-4-d": { status: "pending", match: { matchId: "PB-4-d" } }
  } }
});

test("only pending settlements are loaded, using a status query", async () => {
  const fake = seed();
  const result = await loadPendingSettlements({ database: fake.db, env: {} });
  assert.deepEqual(Object.keys(result).sort(), ["PB-2-b", "PB-4-d"]);
  const query = fake.calls.find(call => call.op === "query");
  assert.equal(query.path, "playBingoEngine/settlements");
  assert.equal(query.state.orderChild, "status");
  assert.equal(query.state.equal, "pending");
});

test("PLAY_BINGO_FULL_SETTLEMENT_SCAN=true restores the original full read", async () => {
  const fake = seed();
  const result = await loadPendingSettlements({ database: fake.db, env: { PLAY_BINGO_FULL_SETTLEMENT_SCAN: "true" } });
  assert.equal(Object.keys(result).length, 4);
  assert.equal(fake.calls.some(call => call.op === "query"), false);
});

test("returns an empty object when nothing is pending", async () => {
  const fake = createFakeDb({});
  assert.deepEqual(await loadPendingSettlements({ database: fake.db, env: {} }), {});
});
