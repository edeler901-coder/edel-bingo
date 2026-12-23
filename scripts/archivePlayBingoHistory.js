#!/usr/bin/env node
"use strict";

// Moves OLD Play Bingo history out of the nodes that the game reads and writes
// on every request, into playBingoArchive/. NOTHING IS DELETED: each removed
// path is written to the archive in the SAME atomic multi-path update, so a
// record is always in exactly one of the two places.
//
//   wallets      players/{id} and simulators/{id}: playBingoPayments and
//                playBingoPayouts entries older than --wallet-hours (24)
//   ledger       playBingoEngine/houseLedger/matches/{matchId} older than
//                --ledger-hours (3). houseLedger/total is never changed.
//   settlements  playBingoEngine/settlements/{matchId} that are "settled" and
//                older than --settlement-days (7). Pending ones never move.
//
// The game only ever looks up the CURRENT match id in these records, so moving
// older ones does not change any game, payout or wallet behaviour. The current
// match and every match with a pending settlement are always protected.
//
// DRY RUN by default. Add --apply to write. Safe to re-run at any time.
//
//   node scripts/archivePlayBingoHistory.js                 (dry run)
//   node scripts/archivePlayBingoHistory.js --apply
//   node scripts/archivePlayBingoHistory.js --only=ledger,settlements --apply
//
// Options: --wallet-hours=24 --ledger-hours=3 --settlement-days=7
//          --only=wallets,ledger,settlements --accounts=players,simulators
//          --page-size=100 --batch-size=300

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ARCHIVE_ROOT = "playBingoArchive";
const ENGINE_PATH = "playBingoEngine";
const WALLET_FIELDS = ["playBingoPayments", "playBingoPayouts"];
const VALID_KEY = /^[^.$#\[\]\/]+$/;

function parseArgs(argv = []) {
  const options = {
    apply: false,
    walletHours: 24,
    ledgerHours: 3,
    settlementDays: 7,
    only: ["wallets", "ledger", "settlements"],
    accounts: ["players", "simulators"],
    pageSize: 100,
    batchSize: 300
  };
  const number = (name, value, min) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min) throw new Error("Invalid value for --" + name + ": " + value);
    return parsed;
  };
  const list = (name, value, allowed) => {
    const items = String(value).split(",").map(item => item.trim()).filter(Boolean);
    if (!items.length || items.some(item => !allowed.includes(item))) {
      throw new Error("Invalid value for --" + name + ": " + value + " (allowed: " + allowed.join(", ") + ")");
    }
    return items;
  };
  for (const arg of argv) {
    if (arg === "--apply") { options.apply = true; continue; }
    const match = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (!match) throw new Error("Unknown argument: " + arg);
    const [, name, value] = match;
    if (name === "wallet-hours") options.walletHours = number(name, value, 1);
    else if (name === "ledger-hours") options.ledgerHours = number(name, value, 1);
    else if (name === "settlement-days") options.settlementDays = number(name, value, 1);
    else if (name === "page-size") options.pageSize = Math.floor(number(name, value, 1));
    else if (name === "batch-size") options.batchSize = Math.floor(number(name, value, 1));
    else if (name === "only") options.only = list(name, value, ["wallets", "ledger", "settlements"]);
    else if (name === "accounts") options.accounts = list(name, value, ["players", "simulators"]);
    else throw new Error("Unknown option: --" + name);
  }
  return options;
}

function matchTimestamp(matchId) {
  const found = /^PB-(\d{10,})-/.exec(String(matchId));
  return found ? Number(found[1]) : null;
}

function sizeOf(value) {
  return JSON.stringify(value === undefined ? null : value).length;
}

// An operation is one atomic move: write `value` at archivePath AND clear
// originalPath. Operations are never split across update() calls.
function makeOp(archivePath, originalPath, value) {
  return { archivePath, originalPath, value, bytes: sizeOf(value) };
}

