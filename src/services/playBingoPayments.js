const { db } = require("../config/firebase");

const ENTRY_FEE = 10;
const HOUSE_RATE = 0.20;
const MATCH_PATH = "playBingoEngine/currentMatch";

async function getWallet(telegramId) {
  const snapshot = await db.ref("players/" + String(telegramId)).once("value");
  const account = snapshot.val() || {};
  return {
    balance: Number(account.balance || 0),
    bonusBalance: Number(account.bonusBalance || 0)
  };
}

async function checkBalance(telegramId, cartelaCount = 1) {
  const count = Math.max(1, Number(cartelaCount) || 1);
  const wallet = await getWallet(telegramId);
  const required = ENTRY_FEE * count;
  if (wallet.balance + wallet.bonusBalance < required) {
    throw new Error("Insufficient balance. You need " + required + " Br for " + count + " cartela" + (count === 1 ? "" : "s") + ".");
  }
  return wallet;
}

async function collectMatchFees(matchSnapshot) {
  const matchId = String(matchSnapshot?.matchId || "");
  if (!matchId) throw new Error("Match ID is missing; entry fees were not collected.");
  const playerEntries = Object.entries(matchSnapshot.players || {});
  const settled = [];

  for (const [playerId, player] of playerEntries) {
    if (player.feeSettled) {
      settled.push({ playerId, payment: player.feePayment || null });
      continue;
    }

    const boardCount = (player.boardNumbers || []).length;
    if (!boardCount) continue;
    const total = ENTRY_FEE * boardCount;
    let payment = null;
    let rejection = null;
    const accountRef = db.ref("players/" + playerId);
    const result = await accountRef.transaction(account => {
      rejection = null;
      if (!account) {
        rejection = "Player wallet not found.";
        return;
      }
      account.playBingoPayments = account.playBingoPayments || {};
      const previous = account.playBingoPayments[matchId];
      if (previous?.status === "charged") {
        payment = previous;
        return account;
      }

      const main = Math.max(0, Number(account.balance || 0));
      const bonus = Math.max(0, Number(account.bonusBalance || 0));
      if (main + bonus < total) {
        rejection = "Insufficient balance at match start.";
        return;
      }

      const mainDeducted = Math.min(main, total);
      const bonusDeducted = total - mainDeducted;
      const houseFee = Number((total * HOUSE_RATE).toFixed(2));
      const prizeContribution = Number((total - houseFee).toFixed(2));
      account.balance = Number((main - mainDeducted).toFixed(2));
      account.bonusBalance = Number((bonus - bonusDeducted).toFixed(2));
      payment = {
        status: "charged",
        matchId,
        boardCount,
        total,
        mainDeducted,
        bonusDeducted,
        houseFee,
        prizeContribution,
        paidAt: Date.now()
      };
      account.playBingoPayments[matchId] = payment;
      return account;
    });

    if (!result.committed || rejection || !payment) {
      // A player who cannot pay is removed before the game starts. Other
      // players' successful, idempotent payments remain attached to this match.
      let removalReason = rejection || "Entry fee could not be collected.";
      const matchRef = db.ref(MATCH_PATH);
      await matchRef.transaction(current => {
        if (!current?.players?.[playerId] || current.players[playerId].feeSettled) return current;
        delete current.players[playerId];
        if (Object.keys(current.players || {}).length < 2 && current.status === "countdown") {
          current.status = "waiting";
          current.countdownStartedAt = null;
          current.countdownEndsAt = null;
        }
        return current;
      });
      console.warn("[Play Bingo fees] player removed before start:", playerId, removalReason);
      continue;
    }
    settled.push({ playerId, payment });
  }

  const matchRef = db.ref(MATCH_PATH);
  const result = await matchRef.transaction(current => {
    if (!current || current.matchId !== matchId) return;
    current.feeSettlements = current.feeSettlements || {};
    for (const item of settled) {
      const player = current.players?.[item.playerId];
      if (!player || player.feeSettled) continue;
      const payment = item.payment;
      if (!payment) continue;
      player.feeSettled = true;
      player.feePayment = {
        total: payment.total,
        boardCount: payment.boardCount,
        mainDeducted: payment.mainDeducted,
        bonusDeducted: payment.bonusDeducted
      };
      current.feeSettlements[item.playerId] = true;
      current.prizePool = Number((Number(current.prizePool || 0) + payment.prizeContribution).toFixed(2));
      current.houseRevenue = Number((Number(current.houseRevenue || 0) + payment.houseFee).toFixed(2));
    }
    return current;
  });

  const latest = result.snapshot.val();
  return Boolean(latest && latest.matchId === matchId &&
    latest.status === "countdown" && Object.keys(latest.players || {}).length >= 2);
}

async function settleMatchWinners(matchSnapshot) {
  const matchId = String(matchSnapshot?.matchId || "");
  const winners = Array.isArray(matchSnapshot?.winners)
    ? matchSnapshot.winners
    : matchSnapshot?.winner ? [matchSnapshot.winner] : [];
  const pool = Math.max(0, Number(matchSnapshot?.prizePool || 0));

  if (!matchId || !winners.length || pool <= 0) return [];

  const baseShare = Math.floor((pool / winners.length) * 100) / 100;
  let remainder = Number((pool - baseShare * winners.length).toFixed(2));
  const payouts = [];

  for (let index = 0; index < winners.length; index++) {
    const winner = winners[index];
    const amount = Number((baseShare + (index === 0 ? remainder : 0)).toFixed(2));
    const playerId = String(winner.telegramId);
    const accountRef = db.ref("players/" + playerId);
    let paidAmount = 0;
    const result = await accountRef.transaction(account => {
      if (!account) return;
      account.playBingoPayouts = account.playBingoPayouts || {};
      const previous = account.playBingoPayouts[matchId];
      if (previous?.status === "paid") {
        paidAmount = Number(previous.amount || 0);
        return account;
      }
      account.balance = Number((Number(account.balance || 0) + amount).toFixed(2));
      account.playBingoPayouts[matchId] = {
        status: "paid",
        matchId,
        amount,
        paidAt: Date.now()
      };
      paidAmount = amount;
      return account;
    });
    if (!result.committed || !paidAmount) {
      throw new Error("Winner payout could not be confirmed for player " + playerId + ".");
    }
    payouts.push({ telegramId: playerId, amount: paidAmount });
  }
  return payouts;
}

module.exports = { ENTRY_FEE, getWallet, checkBalance, collectMatchFees, settleMatchWinners };
