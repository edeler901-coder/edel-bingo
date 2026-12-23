const { db } = require("../config/firebase");

const ENTRY_FEE = 10;
const HOUSE_RATE = 0.20;
const MATCH_PATH = "playBingoEngine/currentMatch";
const HOUSE_LEDGER_PATH = "playBingoEngine/houseLedger";

function getParticipantWalletPath(playerId, participant) {
  if (participant?.isSimulator === true) {
    if (!/^SIM\d{3}$/.test(String(playerId))) throw new Error("Invalid Play Bingo simulator account ID.");
    return "simulators/" + String(playerId);
  }
  return "players/" + String(playerId);
}

// Reads only the two balance fields instead of the whole player record. A
// player record also holds every past playBingoPayments / playBingoPayouts
// entry, so downloading it whole on every poll was a major Firebase cost.
// When the caller already holds a record loaded earlier in the SAME request
// (req.playerAccount), pass it as knownAccount and no read is made at all.
async function getWallet(telegramId, knownAccount = null) {
  if (knownAccount && typeof knownAccount === "object") {
    return { balance: Number(knownAccount.balance || 0), bonusBalance: Number(knownAccount.bonusBalance || 0) };
  }
  const base = "players/" + String(telegramId);
  const [balanceSnapshot, bonusSnapshot] = await Promise.all([
    db.ref(base + "/balance").once("value"),
    db.ref(base + "/bonusBalance").once("value")
  ]);
  return {
    balance: Number(balanceSnapshot.val() || 0),
    bonusBalance: Number(bonusSnapshot.val() || 0)
  };
}

async function checkBalance(telegramId, cartelaCount = 1, knownAccount = null) {
  const count = Math.max(1, Number(cartelaCount) || 1);
  const wallet = await getWallet(telegramId, knownAccount);
  const required = ENTRY_FEE * count;
  if (wallet.balance + wallet.bonusBalance < required) {
    throw new Error("Insufficient balance. You need " + required + " Br for " + count + " cartela" + (count === 1 ? "" : "s") + ".");
  }
  return wallet;
}

async function recordHouseReceipts(matchId, receipts) {
  const entries = (receipts || [])
    .map(item => [String(item.receiptKey || ""), Number(Number(item.amount || 0).toFixed(2))])
    .filter(([key, amount]) => key && amount > 0);
  if (!matchId || !entries.length) return;
  const result = await db.ref(HOUSE_LEDGER_PATH).transaction(ledger => {
    ledger = ledger || {};
    ledger.total = Number(ledger.total || 0);
    ledger.matches = ledger.matches || {};
    const match = ledger.matches[matchId] || { receipts: {}, total: 0 };
    match.receipts = match.receipts || {};
    for (const [receiptKey, amount] of entries) {
      if (Object.prototype.hasOwnProperty.call(match.receipts, receiptKey)) continue;
      match.receipts[receiptKey] = amount;
      match.total = Number((Number(match.total || 0) + amount).toFixed(2));
      ledger.total = Number((ledger.total + amount).toFixed(2));
    }
    ledger.matches[matchId] = match;
    return ledger;
  });
  if (!result.committed) throw new Error("Play Bingo house receipts could not be recorded.");
}

