const crypto = require("crypto");
const { db } = require("../config/firebase");
const { ensureBoardCatalog } = require("./boardCatalog");
const {
  addSimulatorsToMatch,
  isSimulatorWindowOpen,
  getEligibleSimulators,
  activateDueSimulatorSelections: applyDueSimulatorSelections
} = require("./playBingoSimulators");

const MATCH_PATH = "playBingoEngine/currentMatch";
const TOTAL_BOARDS = 300;
const TOTAL_NUMBERS = 75;
const COUNTDOWN_MS = 30000;
const CALL_INTERVAL_MS = 4000;
const CLAIM_BATCH_MS = 300;

function shuffleNumbers() {
  const values = Array.from({ length: TOTAL_NUMBERS }, (_, index) => index + 1);
  for (let i = values.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

let boardCache = null;
let boardCachePromise = null;
let lastInsufficientSimulatorReadAt = 0;

async function loadBoardCache() {
  if (boardCache) return boardCache;
  if (!boardCachePromise) {
    boardCachePromise = ensureBoardCatalog().then(permanentCatalog => {
      const catalog = {};
      for (let number = 1; number <= TOTAL_BOARDS; number++) {
        const saved = permanentCatalog?.[String(number)];
        if (!saved?.card) {
          throw new Error("Permanent cartela " + number + " is missing.");
        }
        const letters = ["B", "I", "N", "G", "O"];
        const rows = Array.from({ length: 5 }, (_, row) =>
          letters.map(letter => Number(saved.card[letter][row]))
        );
        catalog[number] = {
          boardNumber: number,
          card: saved.card,
          rows
        };
      }
      boardCache = catalog;
      return boardCache;
    }).catch(error => {
      boardCachePromise = null;
      throw error;
    });
  }
  return boardCachePromise;
}

async function getBoard(boardNumber) {
  const number = Number(boardNumber);
  if (!Number.isInteger(number) || number < 1 || number > TOTAL_BOARDS) {
    throw new Error("Invalid cartela number.");
  }
  const catalog = await loadBoardCache();
  return catalog[number];
}

function createMatch(now = Date.now()) {
  return {
    matchId: "PB-" + now + "-" + crypto.randomBytes(3).toString("hex"),
    status: "waiting",
    createdAt: now,
    countdownEndsAt: null,
    startedAt: null,
    nextCallAt: null,
    players: {},
    calledNumbers: [],
    numberPool: shuffleNumbers(),
    currentCall: null,
    winner: null,
    completedAt: null,
    resetAt: null
  };
}

function playerCount(match) {
  return Object.keys(match?.players || {}).length;
}

function usedBoardNumbers(match, exceptPlayerId = null) {
  const used = new Set();
  for (const [playerId, player] of Object.entries(match?.players || {})) {
    if (playerId === exceptPlayerId) continue;
    for (const value of player.boardNumbers || []) used.add(Number(value));
  }
  for (const pending of match?.simulatorSelectionPlan || []) {
    for (const value of pending.boardNumbers || []) used.add(Number(value));
  }
  return used;
}

async function startSimulatorMatchIfIdle(now = Date.now()) {
  if (!isSimulatorWindowOpen(now)) return false;
  if (now - lastInsufficientSimulatorReadAt < 30000) return false;
  const accountsSnapshot = await db.ref("simulators").once("value");
  const accounts = accountsSnapshot.val() || {};
  if (getEligibleSimulators(accounts).length < 30) {
    lastInsufficientSimulatorReadAt = now;
    return false;
  }
  lastInsufficientSimulatorReadAt = 0;

  const ref = db.ref(MATCH_PATH);
  const result = await ref.transaction(current => {
    if (current) return current;
    const match = createMatch(now);
    const selection = addSimulatorsToMatch(match, accounts, now);
    return selection.added >= 30 ? selection.match : null;
  });
  return Boolean(result.committed && result.snapshot.val());
}

async function activateDueSimulatorSelections(matchId, now = Date.now()) {
  const ref = db.ref(MATCH_PATH);
  const result = await ref.transaction(match => {
    if (!match || match.matchId !== matchId || !Array.isArray(match.simulatorSelectionPlan)) return match;
    const activation = applyDueSimulatorSelections(match, now);
    return activation.activated ? activation.match : match;
  });
  return result.snapshot.val();
}

async function joinMatch(telegramId, displayName, requestedBoards) {
  const playerId = String(telegramId);
  const boardNumbers = [...new Set((requestedBoards || []).map(Number))];

  if (!playerId || !boardNumbers.length || boardNumbers.length > 10 ||
      boardNumbers.some(number =>
        !Number.isInteger(number) || number < 1 || number > TOTAL_BOARDS
      )) {
    throw new Error("Select at least one valid cartela.");
  }

  let simulatorAccounts = {};
  if (isSimulatorWindowOpen()) {
    const simulatorSnapshot = await db.ref("simulators").once("value");
    simulatorAccounts = simulatorSnapshot.val() || {};
  }

  let rejection = null;
  const ref = db.ref(MATCH_PATH);
  const result = await ref.transaction(currentValue => {
    rejection = null;
    const now = Date.now();
    let match = currentValue;

    if (match?.status === "completed" && Number(match.resetAt || 0) <= now) {
      match = null;
    }
    if (!match) match = createMatch(now);

    const existingPlayer = match.players?.[playerId];
    if (match.status === "completed" || match.status === "claiming") {
      rejection = "The previous match is finishing. Please try again.";
      return;
    }
    if (match.status === "countdown" && Number(match.countdownEndsAt || 0) <= now) {
      rejection = "The countdown has ended. Cartelas are locked while the game starts.";
      return;
    }
    if (match.status === "playing") {
      rejection = "The game has started. Cartelas are locked until it finishes.";
      return;
    }

    const used = usedBoardNumbers(match, playerId);
    if ((existingPlayer?.boardNumbers?.length || 0) + boardNumbers.filter(number => !(existingPlayer?.boardNumbers || []).map(Number).includes(number)).length > 10) {
      rejection = "You can select a maximum of 10 cartelas.";
      return;
    }

    for (const number of boardNumbers) {
      if (used.has(number)) {
        rejection = "Cartela " + number + " is already selected by another player.";
        return;
      }
    }

    match.players = match.players || {};
    const player = existingPlayer || {
      telegramId: playerId,
      displayName: String(displayName || "Player").slice(0, 80),
      boardNumbers: [],
      joinedAt: now,
      connected: true
    };

    player.displayName = String(displayName || player.displayName || "Player").slice(0, 80);
    player.connected = true;
    player.boardNumbers = Array.isArray(player.boardNumbers) ? player.boardNumbers : [];
    for (const number of boardNumbers) {
      if (!player.boardNumbers.includes(number)) player.boardNumbers.push(number);
    }
    match.players[playerId] = player;
    if (match.simulatorsOnly === true) match.simulatorsOnly = false;

    if (match.status === "waiting" && isSimulatorWindowOpen(now)) {
      addSimulatorsToMatch(match, simulatorAccounts, now);
    }

    if (match.status === "waiting" && playerCount(match) >= 2) {
      match.status = "countdown";
      match.countdownStartedAt = now;
      match.countdownEndsAt = now + COUNTDOWN_MS;
    }
    return match;
  });

  const joinedMatch = result.snapshot.val();
  console.log("Play Bingo join result:", {
    status: joinedMatch?.status || null,
    playerCount: playerCount(joinedMatch),
    countdownEndsAt: joinedMatch?.countdownEndsAt || null
  });

  if (!result.committed || rejection) {
    throw new Error(rejection || "Could not join the Play Bingo match.");
  }

  return result.snapshot.val();
}

async function addBoardsWithResult(telegramId, requestedBoardNumbers) {
  const playerId = String(telegramId);
  const boardNumbers = [...new Set((Array.isArray(requestedBoardNumbers) ? requestedBoardNumbers : [requestedBoardNumbers]).map(Number))];

  if (!playerId || !boardNumbers.length || boardNumbers.length > 10 ||
      boardNumbers.some(number => !Number.isInteger(number) || number < 151 || number > TOTAL_BOARDS)) {
    throw new Error("Select between 1 and 10 valid additional cartelas (151–300).");
  }

  const ref = db.ref(MATCH_PATH);
  const initialSnapshot = await ref.once("value");
  const initialMatch = initialSnapshot.val();
  if (!initialMatch?.players?.[playerId]) {
    throw new Error("You are not in the current match. Please rejoin and try again.");
  }

  let rejection = null;
  let addedBoards = [];
  let skippedBoards = [];
  const result = await ref.transaction(currentMatch => {
    rejection = null;
    addedBoards = [];
    skippedBoards = [];
    const now = Date.now();
    const match = currentMatch || initialMatch;
    const player = match?.players?.[playerId];
    if (!player) {
      rejection = "You are not in the current match.";
      return;
    }
    if (match.status === "countdown" && Number(match.countdownEndsAt || 0) <= now) {
      rejection = "The countdown has ended. Cartelas are locked while the game starts.";
      return;
    }
    if (match.status !== "waiting" && match.status !== "countdown") {
      rejection = "The game has started. Cartelas are locked until it finishes.";
      return;
    }

    player.boardNumbers = Array.isArray(player.boardNumbers) ? player.boardNumbers.map(Number) : [];
    const newBoards = boardNumbers.filter(number => !player.boardNumbers.includes(number));
    const used = usedBoardNumbers(match, playerId);
    for (const number of newBoards) {
      if (used.has(number)) skippedBoards.push(number);
      else addedBoards.push(number);
    }

    if (!addedBoards.length) {
      rejection = "None of the selected cartelas are available. They may have been reserved by other players.";
      return;
    }
    if (player.boardNumbers.length + addedBoards.length > 10) {
      rejection = "You can select a maximum of 10 cartelas.";
      return;
    }

    player.boardNumbers.push(...addedBoards);
    player.connected = true;
    return match;
  });

  if (!result.committed || rejection) {
    throw new Error(rejection || "Could not add the selected cartelas.");
  }
  return {
    match: result.snapshot.val(),
    addedBoards,
    skippedBoards
  };
}

async function addBoards(telegramId, requestedBoardNumbers) {
  const result = await addBoardsWithResult(telegramId, requestedBoardNumbers);
  return result.match;
}

async function addBoard(telegramId, boardNumber) {
  return addBoards(telegramId, [boardNumber]);
}

async function removeBoard(telegramId, requestedBoardNumber) {
  const playerId = String(telegramId);
  const boardNumber = Number(requestedBoardNumber);
  if (!playerId || !Number.isInteger(boardNumber) || boardNumber < 151 || boardNumber > TOTAL_BOARDS) {
    throw new Error("Only additional cartelas 151–300 can be removed this way.");
  }

  const ref = db.ref(MATCH_PATH);
  const initialSnapshot = await ref.once("value");
  const initialMatch = initialSnapshot.val();
  if (!initialMatch?.players?.[playerId]) {
    throw new Error("You are not in the current match.");
  }

  let rejection = null;
  const result = await ref.transaction(currentMatch => {
    rejection = null;
    const now = Date.now();
    const match = currentMatch || initialMatch;
    const player = match?.players?.[playerId];
    if (!player) {
      rejection = "You are not in the current match.";
      return;
    }
    if (match.status === "countdown" && Number(match.countdownEndsAt || 0) <= now) {
      rejection = "The countdown has ended. Cartelas are locked while the game starts.";
      return;
    }
    if (match.status !== "waiting" && match.status !== "countdown") {
      rejection = "The game has started. Cartelas are locked until it finishes.";
      return;
    }

    player.boardNumbers = Array.isArray(player.boardNumbers) ? player.boardNumbers.map(Number) : [];
    if (player.boardNumbers.length <= 1) {
      rejection = "Keep at least one cartela. Use Leave Game to leave with a single cartela.";
      return;
    }
    if (!player.boardNumbers.includes(boardNumber)) {
      rejection = "That cartela is not currently held by you.";
      return;
    }

    player.boardNumbers = player.boardNumbers.filter(number => number !== boardNumber);
    player.connected = true;
    return match;
  });

  if (!result.committed || rejection) {
    throw new Error(rejection || "Could not remove that cartela.");
  }
  return result.snapshot.val();
}

function hasWinningPattern(boardNumber, calledNumbers) {
  const card = boardCache?.[Number(boardNumber)]?.card;
  if (!card) return false;
  const called = new Set((calledNumbers || []).map(Number));
  const letters = ["B", "I", "N", "G", "O"];
  const isMarked = number => Number(number) === 0 || called.has(Number(number));
  const lines = [];

  for (let row = 0; row < 5; row++) {
    lines.push(letters.map(letter => card[letter][row]));
  }
  // Each B/I/N/G/O array is a vertical column on the cartela.
  for (const letter of letters) {
    lines.push(card[letter]);
  }
  lines.push(
    Array.from({ length: 5 }, (_, index) => card[letters[index]][index]),
    Array.from({ length: 5 }, (_, index) => card[letters[index]][4 - index]),
    [card.B[0], card.O[0], card.B[4], card.O[4]]
  );

  return lines.some(line => line.every(isMarked));
}

function getWinningCompletion(boardNumber, calledNumbers) {
  const card = boardCache?.[Number(boardNumber)]?.card;
  if (!card) return null;
  const calls = (calledNumbers || []).map(Number);
  const callIndexes = new Map(calls.map((number, index) => [number, index]));
  const letters = ["B", "I", "N", "G", "O"];
  const lines = [];

  for (let row = 0; row < 5; row++) {
    lines.push(letters.map(letter => card[letter][row]));
  }
  for (const letter of letters) lines.push(card[letter]);
  lines.push(
    Array.from({ length: 5 }, (_, index) => card[letters[index]][index]),
    Array.from({ length: 5 }, (_, index) => card[letters[index]][4 - index]),
    [card.B[0], card.O[0], card.B[4], card.O[4]]
  );

  let earliestIndex = Infinity;
  for (const line of lines) {
    let completionIndex = -1;
    let complete = true;
    for (const value of line) {
      const number = Number(value);
      if (number === 0) continue;
      const index = callIndexes.get(number);
      if (index === undefined) {
        complete = false;
        break;
      }
      completionIndex = Math.max(completionIndex, index);
    }
    if (complete) earliestIndex = Math.min(earliestIndex, completionIndex);
  }

  if (!Number.isFinite(earliestIndex) || earliestIndex < 0) return null;
  return { callIndex: earliestIndex, callNumber: calls[earliestIndex] };
}

function hasFourCorners(boardNumber, calledNumbers) {
  const card = boardCache?.[Number(boardNumber)]?.card;
  if (!card) return false;
  const called = new Set((calledNumbers || []).map(Number));
  return [card.B[0], card.O[0], card.B[4], card.O[4]]
    .every(number => called.has(Number(number)));
}

async function claimBingo(telegramId, requestedBoardNumber = null) {
  const playerId = String(telegramId);
  await loadBoardCache();
  const initialPlayer = (await db.ref(MATCH_PATH).once("value")).val()?.players?.[playerId];
  const accountPath = initialPlayer?.isSimulator === true ? "simulators/" : "players/";
  // Only the phone number is needed (for the winner's last-4 display), so read
  // that single field instead of the whole account and its payment history.
  const phoneSnapshot = await db.ref(accountPath + playerId + "/phoneNumber").once("value");
  const phoneDigits = String(phoneSnapshot.val() || "").replace(/\\D/g, "");
  const phoneLast4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : "";
  let rejection = null;
  let winningRecord = null;
  const ref = db.ref(MATCH_PATH);

  // Read the authoritative match first. A transaction can initially receive
  // an empty local-cache value even while the server has an active match.
  const initialSnapshot = await ref.once("value");
  const initialMatch = initialSnapshot.val();

  const result = await ref.transaction(currentMatch => {
    rejection = null;
    winningRecord = null;
    const now = Date.now();
    const match = currentMatch || initialMatch;
    const existingWinners = Array.isArray(match?.winners)
      ? match.winners
      : match?.winner ? [match.winner] : [];
    const claimWindowOpen = match?.status === "playing" ||
      (match?.status === "claiming" && Number(match.claimBatchEndsAt || 0) >= now);

    if (!match || !claimWindowOpen) {
      rejection = "The match is not active.";
      return;
    }

    const player = match.players?.[playerId];
    if (!player) {
      rejection = "You are not a player in this match.";
      return;
    }
    if (existingWinners.some(winner => String(winner.telegramId) === playerId)) {
      rejection = "Your BINGO claim has already been recorded.";
      return;
    }

    const playerBoards = (player.boardNumbers || []).map(Number);
    const requestedNumber = requestedBoardNumber == null ? null : Number(requestedBoardNumber);
    const ownsRequestedBoard = requestedNumber != null && playerBoards.includes(requestedNumber);
    const boardNumber = requestedNumber == null
      ? playerBoards.find(number => hasWinningPattern(number, match.calledNumbers || []))
      : ownsRequestedBoard && hasWinningPattern(requestedNumber, match.calledNumbers || [])
        ? requestedNumber
        : null;
    if (!boardNumber) {
      if (ownsRequestedBoard) {
        // The entry fee was already settled at game start: its 80% prize
        // contribution stays in match.prizePool; the house's 20% is unchanged.
        if (playerBoards.length > 1) {
          player.boardNumbers = playerBoards.filter(number => number !== requestedNumber);
          match.forfeitedBoards = match.forfeitedBoards || {};
          match.forfeitedBoards[playerId] = match.forfeitedBoards[playerId] || {};
          match.forfeitedBoards[playerId][String(requestedNumber)] = {
            forfeitedAt: now,
            reason: "invalid-bingo-claim"
          };
        } else {
          match.forfeitedPlayers = match.forfeitedPlayers || {};
          match.forfeitedPlayers[playerId] = {
            forfeitedAt: now,
            boardNumber: requestedNumber,
            reason: "invalid-bingo-claim"
          };
          delete match.players[playerId];
          if (Object.keys(match.players || {}).length === 0) {
            // No active players remain: stop number calling and let the
            // existing controller settle any unclaimed prize pool and reset.
            match.status = "completed";
            match.completedAt = now;
            match.resetAt = now;
            match.nextCallAt = null;
            match.claimBatchEndsAt = null;
          }
        }
        rejection = "Invalid BINGO claim. The cartela has been forfeited.";
        return match;
      }
      rejection = "That cartela is not active for you.";
      return;
    }

    let winningBoardNumber = boardNumber;
    let claimantCompletion = getWinningCompletion(winningBoardNumber, match.calledNumbers || []);
    for (const candidateBoardNumber of playerBoards) {
      const completion = getWinningCompletion(candidateBoardNumber, match.calledNumbers || []);
      if (completion && (!claimantCompletion || completion.callIndex < claimantCompletion.callIndex)) {
        winningBoardNumber = candidateBoardNumber;
        claimantCompletion = completion;
      }
    }
    if (!claimantCompletion) {
      rejection = "That cartela is not active for you.";
      return;
    }

    // A claim automatically includes every active player whose earliest
    // winning cartela completed on this exact called number. Players who
    // completed on an earlier or later call are not added to this winner group.
    const addedWinners = [];
    for (const [candidateId, candidate] of Object.entries(match.players || {})) {
      if (existingWinners.some(winner => String(winner.telegramId) === String(candidateId))) continue;
      let candidateBoard = null;
      let candidateCompletion = null;
      for (const candidateBoardNumber of (candidate.boardNumbers || []).map(Number)) {
        const completion = getWinningCompletion(candidateBoardNumber, match.calledNumbers || []);
        if (completion && (!candidateCompletion || completion.callIndex < candidateCompletion.callIndex)) {
          candidateBoard = candidateBoardNumber;
          candidateCompletion = completion;
        }
      }
      if (!candidateCompletion || candidateCompletion.callIndex !== claimantCompletion.callIndex) continue;

      const record = {
        telegramId: String(candidateId),
        displayName: candidate.displayName || candidate.username || "Player",
        ...(candidate.isSimulator === true ? { isSimulator: true, username: candidate.username || candidate.displayName || String(candidateId) } : {}),
        ...(String(candidateId) === playerId && phoneLast4 ? { phoneLast4 } : {}),
        boardNumber: Number(candidateBoard),
        card: boardCache[Number(candidateBoard)].rows,
        winningCallNumber: claimantCompletion.callNumber,
        winningCallIndex: claimantCompletion.callIndex,
        claimedAt: now,
        ...(String(candidateId) === playerId ? {} : { autoIncluded: true })
      };
      addedWinners.push(record);
      if (String(candidateId) === playerId) winningRecord = record;
    }

    if (!winningRecord) {
      rejection = "BINGO could not be confirmed.";
      return;
    }
    match.winners = [...existingWinners, ...addedWinners];
    match.winner = match.winners[0];
    if (match.status === "playing") {
      match.status = "claiming";
      match.claimBatchEndsAt = now + CLAIM_BATCH_MS;
      match.completedAt = now;
      match.nextCallAt = null;
    }
    return match;
  });

  if (!result.committed || !winningRecord) {
    throw new Error(rejection || "BINGO could not be confirmed.");
  }

  return winningRecord;
}

async function leaveMatch(telegramId) {
  const playerId = String(telegramId);
  let rejection = null;
  const ref = db.ref(MATCH_PATH);

  const result = await ref.transaction(match => {
    rejection = null;
    const now = Date.now();
    if (!match?.players?.[playerId]) return match;

    if (match.status === "countdown" && Number(match.countdownEndsAt || 0) <= now) {
      rejection = "The countdown has ended. Your place is locked until the match finishes.";
      return;
    }
    if (match.status === "playing" || match.status === "claiming") {
      rejection = "Your place stays in the active match until it finishes.";
      return;
    }

    delete match.players[playerId];
    if (match.status === "countdown" && playerCount(match) < 2) {
      match.status = "waiting";
      match.countdownStartedAt = null;
      match.countdownEndsAt = null;
    }
    return match;
  });

  if (!result.committed || rejection) throw new Error(rejection || "Could not leave the match.");
  return result.snapshot.val();
}

async function continueAfterWinner(telegramId) {
  const playerId = String(telegramId);
  const engineRef = db.ref("playBingoEngine");
  const matchSnapshot = await db.ref(MATCH_PATH).once("value");
  const match = matchSnapshot.val();
  const winners = Array.isArray(match?.winners) ? match.winners : match?.winner ? [match.winner] : [];

  if (match && ["claiming", "completed"].includes(match.status) &&
      winners.length && match.players?.[playerId]) {
    const settlementRef = db.ref("playBingoEngine/settlements/" + match.matchId);
    const settlementResult = await settlementRef.transaction(existing => existing || ({
      matchId: match.matchId,
      status: "pending",
      match: {
        matchId: match.matchId,
        winners,
        winner: match.winner || winners[0],
        prizePool: Number(match.prizePool || 0),
        houseRevenue: Number(match.houseRevenue || 0),
        completedAt: match.completedAt || Date.now()
      },
      createdAt: Date.now()
    }));
    if (!settlementResult.committed) {
      throw new Error("Winner payout could not be safely queued. Please try Continue again.");
    }

    const archivedResult = {
      matchId: match.matchId,
      winners,
      calledNumbers: match.calledNumbers || [],
      completedAt: match.completedAt || Date.now(),
      prizePool: Number(match.prizePool || 0)
    };

    await engineRef.transaction(engine => {
      if (!engine) return engine;
      const current = engine.currentMatch;
      if (!current || current.matchId !== match.matchId) return engine;
      engine.playerResults = engine.playerResults || {};
      for (const id of Object.keys(current.players || {})) {
        engine.playerResults[id] = archivedResult;
      }
      engine.currentMatch = null;
      return engine;
    });
  }

  await db.ref("playBingoEngine/playerResults/" + playerId).remove();
  return true;
}

async function getMatchState(telegramId) {
  const snapshot = await db.ref(MATCH_PATH).once("value");
  const pendingResultSnapshot = await db.ref("playBingoEngine/playerResults/" + String(telegramId)).once("value");
  const match = snapshot.val();
  const pendingWinnerResult = pendingResultSnapshot.val();
  const playerId = String(telegramId);
  const player = match?.players?.[playerId] || null;
  const used = usedBoardNumbers(match);

  const availableBoards = Array.from({ length: TOTAL_BOARDS }, (_, index) => {
    const boardNumber = index + 1;
    return { boardNumber, available: !used.has(boardNumber) };
  });

  const catalog = await loadBoardCache();
  const playerBoards = (player?.boardNumbers || []).map(boardNumber => catalog[Number(boardNumber)]).filter(Boolean);

  return {
    joined: Boolean(player),
    forfeited: Boolean(match?.forfeitedPlayers?.[playerId]),
    pendingWinnerResult,
    wallet: null,
    availableBoards,
    playerBoards,
    match: match ? {
      matchId: match.matchId,
      status: match.status,
      playerCount: playerCount(match),
      players: Object.values(match.players || {}).map(item => ({
        displayName: item.displayName || item.username || "Player",
        username: item.username || null,
        isSimulator: item.isSimulator === true,
        boardNumbers: item.boardNumbers || []
      })),
      countdownEndsAt: match.countdownEndsAt || null,
      calledNumbers: match.calledNumbers || [],
      currentCall: match.currentCall || null,
      winner: match.winner || null,
      winners: Array.isArray(match.winners) ? match.winners : (match.winner ? [match.winner] : []),
      resetAt: match.resetAt || null,
      prizePool: Number(match.prizePool || 0),
      houseRevenue: Number(match.houseRevenue || 0)
    } : null
  };
}

function getBoardAvailability(match, start, end) {
  const used = usedBoardNumbers(match);
  return Array.from({ length: end - start + 1 }, (_, index) => {
    const boardNumber = start + index;
    return { boardNumber, available: !used.has(boardNumber) };
  });
}

module.exports = {
  getBoard,
  getBoardAvailability,
  startSimulatorMatchIfIdle,
  activateDueSimulatorSelections,
  getMatchState,
  continueAfterWinner,
  joinMatch,
  addBoard,
  addBoards,
  addBoardsWithResult,
  removeBoard,
  claimBingo,
  leaveMatch,
  hasFourCorners,
  hasWinningPattern
};