function planWalletArchive(kind, accounts, { now, cutoffMs, protectedMatchIds = new Set() }) {
  const ops = [];
  let skippedUnsafe = 0;
  const touchedAccounts = new Set();
  for (const [accountId, account] of Object.entries(accounts || {})) {
    if (!VALID_KEY.test(accountId)) continue;
    for (const field of WALLET_FIELDS) {
      const entries = account?.[field];
      if (!entries || typeof entries !== "object") continue;
      for (const [matchId, entry] of Object.entries(entries)) {
        if (protectedMatchIds.has(matchId)) continue;
        const paidAt = Number(entry?.paidAt);
        // Entries without a usable timestamp are never moved.
        if (!Number.isFinite(paidAt) || paidAt <= 0 || now - paidAt < cutoffMs) continue;
        if (!VALID_KEY.test(matchId)) { skippedUnsafe += 1; continue; }
        ops.push(makeOp(
          ARCHIVE_ROOT + "/wallets/" + kind + "/" + accountId + "/" + field + "/" + matchId,
          kind + "/" + accountId + "/" + field + "/" + matchId,
          entry
        ));
        touchedAccounts.add(accountId);
      }
    }
  }
  return { ops, skippedUnsafe, accounts: touchedAccounts.size };
}

function planLedgerArchive(matches, { now, cutoffMs, protectedMatchIds = new Set() }) {
  const ops = [];
  let movedTotal = 0;
  let keptTotal = 0;
  for (const [matchId, record] of Object.entries(matches || {})) {
    const recordTotal = Number(record?.total || 0);
    const timestamp = matchTimestamp(matchId);
    const old = timestamp !== null && now - timestamp >= cutoffMs && !protectedMatchIds.has(matchId) && VALID_KEY.test(matchId);
    if (!old) { keptTotal += recordTotal; continue; }
    movedTotal += recordTotal;
    ops.push(makeOp(
      ARCHIVE_ROOT + "/houseLedger/matches/" + matchId,
      ENGINE_PATH + "/houseLedger/matches/" + matchId,
      record
    ));
  }
  return {
    ops,
    movedTotal: Number(movedTotal.toFixed(2)),
    keptTotal: Number(keptTotal.toFixed(2))
  };
}

function planSettlementArchive(settlements, { now, cutoffMs, protectedMatchIds = new Set() }) {
  const ops = [];
  for (const [matchId, record] of Object.entries(settlements || {})) {
    if (!record || record.status !== "settled") continue;
    if (protectedMatchIds.has(matchId) || !VALID_KEY.test(matchId)) continue;
    const settledAt = Number(record.settledAt || record.createdAt);
    if (!Number.isFinite(settledAt) || settledAt <= 0 || now - settledAt < cutoffMs) continue;
    ops.push(makeOp(
      ARCHIVE_ROOT + "/settlements/" + matchId,
      ENGINE_PATH + "/settlements/" + matchId,
      record
    ));
  }
  return { ops };
}

async function applyOps(database, ops, batchSize = 300) {
  let applied = 0;
  for (let index = 0; index < ops.length; index += batchSize) {
    const chunk = ops.slice(index, index + batchSize);
    const updates = {};
    for (const op of chunk) {
      updates[op.archivePath] = op.value;
      updates[op.originalPath] = null;
    }
    await database.ref().update(updates);
    applied += chunk.length;
  }
  return applied;
}

async function* pageAccounts(database, path, pageSize) {
  let startKey = null;
  while (true) {
    let query = database.ref(path).orderByKey();
    if (startKey !== null) query = query.startAt(startKey);
    const snapshot = await query.limitToFirst(pageSize + 1).once("value");
    const rows = [];
    snapshot.forEach(child => { rows.push([child.key, child.val()]); });
    const fresh = startKey !== null && rows.length && rows[0][0] === startKey ? rows.slice(1) : rows;
    if (fresh.length) yield Object.fromEntries(fresh);
    if (rows.length < pageSize + 1) return;
    startKey = rows[rows.length - 1][0];
  }
}

const mb = bytes => (bytes / 1048576).toFixed(2) + " MB";

