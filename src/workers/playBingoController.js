const { db, admin } = require("../config/firebase");

const MATCH_PATH = "playBingoEngine/currentMatch";
const TOTAL_NUMBERS = 75;
const CALL_INTERVAL_MS = 4000;
const RESULT_DISPLAY_MS = 8000;
const POLL_INTERVAL_MS = 250;
let stopping = false;
let diagnosticCycle = 0;
let lastReadDiagnosticAt = 0;
let lastTransactionDiagnosticAt = 0;

async function advanceMatch() {
  const ref = db.ref(MATCH_PATH);

  // Read the live match first. An aborted RTDB transaction is not a reliable
  // way to inspect the current value, so diagnostics use this real snapshot.
  const liveSnapshot = await ref.once("value");
  const liveMatch = liveSnapshot.val();
  const now = Date.now();

  if (now - lastReadDiagnosticAt >= 5000) {
    lastReadDiagnosticAt = now;
    console.log("Play Bingo controller live read:", {
      exists: Boolean(liveMatch),
      status: liveMatch?.status || null,
      playerCount: Object.keys(liveMatch?.players || {}).length,
      countdownEndsAt: liveMatch?.countdownEndsAt || null,
      serverNow: now
    });
  }

  if (!liveMatch) return;

  const countdownDue =
    liveMatch.status === "countdown" &&
    Number(liveMatch.countdownEndsAt || 0) > 0 &&
    Number(liveMatch.countdownEndsAt) <= now;

  const callDue =
    liveMatch.status === "playing" &&
    Number(liveMatch.nextCallAt || 0) > 0 &&
    Number(liveMatch.nextCallAt) <= now;

  const resetDue =
    liveMatch.status === "completed" &&
    Number(liveMatch.resetAt || 0) > 0 &&
    Number(liveMatch.resetAt) <= now;

  if (!countdownDue && !callDue && !resetDue) return;

  const result = await ref.transaction(match => {
    const transactionNow = Date.now();
    if (transactionNow - lastTransactionDiagnosticAt >= 5000) {
      lastTransactionDiagnosticAt = transactionNow;
      console.log("Play Bingo transaction callback input:", JSON.stringify({
        isNull: match == null,
        status: match?.status ?? null,
        countdownEndsAt: match?.countdownEndsAt ?? null,
        nextCallAt: match?.nextCallAt ?? null,
        resetAt: match?.resetAt ?? null,
        transactionNow,
        keys: match && typeof match === "object" ? Object.keys(match) : []
      }));
    }

    if (!match) return;

    if (match.status === "countdown") {
      const deadline = Number(match.countdownEndsAt || 0);
      if (!deadline || deadline > transactionNow) return;

      match.status = "playing";
      match.startedAt = transactionNow;
      match.nextCallAt = transactionNow + CALL_INTERVAL_MS;
      return match;
    }

    if (match.status === "playing") {
      const nextCallAt = Number(match.nextCallAt || 0);
      if (!nextCallAt || nextCallAt > transactionNow) return;

      const pool = Array.isArray(match.numberPool) ? match.numberPool : [];
      if (pool.length === 0) {
        match.status = "completed";
        match.completedAt = transactionNow;
        match.resetAt = transactionNow + RESULT_DISPLAY_MS;
        match.nextCallAt = null;
        return match;
      }

      const number = Number(pool.pop());
      match.numberPool = pool;
      match.calledNumbers = Array.isArray(match.calledNumbers) ? match.calledNumbers : [];
      match.calledNumbers.push(number);
      match.currentCall = number;
      match.lastCalledAt = transactionNow;
      match.nextCallAt = transactionNow + CALL_INTERVAL_MS;

      if (match.calledNumbers.length >= TOTAL_NUMBERS) {
        match.status = "completed";
        match.completedAt = transactionNow;
        match.resetAt = transactionNow + RESULT_DISPLAY_MS;
        match.nextCallAt = null;
      }
      return match;
    }

    if (match.status === "completed") {
      const resetAt = Number(match.resetAt || 0);
      if (resetAt && resetAt <= transactionNow) return null;
    }
  });

  diagnosticCycle += 1;
  if (!result.committed) {
    console.log("Play Bingo controller: due action not committed.", {
      liveStatus: liveMatch.status,
      liveCountdownEndsAt: liveMatch.countdownEndsAt || null,
      liveNextCallAt: liveMatch.nextCallAt || null,
      liveResetAt: liveMatch.resetAt || null
    });
    return;
  }

  const match = result.snapshot.val();
  if (!match) {
    console.log("Play Bingo controller: match reset");
  } else if (match.status === "playing" && match.currentCall) {
    console.log("Play Bingo controller: number called", match.currentCall, "match:", match.matchId);
  } else if (match.status === "playing") {
    console.log("Play Bingo controller: countdown completed", match.matchId);
  } else if (match.status === "completed") {
    console.log("Play Bingo controller: match completed", match.matchId);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  console.log("Play Bingo controller started. Poll interval:", POLL_INTERVAL_MS, "ms");
  while (!stopping) {
    try {
      await advanceMatch();
    } catch (error) {
      console.error("Play Bingo controller cycle failed:", error);
    }
    if (!stopping) await sleep(POLL_INTERVAL_MS);
  }
  console.log("Play Bingo controller stopped.");
}

process.once("SIGTERM", () => { stopping = true; });
process.once("SIGINT", () => { stopping = true; });

run().catch(error => {
  console.error("Play Bingo controller fatal error:", error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    if (admin.apps.length) await admin.app().delete();
  } catch (error) {
    console.error("Play Bingo controller Firebase shutdown failed:", error);
  }
});
