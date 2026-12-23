const { db, admin } = require("../config/firebase");
const { collectMatchFees, settleMatchWinners, settleUnclaimedPrizePool } = require("../services/playBingoPayments");
const {
  claimBingo,
  getBoard,
  hasWinningPattern,
  startSimulatorMatchIfIdle,
  activateDueSimulatorSelections
} = require("../services/playBingoService");

const { startPlayBingoCache, stopPlayBingoCache } = require("../services/playBingoCache");
const { loadPendingSettlements } = require("../services/playBingoSettlementQueue");

const MATCH_PATH = "playBingoEngine/currentMatch";
const TOTAL_NUMBERS = 75;
const CALL_INTERVAL_MS = 4000;
let stopping = false;
let lastReadDiagnosticAt = 0;
let lastSettlementScanAt = 0;

async function settleQueuedMatches() {
  // Only settlements still waiting to be paid are loaded (see
  // playBingoSettlementQueue.js); settled history is never downloaded again.
  const settlements = await loadPendingSettlements();
  for (const [matchId, record] of Object.entries(settlements)) {
    if (!record || record.status === "settled" || !record.match) continue;
    try {
      const payouts = await settleMatchWinners(record.match);
      const ref = db.ref("playBingoEngine/settlements/" + matchId);
      await ref.transaction(current => {
        if (!current || current.status === "settled") return current;
        current.status = "settled";
        current.payouts = payouts;
        current.settledAt = Date.now();
        return current;
      });
      console.log("Play Bingo queued settlement completed:", matchId, payouts);
    } catch (error) {
      console.error("Play Bingo queued settlement failed:", matchId, error);
    }
  }
}

function nextPollDelay(match, now = Date.now()) {
  if (!match) return 5000;
  if (match.status === "waiting") return 2000;
  if (match.status === "countdown" && Array.isArray(match.simulatorSelectionPlan) &&
      match.simulatorSelectionPlan.length) {
    const nextSelectionAt = Math.min(...match.simulatorSelectionPlan.map(item => Number(item.selectionAt || 0)).filter(Boolean));
    if (nextSelectionAt) return Math.max(25, Math.min(Number(match.countdownEndsAt || nextSelectionAt), nextSelectionAt) - now);
  }

  const claimDeadline = match.status === "claiming"
    ? Number(match.claimBatchEndsAt || match.completedAt || Date.now())
    : 0;
  const deadline = match.status === "countdown"
    ? Number(match.countdownEndsAt || 0)
    : match.status === "playing"
      ? Number(match.nextCallAt || 0)
      : match.status === "claiming"
        ? claimDeadline
        : match.status === "completed"
          ? Number(match.resetAt || 0)
          : 0;

  if (!deadline) return 1000;
  return Math.max(25, deadline - now);
}

async function submitSimulatorClaims(match) {
  if (!match || match.status !== "playing") return;
  const existingWinners = new Set(
    (Array.isArray(match.winners) ? match.winners : match.winner ? [match.winner] : [])
      .map(winner => String(winner.telegramId))
  );
  const claims = [];
  for (const [simulatorId, player] of Object.entries(match.players || {})) {
    if (player?.isSimulator !== true || existingWinners.has(simulatorId)) continue;
    for (const boardNumber of player.boardNumbers || []) {
      await getBoard(boardNumber);
      if (hasWinningPattern(boardNumber, match.calledNumbers || [])) {
        claims.push({ simulatorId, boardNumber });
        break;
      }
    }
  }
  if (!claims.length) return;
  await Promise.all(claims.map(async claim => {
    try {
      const winner = await claimBingo(claim.simulatorId, claim.boardNumber);
      console.log("Play Bingo simulator BINGO accepted:", winner.displayName, claim.boardNumber);
    } catch (error) {
      if (!/already been recorded|not active|not a player/i.test(error.message || "")) {
        console.warn("Play Bingo simulator BINGO claim failed:", claim.simulatorId, error.message);
      }
    }
  }));
}

