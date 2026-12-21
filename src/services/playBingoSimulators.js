"use strict";

const crypto = require("crypto");

const SIMULATOR_WINDOW_TIME_ZONE = "Africa/Addis_Ababa";
const SIMULATOR_WINDOW_START_MINUTES = 13 * 60 + 39;
const SIMULATOR_WINDOW_END_MINUTES = 21 * 60 + 39;
const SIMULATOR_MIN_PER_MATCH = 30;
const SIMULATOR_MAX_PER_MATCH = 40;
const SIMULATOR_BOARDS_PER_MATCH = 2;
const SIMULATOR_ENTRY_FEE = 10;

function addMinutesInAddis(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: SIMULATOR_WINDOW_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(now));
  const hour = Number(parts.find(part => part.type === "hour")?.value);
  const minute = Number(parts.find(part => part.type === "minute")?.value);
  return hour * 60 + minute;
}

function isSimulatorWindowOpen(now = Date.now()) {
  const minutes = addMinutesInAddis(now);
  return minutes >= SIMULATOR_WINDOW_START_MINUTES &&
    minutes < SIMULATOR_WINDOW_END_MINUTES;
}

function shuffle(values) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const swapIndex = crypto.randomInt(index + 1);
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

function getEligibleSimulators(accounts) {
  return Object.entries(accounts || {})
    .filter(([id, account]) =>
      /^SIM\d{3}$/.test(id) &&
      account?.isSimulator === true &&
      account?.accountType === "simulator" &&
      Number(account.balance || 0) + Number(account.bonusBalance || 0) >=
        SIMULATOR_ENTRY_FEE * SIMULATOR_BOARDS_PER_MATCH
    )
    .map(([id, account]) => ({
      id,
      displayName: String(account.displayName || account.username || id).trim().slice(0, 80),
      username: String(account.username || account.displayName || id).trim().slice(0, 80)
    }));
}

function addSimulatorsToMatch(match, accounts, now = Date.now()) {
  if (!match || match.status !== "waiting" || match.simulatorsInitialized === true ||
      !isSimulatorWindowOpen(now)) {
    return { added: 0, match };
  }

  const players = match.players || (match.players = {});
  const used = new Set();
  for (const player of Object.values(players)) {
    for (const boardNumber of player.boardNumbers || []) used.add(Number(boardNumber));
  }
  const availableBoards = shuffle(
    Array.from({ length: 200 }, (_, index) => index + 1)
      .filter(number => !used.has(number))
  );
  const eligible = shuffle(getEligibleSimulators(accounts)
    .filter(simulator => !players[simulator.id]));
  const maxByBoards = Math.floor(availableBoards.length / SIMULATOR_BOARDS_PER_MATCH);
  const maxCount = Math.min(SIMULATOR_MAX_PER_MATCH, eligible.length, maxByBoards);
  if (maxCount < SIMULATOR_MIN_PER_MATCH) return { added: 0, match };

  const count = SIMULATOR_MIN_PER_MATCH +
    crypto.randomInt(Math.min(SIMULATOR_MAX_PER_MATCH, maxCount) - SIMULATOR_MIN_PER_MATCH + 1);
  for (const simulator of eligible.slice(0, count)) {
    const boardNumbers = availableBoards.splice(0, SIMULATOR_BOARDS_PER_MATCH);
    players[simulator.id] = {
      telegramId: simulator.id,
      displayName: simulator.displayName,
      username: simulator.username,
      isSimulator: true,
      accountType: "simulator",
      boardNumbers,
      joinedAt: now,
      connected: true
    };
  }

  match.simulatorsInitialized = true;
  match.simulatorsJoinedAt = now;
  return { added: count, match };
}

module.exports = {
  SIMULATOR_BOARDS_PER_MATCH,
  SIMULATOR_ENTRY_FEE,
  isSimulatorWindowOpen,
  getEligibleSimulators,
  addSimulatorsToMatch
};