async function collectMatchFees(matchSnapshot) {
  const matchId = String(matchSnapshot?.matchId || "");
  if (!matchId) throw new Error("Match ID is missing; entry fees were not collected.");
  const settled = [];

  for (const [playerId, player] of Object.entries(matchSnapshot.players || {})) {
    if (player.feeSettled) {
      settled.push({ playerId, payment: player.feePayment || null });
      continue;
    }
    const boardCount = (player.boardNumbers || []).length;
    if (!boardCount) continue;
    const total = ENTRY_FEE * boardCount;
    let payment = null;
    let rejection = null;
    const walletPath = getParticipantWalletPath(playerId, player);
    const walletRef = db.ref(walletPath);
    const walletSnapshot = await walletRef.once("value");
    const initialAccount = walletSnapshot.val();
    let usedInitialFallback = false;

    if (!initialAccount || (player.isSimulator === true && (initialAccount.isSimulator !== true || initialAccount.accountType !== "simulator"))) {
      rejection = "Player wallet not found or simulator account is invalid.";
      console.warn("[Play Bingo fees] wallet lookup failed:", playerId, {
        walletPath,
        snapshotExists: walletSnapshot.exists()
      });
      continue;
    }

    const result = await walletRef.transaction(account => {
      rejection = null;
      // The transaction's first local callback can be null even when the
      // authoritative RTDB read above found the wallet. Use that snapshot
      // once; subsequent callbacks must use the transaction's current value.
      if (!account && !usedInitialFallback) {
        usedInitialFallback = true;
        account = initialAccount;
      }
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
      payment = { status: "charged", matchId, boardCount, total, mainDeducted, bonusDeducted, houseFee, prizeContribution, paidAt: Date.now() };
      account.playBingoPayments[matchId] = payment;
      return account;
    });

    if (!result.committed || rejection || !payment) {
      const reason = rejection || "Entry fee could not be collected.";
      await db.ref(MATCH_PATH).transaction(current => {
        if (!current?.players?.[playerId] || current.players[playerId].feeSettled) return current;
        delete current.players[playerId];
        if (Object.keys(current.players || {}).length < 2 && current.status === "countdown") {
          current.status = "waiting";
          current.countdownStartedAt = null;
          current.countdownEndsAt = null;
        }
        return current;
      });
      console.warn("[Play Bingo fees] player removed before start:", playerId, reason);
      continue;
    }
    settled.push({ playerId, payment });
  }

  await recordHouseReceipts(matchId, settled
    .filter(item => item.payment?.houseFee > 0)
    .map(item => ({
      receiptKey: "entry-fee-" + item.playerId,
      amount: item.payment.houseFee
    })));

  const matchRef = db.ref(MATCH_PATH);
  const matchSnapshotBeforeTransaction = await matchRef.once("value");
  const initialMatch = matchSnapshotBeforeTransaction.val();
  let usedMatchFallback = false;

  const result = await matchRef.transaction(current => {
    // As with the wallet transaction, RTDB may first invoke this callback
    // with null from its local cache even though the authoritative read above
    // found the current match. Use that read once; never replace later values.
    if (!current && !usedMatchFallback) {
      usedMatchFallback = true;
      current = initialMatch;
    }
    if (!current || current.matchId !== matchId) return;
    current.feeSettlements = current.feeSettlements || {};
    for (const item of settled) {
      const player = current.players?.[item.playerId];
      if (!player || player.feeSettled || !item.payment) continue;
      const payment = item.payment;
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
  return Boolean(latest && latest.matchId === matchId && latest.status === "countdown" && Object.keys(latest.players || {}).length >= 2);
}

async function settleMatchWinners(matchSnapshot) {
  const matchId = String(matchSnapshot?.matchId || "");
  const sourceWinners = Array.isArray(matchSnapshot?.winners) ? matchSnapshot.winners : matchSnapshot?.winner ? [matchSnapshot.winner] : [];
  const winners = [...new Map(sourceWinners.filter(w => w?.telegramId != null).map(w => [String(w.telegramId), w])).values()];
  const pool = Math.max(0, Number(matchSnapshot?.prizePool || 0));
  if (!matchId || !winners.length || pool <= 0) return [];

  const baseShare = Math.floor((pool / winners.length) * 100) / 100;
  const remainder = Number((pool - baseShare * winners.length).toFixed(2));
  const payouts = [];
  for (let index = 0; index < winners.length; index++) {
    const playerId = String(winners[index].telegramId);
    const amount = Number((baseShare + (index === 0 ? remainder : 0)).toFixed(2));
    const walletRef = db.ref(getParticipantWalletPath(playerId, winners[index]));
    const walletSnapshot = await walletRef.once("value");
    const initialAccount = walletSnapshot.val();
    if (!initialAccount || (winners[index].isSimulator === true && (initialAccount.isSimulator !== true || initialAccount.accountType !== "simulator"))) {
      throw new Error("Winner wallet not found or simulator account is invalid for player " + playerId + "; payout was not applied.");
    }
    let usedInitialFallback = false;
    const result = await walletRef.transaction(account => {
      // RTDB can initially provide a null local value despite the authoritative
      // read above. Use that wallet snapshot once; later retries use current data.
      if (!account && !usedInitialFallback) {
        usedInitialFallback = true;
        account = initialAccount;
      }
      if (!account) return;
      account.playBingoPayouts = account.playBingoPayouts || {};
      const previous = account.playBingoPayouts[matchId];
      if (previous?.status === "paid") return account;
      account.balance = Number((Number(account.balance || 0) + amount).toFixed(2));
      account.playBingoPayouts[matchId] = { status: "paid", matchId, amount, paidAt: Date.now() };
      return account;
    });
    // Confirm from RTDB itself rather than relying on a variable mutated inside
    // the transaction callback, which may run more than once or not commit.
    const verifiedSnapshot = await walletRef.once("value");
    const verifiedAccount = verifiedSnapshot.val();
    const payoutRecord = verifiedAccount?.playBingoPayouts?.[matchId];
    if (!payoutRecord || payoutRecord.status !== "paid" || Number(payoutRecord.amount || 0) <= 0) {
      throw new Error("Winner payout could not be confirmed for player " + playerId + ".");
    }
    payouts.push({ telegramId: playerId, amount: Number(payoutRecord.amount) });
  }
  return payouts;
}

async function settleUnclaimedPrizePool(matchSnapshot) {
  const matchId = String(matchSnapshot?.matchId || "");
  const pool = Math.max(0, Number(matchSnapshot?.prizePool || 0));
  if (!matchId || pool <= 0) return 0;
  // Bug fix: this previously called the undefined recordHouseReceipt (singular),
  // which threw a ReferenceError. The function is recordHouseReceipts and takes
  // an array of { receiptKey, amount } entries.
  await recordHouseReceipts(matchId, [{ receiptKey: "unclaimed-prize-pool", amount: pool }]);
  const result = await db.ref(MATCH_PATH).transaction(match => {
    if (!match || match.matchId !== matchId || match.status !== "completed") return match;
    const winnersExist = Array.isArray(match.winners) ? match.winners.length > 0 : Boolean(match.winner);
    if (winnersExist) return match;
    match.prizePoolAwardedToHouse = true;
    match.prizePoolAwardedToHouseAt = match.prizePoolAwardedToHouseAt || Date.now();
    match.resetAt = Date.now();
    return match;
  });
  const latest = result.snapshot.val();
  if (!latest || latest.matchId !== matchId || latest.prizePoolAwardedToHouse !== true) {
    throw new Error("Unclaimed Play Bingo prize pool could not be confirmed as house revenue.");
  }
  return pool;
}

module.exports = { ENTRY_FEE, getWallet, checkBalance, collectMatchFees, settleMatchWinners, settleUnclaimedPrizePool };
