const express = require("express");
const { requireTelegramAuth } = require("../auth/telegramAuth");
const {
  getBoard,
  getBoardAvailability,
  getMatchState,
  continueAfterWinner,
  joinMatch,
  addBoard,
  addBoardsWithResult,
  removeBoard,
  claimBingo,
  leaveMatch
} = require("../services/playBingoService");
const { checkBalance, getWallet } = require("../services/playBingoPayments");

const router = express.Router();
const { db } = require("../config/firebase");

router.use(requireTelegramAuth);

router.get("/availability-stream", (req, res) => {
  const ref = db.ref("playBingoEngine/currentMatch");
  let closed = false;
  const send = match => {
    if (closed || res.writableEnded) return;
    const players = Object.values(match?.players || {});
    const used = new Set();
    players.forEach(player => (player.boardNumbers || []).forEach(number => used.add(Number(number))));
    const availableBoards = Array.from({ length: 300 }, (_, index) => ({
      boardNumber: index + 1,
      available: !used.has(index + 1)
    }));
    const publicMatch = match ? {
      matchId: match.matchId || null,
      status: match.status || "waiting",
      playerCount: players.length,
      players: players.map(player => ({
        displayName: player.displayName || player.username || "Player",
        username: player.username || null,
        isSimulator: player.isSimulator === true,
        boardNumbers: player.boardNumbers || []
      })),
      countdownEndsAt: match.countdownEndsAt || null,
      calledNumbers: match.calledNumbers || [],
      currentCall: match.currentCall || null,
      winner: match.winner || null,
      winners: Array.isArray(match.winners) ? match.winners : (match.winner ? [match.winner] : []),
      resetAt: match.resetAt || null,
      prizePool: Number(match.prizePool || 0)
    } : null;
    res.write("data: " + JSON.stringify({ match: publicMatch, availableBoards }) + "\n\n");
  };

  res.status(200);
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders?.();
  res.write("retry: 1000\n\n");

  const onValue = snapshot => send(snapshot.val());
  const onError = error => {
    console.error("Play Bingo availability stream error:", error);
    if (!closed && !res.writableEnded) res.end();
  };
  ref.on("value", onValue, onError);

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(": keep-alive\n\n");
  }, 25000);

  res.on("close", () => {
    closed = true;
    clearInterval(heartbeat);
    ref.off("value", onValue);
  });
});

function getDisplayName(req) {
  const account = req.playerAccount || {};
  const user = req.telegramUser || {};
  return String(
    account.displayName ||
    account.firstName ||
    (account.username ? "@" + String(account.username).replace(/^@/, "") : "") ||
    user.first_name ||
    "Player"
  ).trim();
}

router.use((req, res, next) => {
  if (req.method === "POST" && req.path === "/claim") {
    const claimId = String(req.headers["x-play-bingo-claim-id"] || "missing");
    console.info("[PB_CLAIM] request received", {
      claimId,
      hasTelegramInitData: Boolean(req.headers["x-telegram-init-data"]),
      contentType: req.get("content-type") || null
    });
    res.on("finish", () => {
      console.info("[PB_CLAIM] HTTP response", { claimId, statusCode: res.statusCode });
    });
  }
  next();
});

router.get("/state", async (req, res) => {
  try {
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = await getWallet(req.telegramUser.id, req.playerAccount);
    return res.json({ success: true, ...state });
  } catch (error) {
    console.error("Play Bingo state error:", error);
    return res.status(500).json({ success: false, error: "Unable to load the game room." });
  }
});

router.get("/board/:boardNumber", async (req, res) => {
  try {
    return res.json({ success: true, board: await getBoard(req.params.boardNumber) });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.get("/boards/:start-:end", async (req, res) => {
  try {
    const start = Number(req.params.start);
    const end = Number(req.params.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) ||
        start < 1 || end > 300 || end < start || end - start > 149) {
      return res.status(400).json({ success: false, error: "Invalid cartela range." });
    }
    const state = await getMatchState(req.telegramUser.id);
    return res.json({
      success: true,
      boards: getBoardAvailability(state.match, start, end)
    });
  } catch (error) {
    console.error("Play Bingo board list error:", error);
    return res.status(500).json({ success: false, error: "Unable to load cartelas." });
  }
});

router.post("/join", async (req, res) => {
  console.log("Play Bingo join endpoint reached.");
  try {
    const boardNumbers = Array.isArray(req.body.boardNumbers)
      ? req.body.boardNumbers
      : [req.body.boardNumber];
    await checkBalance(req.telegramUser.id, boardNumbers.length, req.playerAccount);
    await joinMatch(req.telegramUser.id, getDisplayName(req), boardNumbers);
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = await getWallet(req.telegramUser.id, req.playerAccount);
    return res.json({ success: true, ...state });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.post("/add-board", async (req, res) => {
  try {
    const boardNumbers = Array.isArray(req.body.boardNumbers)
      ? req.body.boardNumbers
      : [req.body.boardNumber];
    const before = await getMatchState(req.telegramUser.id);
    const uniqueBoards = [...new Set(boardNumbers.map(Number))];
    const currentlyAvailableCount = uniqueBoards.filter(number =>
      before.availableBoards?.find(item => Number(item.boardNumber) === number)?.available === true
    ).length;
    if (currentlyAvailableCount > 0) {
      await checkBalance(req.telegramUser.id, (before.playerBoards || []).length + currentlyAvailableCount, req.playerAccount);
    }
    const added = await addBoardsWithResult(req.telegramUser.id, boardNumbers);
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = await getWallet(req.telegramUser.id, req.playerAccount);
    return res.json({
      success: true,
      ...state,
      addedBoardNumbers: added.addedBoards,
      skippedBoardNumbers: added.skippedBoards
    });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.post("/remove-board", async (req, res) => {
  try {
    await removeBoard(req.telegramUser.id, req.body?.boardNumber);
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = await getWallet(req.telegramUser.id, req.playerAccount);
    return res.json({ success: true, ...state });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.post("/claim", async (req, res) => {
  const claimId = String(req.headers["x-play-bingo-claim-id"] || "missing");
  const boardNumber = Number(req.body?.boardNumber);
  console.info("[PB_CLAIM] authenticated request", { claimId, boardNumber });

  try {
    if (!Number.isInteger(boardNumber) || boardNumber < 1 || boardNumber > 300) {
      throw new Error("Invalid cartela number in BINGO claim.");
    }
    const winner = await claimBingo(req.telegramUser.id, boardNumber);
    console.info("[PB_CLAIM] validation accepted", {
      claimId, boardNumber: winner.boardNumber
    });
    return res.json({ success: true, claimId, winner });
  } catch (error) {
    console.warn("[PB_CLAIM] validation rejected", {
      claimId, boardNumber, reason: error.message
    });
    return res.status(400).json({
      success: false,
      claimId,
      error: error.message || "BINGO claim could not be validated."
    });
  }
});

router.post("/continue", async (req, res) => {
  try {
    await continueAfterWinner(req.telegramUser.id);
    return res.json({ success: true });
  } catch (error) {
    console.error("Play Bingo continue error:", error);
    return res.status(500).json({ success: false, error: "Could not continue to the next game." });
  }
});

router.post("/leave", async (req, res) => {
  try {
    await leaveMatch(req.telegramUser.id);
    return res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

module.exports = { router };
