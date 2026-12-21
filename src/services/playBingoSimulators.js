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
  const availableCount = Math.max(0, 300 - used.size);
  const eligible = shuffle(getEligibleSimulators(accounts)
    .filter(simulator => !players[simulator.id]));
  const maxCount = Math.min(SIMULATOR_MAX_PER_MATCH, eligible.length,
    Math.floor(availableCount / SIMULATOR_BOARDS_PER_MATCH));
  if (maxCount < SIMULATOR_MIN_PER_MATCH) return { added: 0, match };

  const count = SIMULATOR_MIN_PER_MATCH +
    crypto.randomInt(Math.min(SIMULATOR_MAX_PER_MATCH, maxCount) - SIMULATOR_MIN_PER_MATCH + 1);
  const selectionEndsAt = now + 25000;
  const selectionTimes = Array.from({ length: 5 }, (_, bucket) =>
    now + bucket * 5000 + crypto.randomInt(0, 4501)
  );
  match.simulatorSelectionPlan = shuffle(eligible.slice(0, count)).map((simulator, index) => {
    const bucket = Math.floor(index * 5 / count);
    return {
      id: simulator.id,
      displayName: simulator.displayName,
      username: simulator.username,
      selectionAt: selectionTimes[bucket]
    };
  }).sort((a, b) => a.selectionAt - b.selectionAt);

  match.simulatorsInitialized = true;
  match.simulatorsJoinedAt = now;
  match.simulatorSelectionEndsAt = selectionEndsAt;
  match.status = "countdown";
  match.countdownStartedAt = now;
  match.countdownEndsAt = selectionEndsAt;
  match.simulatorsOnly = !Object.values(players).some(player => player?.isSimulator !== true);
  return { added: count, match };
}

function activateDueSimulatorSelections(match, now = Date.now()) {
  if (!match || !Array.isArray(match.simulatorSelectionPlan)) return { activated: 0, match };
  const due = match.simulatorSelectionPlan.filter(item => Number(item.selectionAt || 0) <= now);
  if (!due.length) return { activated: 0, match };

  const players = match.players || (match.players = {});
  const used = new Set();
  for (const player of Object.values(players)) {
    for (const boardNumber of player.boardNumbers || []) used.add(Number(boardNumber));
  }
  const available = shuffle(Array.from({ length: 300 }, (_, index) => index + 1)
    .filter(number => !used.has(number)));
  const activatedIds = [];
  for (const item of due) {
    if (players[item.id] || available.length < SIMULATOR_BOARDS_PER_MATCH) continue;
    players[item.id] = {
      telegramId: item.id,
      displayName: item.displayName,
      username: item.username,
      isSimulator: true,
      accountType: "simulator",
      boardNumbers: available.splice(0, SIMULATOR_BOARDS_PER_MATCH),
      joinedAt: Number(item.selectionAt || now),
      connected: true
    };
    activatedIds.push(item.id);
  }
  const activated = new Set(activatedIds);
  match.simulatorSelectionPlan = match.simulatorSelectionPlan.filter(item => !activated.has(item.id));
  match.simulatorsSelectedCount = Object.keys(players).filter(id => players[id]?.isSimulator === true).length;
  return { activated: activatedIds.length, match };
}

module.exports = {
  SIMULATOR_BOARDS_PER_MATCH,
  SIMULATOR_ENTRY_FEE,
  isSimulatorWindowOpen,
  getEligibleSimulators,
  addSimulatorsToMatch,
  activateDueSimulatorSelections
};