async function advanceMatch() {
  const nowForMaintenance = Date.now();
  if (nowForMaintenance - lastSettlementScanAt >= 30000) {
    lastSettlementScanAt = nowForMaintenance;
    await settleQueuedMatches();
  }
  const ref = db.ref(MATCH_PATH);

  // Read the live match first. An aborted RTDB transaction is not a reliable
  // way to inspect the current value, so diagnostics use this real snapshot.
  const liveSnapshot = await ref.once("value");
  let liveMatch = liveSnapshot.val();
  const now = Date.now();

  if (!liveMatch) {
    const started = await startSimulatorMatchIfIdle(now);
    if (started) console.log("Play Bingo controller: autonomous simulator match opened.");
    return started ? 1000 : nextPollDelay(null, now);
  }

  if (Array.isArray(liveMatch.simulatorSelectionPlan) && liveMatch.simulatorSelectionPlan.some(item => Number(item.selectionAt || 0) <= now)) {
    liveMatch = await activateDueSimulatorSelections(liveMatch.matchId, now) || liveMatch;
  }

  if (now - lastReadDiagnosticAt >= 15000) {
    lastReadDiagnosticAt = now;
    console.log("Play Bingo controller live read:", {
      exists: Boolean(liveMatch),
      status: liveMatch?.status || null,
      playerCount: Object.keys(liveMatch?.players || {}).length,
      countdownEndsAt: liveMatch?.countdownEndsAt || null,
      serverNow: now
    });
  }

  const countdownDue =
    liveMatch.status === "countdown" &&
    Number(liveMatch.countdownEndsAt || 0) > 0 &&
    Number(liveMatch.countdownEndsAt) <= now;

  const callDue =
    liveMatch.status === "playing" &&
    Number(liveMatch.nextCallAt || 0) > 0 &&
    Number(liveMatch.nextCallAt) <= now;

  // Recover incomplete claiming records that have no batch deadline.
  const claimBatchDeadline = liveMatch.status === "claiming"
    ? Number(liveMatch.claimBatchEndsAt || liveMatch.completedAt || now)
    : 0;
  const claimBatchDue =
    liveMatch.status === "claiming" &&
    claimBatchDeadline <= now;

  const noWinnerSettlementDue =
    liveMatch.status === "completed" &&
    !(Array.isArray(liveMatch.winners) ? liveMatch.winners.length : liveMatch.winner) &&
    Number(liveMatch.prizePool || 0) > 0 &&
    liveMatch.prizePoolAwardedToHouse !== true;

  // A completed match must always be cleared after any unclaimed pool
  // has been settled. Do not depend on resetAt: older/stuck records may lack it.
  const resetDue =
    liveMatch.status === "completed" &&
    !noWinnerSettlementDue;

  if (noWinnerSettlementDue) {
    await settleUnclaimedPrizePool(liveMatch);
    return 1000;
  }

  if (!countdownDue && !callDue && !claimBatchDue && !resetDue) return nextPollDelay(liveMatch, now);

  if (countdownDue) {
    const ready = await collectMatchFees(liveMatch);
    if (!ready) return 1000;
  }

  if (claimBatchDue) {
    const payouts = await settleMatchWinners(liveMatch);
    const finalized = await ref.transaction(match => {
      if (!match || match.matchId !== liveMatch.matchId || match.status !== "claiming") return;
      if (Number(match.claimBatchEndsAt || 0) > Date.now()) return;
      match.payouts = payouts;
      match.payoutsCompletedAt = Date.now();
      match.prizePoolPaid = Number(match.prizePool || 0);
      match.status = "completed";
      match.completedAt = Date.now();
      match.resetAt = Date.now();
      match.nextCallAt = null;
      return match;
    });
    if (!finalized.committed) return 1000;
    return nextPollDelay(finalized.snapshot.val(), Date.now());
  }

  const result = await ref.transaction(match => {
    const transactionNow = Date.now();
    // Returning undefined aborts an RTDB transaction immediately. The first
    // local callback can receive null before the server value is loaded; return
    // null so RTDB can compare with server state and retry with the real match.
    // If the server value is truly null, this is a harmless no-op.
    if (!match) return null;

    if (match.status === "countdown") {
      const deadline = Number(match.countdownEndsAt || 0);
      if (!deadline || deadline > transactionNow) return;

      const pool = Array.isArray(match.numberPool) ? match.numberPool : [];
      if (!pool.length) {
        match.status = "completed";
        match.completedAt = transactionNow;
        match.resetAt = transactionNow;
        match.nextCallAt = null;
        return match;
      }

      const firstNumber = Number(pool.pop());
      match.numberPool = pool;
      match.calledNumbers = Array.isArray(match.calledNumbers) ? match.calledNumbers : [];
      match.calledNumbers.push(firstNumber);
      match.currentCall = firstNumber;
      match.lastCalledAt = transactionNow;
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
        match.resetAt = transactionNow;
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
        match.resetAt = transactionNow;
        match.nextCallAt = null;
      }
      return match;
    }

    if (match.status === "claiming") {
      const claimBatchEndsAt = Number(match.claimBatchEndsAt || 0);
      if (claimBatchEndsAt && claimBatchEndsAt <= transactionNow) return null;
    }

    if (match.status === "completed") {
      // Completion itself is authoritative; resetAt is not required.
      return null;
    }
  });

  if (!result.committed) {
    console.log("Play Bingo controller: due action not committed.", {
      liveStatus: liveMatch.status,
      liveCountdownEndsAt: liveMatch.countdownEndsAt || null,
      liveNextCallAt: liveMatch.nextCallAt || null,
      liveResetAt: liveMatch.resetAt || null
    });
    return 1000;
  }

  const match = result.snapshot.val();
  if (match?.status === "playing" && match.currentCall) {
    await submitSimulatorClaims(match);
  }
  if (!match) {
    console.log("Play Bingo controller: match reset");
    const started = await startSimulatorMatchIfIdle(Date.now());
    if (started) console.log("Play Bingo controller: next autonomous simulator match opened.");
  } else if (match.status === "playing" && match.currentCall) {
    console.log("Play Bingo controller: number called", match.currentCall, "match:", match.matchId);
  } else if (match.status === "playing") {
    console.log("Play Bingo controller: game active", match.matchId);
  } else if (match.status === "completed") {
    console.log("Play Bingo controller: match completed", match.matchId);
  }
  return nextPollDelay(match, Date.now());
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  console.log("Play Bingo controller started with deadline-based polling.");
  startPlayBingoCache();
  while (!stopping) {
    let delay = 1000;
    try {
      delay = await advanceMatch();
    } catch (error) {
      console.error("Play Bingo controller cycle failed:", error);
    }
    if (!stopping) await sleep(Math.max(25, Number(delay) || 1000));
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
    stopPlayBingoCache();
    if (admin.apps.length) await admin.app().delete();
  } catch (error) {
    console.error("Play Bingo controller Firebase shutdown failed:", error);
  }
});
