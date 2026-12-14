const express = require("express");
const { requireTelegramAuth } = require("../auth/telegramAuth");
const {
  getBoard,
  getBoardAvailability,
  getMatchState,
  joinMatch,
  addBoard,
  claimBingo,
  leaveMatch
} = require("../services/playBingoService");

const router = express.Router();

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

router.use(requireTelegramAuth);

router.get("/state", async (req, res) => {
  try {
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = {
      balance: Number(req.playerAccount.balance || 0),
      bonusBalance: Number(req.playerAccount.bonusBalance || 0)
    };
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
        start < 1 || end > 200 || end < start || end - start > 99) {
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
    await joinMatch(req.telegramUser.id, getDisplayName(req), boardNumbers);
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = {
      balance: Number(req.playerAccount.balance || 0),
      bonusBalance: Number(req.playerAccount.bonusBalance || 0)
    };
    return res.json({ success: true, ...state });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.post("/add-board", async (req, res) => {
  try {
    await addBoard(req.telegramUser.id, req.body.boardNumber);
    const state = await getMatchState(req.telegramUser.id);
    state.wallet = {
      balance: Number(req.playerAccount.balance || 0),
      bonusBalance: Number(req.playerAccount.bonusBalance || 0)
    };
    return res.json({ success: true, ...state });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

router.post("/claim", async (req, res) => {
  try {
    const winner = await claimBingo(req.telegramUser.id, req.body.boardNumber);
    return res.json({ success: true, winner });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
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