async function runArchive(argv, { database, logger = console, now = Date.now() } = {}) {
  const options = parseArgs(argv);
  const mode = options.apply ? "APPLY" : "DRY RUN (nothing will be written)";
  logger.log("Play Bingo history archive - " + mode);

  const currentMatchId = (await database.ref(ENGINE_PATH + "/currentMatch/matchId").once("value")).val();
  const pending = (await database.ref(ENGINE_PATH + "/settlements").orderByChild("status").equalTo("pending").once("value")).val() || {};
  const protectedMatchIds = new Set([...Object.keys(pending), ...(currentMatchId ? [String(currentMatchId)] : [])]);
  logger.log("Protected matches (current + pending settlements): " + protectedMatchIds.size);

  const summary = { wallets: 0, ledger: 0, settlements: 0, bytes: 0, applied: 0 };

  if (options.only.includes("wallets")) {
    for (const kind of options.accounts) {
      let ops = 0; let bytes = 0; let accounts = 0; let skipped = 0;
      for await (const page of pageAccounts(database, kind, options.pageSize)) {
        const plan = planWalletArchive(kind, page, {
          now, cutoffMs: options.walletHours * HOUR_MS, protectedMatchIds
        });
        ops += plan.ops.length; accounts += plan.accounts; skipped += plan.skippedUnsafe;
        bytes += plan.ops.reduce((sum, op) => sum + op.bytes, 0);
        if (options.apply && plan.ops.length) summary.applied += await applyOps(database, plan.ops, options.batchSize);
      }
      logger.log("wallets/" + kind + ": " + ops + " old payment/payout entries across " + accounts + " accounts (" + mb(bytes) + ")" +
        (skipped ? ", " + skipped + " skipped (unsafe key)" : ""));
      summary.wallets += ops; summary.bytes += bytes;
    }
  }

  if (options.only.includes("ledger")) {
    const ledger = (await database.ref(ENGINE_PATH + "/houseLedger").once("value")).val() || {};
    const plan = planLedgerArchive(ledger.matches, {
      now, cutoffMs: options.ledgerHours * HOUR_MS, protectedMatchIds
    });
    const bytes = plan.ops.reduce((sum, op) => sum + op.bytes, 0);
    logger.log("ledger: " + plan.ops.length + " old match records (" + mb(bytes) + "); houseLedger.total = " + Number(ledger.total || 0) +
      "; moved match totals = " + plan.movedTotal + ", kept = " + plan.keptTotal + " (houseLedger.total itself is not modified)");
    if (options.apply && plan.ops.length) summary.applied += await applyOps(database, plan.ops, options.batchSize);
    summary.ledger = plan.ops.length; summary.bytes += bytes;
  }

  if (options.only.includes("settlements")) {
    const settlements = (await database.ref(ENGINE_PATH + "/settlements").once("value")).val() || {};
    const plan = planSettlementArchive(settlements, {
      now, cutoffMs: options.settlementDays * DAY_MS, protectedMatchIds
    });
    const bytes = plan.ops.reduce((sum, op) => sum + op.bytes, 0);
    logger.log("settlements: " + plan.ops.length + " old settled records (" + mb(bytes) + ")");
    if (options.apply && plan.ops.length) summary.applied += await applyOps(database, plan.ops, options.batchSize);
    summary.settlements = plan.ops.length; summary.bytes += bytes;
  }

  logger.log((options.apply ? "Moved " + summary.applied + " records to " + ARCHIVE_ROOT + "/ (verify with a second dry run: it should report 0)."
    : "Dry run complete: " + (summary.wallets + summary.ledger + summary.settlements) + " records (" + mb(summary.bytes) + ") would move. Re-run with --apply."));
  return summary;
}

module.exports = {
  parseArgs,
  matchTimestamp,
  planWalletArchive,
  planLedgerArchive,
  planSettlementArchive,
  applyOps,
  pageAccounts,
  runArchive,
  ARCHIVE_ROOT
};

if (require.main === module) {
  require("dotenv").config();
  const { db, admin } = require("../src/config/firebase");
  runArchive(process.argv.slice(2), { database: { ref: (...args) => db.ref(...args) } })
    .then(async () => { if (admin.apps.length) await admin.app().delete(); })
    .catch(async error => {
      console.error("Archive failed:", error.message);
      process.exitCode = 1;
      try { if (admin.apps.length) await admin.app().delete(); } catch { /* ignore */ }
    });
}
