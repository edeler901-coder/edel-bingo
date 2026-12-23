"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeDb } = require("../test-support/fakeDb");
const {
  parseArgs, matchTimestamp, planWalletArchive, planLedgerArchive, planSettlementArchive,
  applyOps, pageAccounts, runArchive
} = require("../scripts/archivePlayBingoHistory");

const NOW = 1766400000000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const quiet = { log() {}, error() {} };
const mid = (ageMs, tag) => "PB-" + (NOW - ageMs) + "-" + tag;

function seedDb() {
  const oldPay = mid(5 * DAY, "old001");
  const freshPay = mid(2 * HOUR, "new001");
  const currentId = mid(60000, "cur001");
  const pendingId = mid(3 * DAY, "pen001");
  return {
    ids: { oldPay, freshPay, currentId, pendingId },
    fake: createFakeDb({
      players: {
        100: {
          phoneNumber: "+251900000000", balance: 50, tournament: { rank: 3 },
          playBingoPayments: {
            [oldPay]: { status: "charged", total: 10, paidAt: NOW - 5 * DAY },
            [freshPay]: { status: "charged", total: 10, paidAt: NOW - 2 * HOUR },
            [currentId]: { status: "charged", total: 10, paidAt: NOW - 2 * DAY },
            [pendingId]: { status: "charged", total: 10, paidAt: NOW - 3 * DAY },
            "PB-no-timestamp": { status: "charged", total: 10 }
          },
          playBingoPayouts: { [oldPay]: { status: "paid", amount: 40, paidAt: NOW - 5 * DAY } }
        },
        101: { balance: 1 }
      },
      simulators: {
        SIM001: { isSimulator: true, accountType: "simulator", balance: 90,
          playBingoPayments: { [oldPay]: { status: "charged", total: 20, paidAt: NOW - 5 * DAY } } }
      },
      playBingoEngine: {
        currentMatch: { matchId: currentId, status: "countdown" },
        houseLedger: {
          total: 30,
          matches: {
            [oldPay]: { total: 10, receipts: { "entry-fee-100": 10 } },
            [freshPay]: { total: 8, receipts: { "entry-fee-100": 8 } },
            [currentId]: { total: 12, receipts: { "entry-fee-100": 12 } }
          }
        },
        settlements: {
          [oldPay]: { status: "settled", settledAt: NOW - 20 * DAY, match: { matchId: oldPay }, payouts: [{ telegramId: "100", amount: 40 }] },
          [freshPay]: { status: "settled", settledAt: NOW - HOUR, match: { matchId: freshPay } },
          [pendingId]: { status: "pending", createdAt: NOW - 30 * DAY, match: { matchId: pendingId } }
        }
      }
    })
  };
}

test("parseArgs defaults to a dry run with safe windows and validates input", () => {
  const o = parseArgs([]);
  assert.equal(o.apply, false);
  assert.equal(o.walletHours, 24);
  assert.equal(o.ledgerHours, 3);
  assert.equal(o.settlementDays, 7);
  assert.equal(parseArgs(["--apply", "--only=ledger"]).apply, true);
  assert.throws(() => parseArgs(["--wallet-hours=0"]));
  assert.throws(() => parseArgs(["--bogus"]));
  assert.throws(() => parseArgs(["--only=players"]));
});

test("matchTimestamp reads the creation time from a match id", () => {
  assert.equal(matchTimestamp("PB-1766300000000-ab12cd"), 1766300000000);
  assert.equal(matchTimestamp("not-a-match"), null);
});

test("wallet plan moves only old, unprotected, timestamped entries", () => {
  const { fake, ids } = seedDb();
  const plan = planWalletArchive("players", fake.get("players"), {
    now: NOW, cutoffMs: DAY, protectedMatchIds: new Set([ids.currentId, ids.pendingId])
  });
  const moved = plan.ops.map(op => op.originalPath).sort();
  assert.deepEqual(moved, [
    "players/100/playBingoPayments/" + ids.oldPay,
    "players/100/playBingoPayouts/" + ids.oldPay
  ].sort());
});

test("ledger plan keeps recent and current matches and reports totals", () => {
  const { fake, ids } = seedDb();
  const plan = planLedgerArchive(fake.get("playBingoEngine/houseLedger/matches"), {
    now: NOW, cutoffMs: 3 * HOUR, protectedMatchIds: new Set([ids.currentId])
  });
  assert.deepEqual(plan.ops.map(op => op.originalPath), ["playBingoEngine/houseLedger/matches/" + ids.oldPay]);
  assert.equal(plan.movedTotal, 10);
  assert.equal(plan.keptTotal, 20);
});

test("settlement plan never moves pending or recent records", () => {
  const { fake, ids } = seedDb();
  const plan = planSettlementArchive(fake.get("playBingoEngine/settlements"), {
    now: NOW, cutoffMs: 7 * DAY, protectedMatchIds: new Set([ids.pendingId])
  });
  assert.deepEqual(plan.ops.map(op => op.originalPath), ["playBingoEngine/settlements/" + ids.oldPay]);
});

test("dry run changes nothing", async () => {
  const { fake } = seedDb();
  const before = JSON.stringify({ p: fake.get("players"), s: fake.get("simulators"), e: fake.get("playBingoEngine") });
  const summary = await runArchive([], { database: fake.db, logger: quiet, now: NOW });
  assert.equal(summary.applied, 0);
  assert.ok(summary.wallets + summary.ledger + summary.settlements > 0);
  assert.equal(JSON.stringify({ p: fake.get("players"), s: fake.get("simulators"), e: fake.get("playBingoEngine") }), before);
  assert.equal(fake.get("playBingoArchive"), null);
  assert.equal(fake.calls.some(call => call.op === "update"), false);
});

