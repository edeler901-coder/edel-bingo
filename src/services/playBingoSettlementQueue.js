"use strict";

// The controller checks for unpaid winner settlements every 30 seconds. It used
// to download the entire playBingoEngine/settlements node each time, including
// every settled record ever written. Settled records are never needed again, so
// only records whose status is "pending" are loaded now.
//
// Requires the Realtime Database rule  ".indexOn": ["status"]  under
// playBingoEngine/settlements for server-side filtering (see
// docs/FIREBASE_OPTIMIZATION.md). Without the rule the query still returns the
// same records; the SDK just filters them on the client.
//
// PLAY_BINGO_FULL_SETTLEMENT_SCAN=true restores the original full scan.

const { db } = require("../config/firebase");

const SETTLEMENTS_PATH = "playBingoEngine/settlements";

function useFullScan(env = process.env) {
  return ["true", "1", "on", "yes"].includes(String(env.PLAY_BINGO_FULL_SETTLEMENT_SCAN || "").trim().toLowerCase());
}

async function loadPendingSettlements({ database = db, env = process.env } = {}) {
  const ref = database.ref(SETTLEMENTS_PATH);
  const snapshot = useFullScan(env)
    ? await ref.once("value")
    : await ref.orderByChild("status").equalTo("pending").once("value");
  return snapshot.val() || {};
}

module.exports = { loadPendingSettlements, SETTLEMENTS_PATH };
