"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { createFakeDb } = require("../test-support/fakeDb");

let fake = createFakeDb();
const configPath = require.resolve("../src/config/firebase");
const configModule = new Module(configPath);
configModule.filename = configPath;
configModule.loaded = true;
configModule.exports = { db: { ref: (...args) => fake.db.ref(...args) } };
require.cache[configPath] = configModule;

const {
  getWallet,
  checkBalance,
  collectMatchFees,
  settleMatchWinners,
  settleUnclaimedPrizePool
} = require("../src/services/playBingoPayments");

const MATCH = "playBingoEngine/currentMatch";
const LEDGER = "playBingoEngine/houseLedger";
const bigHistory = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [
  "PB-1700000000" + String(i).padStart(3, "0") + "-aaaaaa",
  { status: "charged", total: 10, paidAt: 1700000000000 + i }
]));

test("getWallet reads only the two balance fields, never the whole player record", async () => {
  fake = createFakeDb({ players: { 123: { balance: 40, bonusBalance: 5, phoneNumber: "+251900000000", playBingoPayments: bigHistory } } });
  const wallet = await getWallet("123");
  assert.deepEqual(wallet, { balance: 40, bonusBalance: 5 });
  assert.deepEqual(fake.paths("once").sort(), ["players/123/balance", "players/123/bonusBalance"]);
});

test("getWallet makes no database call when the request already loaded the account", async () => {
  fake = createFakeDb({});
  assert.deepEqual(await getWallet("123", { balance: "12.5", bonusBalance: 3 }), { balance: 12.5, bonusBalance: 3 });
  assert.equal(fake.calls.length, 0);
});

test("getWallet returns zeros for a missing player, as before", async () => {
  fake = createFakeDb({});
  assert.deepEqual(await getWallet("999"), { balance: 0, bonusBalance: 0 });
});

test("checkBalance keeps the same rule and message", async () => {
  fake = createFakeDb({ players: { 1: { balance: 15, bonusBalance: 0 } } });
  assert.deepEqual(await checkBalance("1", 1), { balance: 15, bonusBalance: 0 });
  await assert.rejects(checkBalance("1", 2), /Insufficient balance\. You need 20 Br for 2 cartelas\./);
  await assert.rejects(checkBalance("1", 3, { balance: 5, bonusBalance: 5 }), /You need 30 Br for 3 cartelas/);
});

test("recordHouseReceipt naming bug: unclaimed prize pool is recorded as house revenue", async () => {
  fake = createFakeDb({
    playBingoEngine: {
      currentMatch: { matchId: "PB-1766300000000-aaaaaa", status: "completed", prizePool: 16, winners: [], winner: null },
      houseLedger: { total: 4, matches: { "PB-1766200000000-bbbbbb": { total: 4, receipts: { "entry-fee-1": 4 } } } }
    }
  });
  const pool = await settleUnclaimedPrizePool(fake.get(MATCH));
  assert.equal(pool, 16);
  const ledger = fake.get(LEDGER);
  assert.equal(ledger.matches["PB-1766300000000-aaaaaa"].receipts["unclaimed-prize-pool"], 16);
  assert.equal(ledger.matches["PB-1766300000000-aaaaaa"].total, 16);
  assert.equal(ledger.total, 20);
  assert.equal(fake.get(MATCH).prizePoolAwardedToHouse, true);
  // Calling it again must not count the same pool twice.
  await settleUnclaimedPrizePool(fake.get(MATCH));
  assert.equal(fake.get(LEDGER).total, 20);
});

test("collectMatchFees still charges entry fees, splits house/prize and records receipts once", async () => {
  const matchId = "PB-1766300000000-cccccc";
  fake = createFakeDb({
    players: { 1: { balance: 50, bonusBalance: 0 }, 2: { balance: 5, bonusBalance: 5 } },
    playBingoEngine: {
      currentMatch: {
        matchId, status: "countdown", prizePool: 0, houseRevenue: 0,
        players: {
          1: { telegramId: "1", boardNumbers: [1] },
          2: { telegramId: "2", boardNumbers: [2] }
        }
      }
    }
  });
  const ready = await collectMatchFees(fake.get(MATCH));
  assert.equal(ready, true);
  assert.equal(fake.get("players/1/balance"), 40);
  assert.equal(fake.get("players/2/balance"), 0);
  assert.equal(fake.get("players/2/bonusBalance"), 0);
  assert.equal(fake.get("players/1/playBingoPayments/" + matchId + "/status"), "charged");
  const match = fake.get(MATCH);
  assert.equal(match.prizePool, 16);
  assert.equal(match.houseRevenue, 4);
  assert.equal(fake.get(LEDGER).total, 4);

  // Second pass is idempotent: no second charge, no second receipt.
  await collectMatchFees(fake.get(MATCH));
  assert.equal(fake.get("players/1/balance"), 40);
  assert.equal(fake.get(LEDGER).total, 4);
});

test("settleMatchWinners pays humans and Sims exactly once", async () => {
  const matchId = "PB-1766300000000-dddddd";
  fake = createFakeDb({
    players: { 1: { balance: 10 } },
    simulators: { SIM001: { isSimulator: true, accountType: "simulator", balance: 100 } }
  });
  const match = {
    matchId, prizePool: 100,
    winners: [
      { telegramId: "1" },
      { telegramId: "SIM001", isSimulator: true }
    ]
  };
  const first = await settleMatchWinners(match);
  assert.deepEqual(first, [{ telegramId: "1", amount: 50 }, { telegramId: "SIM001", amount: 50 }]);
  assert.equal(fake.get("players/1/balance"), 60);
  assert.equal(fake.get("simulators/SIM001/balance"), 150);
  assert.equal(fake.get("players/1/playBingoPayouts/" + matchId + "/status"), "paid");

  await settleMatchWinners(match);
  assert.equal(fake.get("players/1/balance"), 60);
  assert.equal(fake.get("simulators/SIM001/balance"), 150);
});