test("apply moves old records into the archive with identical content and loses nothing", async () => {
  const { fake, ids } = seedDb();
  const original = {
    pay: fake.get("players/100/playBingoPayments/" + ids.oldPay),
    payout: fake.get("players/100/playBingoPayouts/" + ids.oldPay),
    sim: fake.get("simulators/SIM001/playBingoPayments/" + ids.oldPay),
    ledger: fake.get("playBingoEngine/houseLedger/matches/" + ids.oldPay),
    settlement: fake.get("playBingoEngine/settlements/" + ids.oldPay)
  };
  const ledgerTotalBefore = fake.get("playBingoEngine/houseLedger/total");

  await runArchive(["--apply"], { database: fake.db, logger: quiet, now: NOW });

  // archived copies are byte-for-byte equal
  assert.deepEqual(fake.get("playBingoArchive/wallets/players/100/playBingoPayments/" + ids.oldPay), original.pay);
  assert.deepEqual(fake.get("playBingoArchive/wallets/players/100/playBingoPayouts/" + ids.oldPay), original.payout);
  assert.deepEqual(fake.get("playBingoArchive/wallets/simulators/SIM001/playBingoPayments/" + ids.oldPay), original.sim);
  assert.deepEqual(fake.get("playBingoArchive/houseLedger/matches/" + ids.oldPay), original.ledger);
  assert.deepEqual(fake.get("playBingoArchive/settlements/" + ids.oldPay), original.settlement);
  // originals are gone from the hot nodes
  assert.equal(fake.get("players/100/playBingoPayments/" + ids.oldPay), null);
  assert.equal(fake.get("playBingoEngine/houseLedger/matches/" + ids.oldPay), null);
  assert.equal(fake.get("playBingoEngine/settlements/" + ids.oldPay), null);
  // recent, current, pending and timestamp-less records are untouched
  assert.ok(fake.get("players/100/playBingoPayments/" + ids.freshPay));
  assert.ok(fake.get("players/100/playBingoPayments/" + ids.currentId));
  assert.ok(fake.get("players/100/playBingoPayments/" + ids.pendingId));
  assert.ok(fake.get("players/100/playBingoPayments/PB-no-timestamp"));
  assert.ok(fake.get("playBingoEngine/houseLedger/matches/" + ids.currentId));
  assert.equal(fake.get("playBingoEngine/settlements/" + ids.pendingId).status, "pending");
  // money fields and unrelated data are untouched
  assert.equal(fake.get("players/100/balance"), 50);
  assert.deepEqual(fake.get("players/100/tournament"), { rank: 3 });
  assert.equal(fake.get("simulators/SIM001/balance"), 90);
  assert.equal(fake.get("playBingoEngine/houseLedger/total"), ledgerTotalBefore);
  // ledger conservation: live + archived match totals equal the original sum
  const live = Object.values(fake.get("playBingoEngine/houseLedger/matches")).reduce((s, m) => s + m.total, 0);
  const archived = Object.values(fake.get("playBingoArchive/houseLedger/matches")).reduce((s, m) => s + m.total, 0);
  assert.equal(live + archived, 30);
});

test("every cleared path is written to the archive in the SAME atomic update", async () => {
  const { fake } = seedDb();
  await runArchive(["--apply"], { database: fake.db, logger: quiet, now: NOW });
  const updates = fake.calls.filter(call => call.op === "update");
  assert.ok(updates.length > 0);
  for (const update of updates) {
    const cleared = update.updates.filter(key => !key.startsWith("playBingoArchive/"));
    const archived = update.updates.filter(key => key.startsWith("playBingoArchive/"));
    assert.equal(cleared.length, archived.length, "pairs must stay together");
  }
});

test("a second run after --apply finds nothing left to move", async () => {
  const { fake } = seedDb();
  await runArchive(["--apply"], { database: fake.db, logger: quiet, now: NOW });
  const again = await runArchive([], { database: fake.db, logger: quiet, now: NOW });
  assert.equal(again.wallets + again.ledger + again.settlements, 0);
});

test("applyOps keeps each move atomic across small batches", async () => {
  const fake = createFakeDb({ players: { 1: { playBingoPayments: { a: { paidAt: 1 }, b: { paidAt: 2 }, c: { paidAt: 3 } } } } });
  const ops = ["a", "b", "c"].map(k => ({
    archivePath: "playBingoArchive/x/" + k, originalPath: "players/1/playBingoPayments/" + k,
    value: fake.get("players/1/playBingoPayments/" + k), bytes: 10
  }));
  assert.equal(await applyOps(fake.db, ops, 2), 3);
  assert.equal(fake.calls.filter(c => c.op === "update").length, 2);
  assert.deepEqual(fake.get("playBingoArchive/x/b"), { paidAt: 2 });
  assert.equal(fake.get("players/1/playBingoPayments"), null);
});

test("pageAccounts walks every account exactly once across pages", async () => {
  const fake = createFakeDb({ players: Object.fromEntries(Array.from({ length: 7 }, (_, i) => ["u" + i, { n: i }])) });
  const seen = [];
  for await (const page of pageAccounts(fake.db, "players", 3)) seen.push(...Object.keys(page));
  assert.deepEqual(seen, ["u0", "u1", "u2", "u3", "u4", "u5", "u6"]);
});
