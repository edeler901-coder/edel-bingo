"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isSimulatorWindowOpen,
  getEligibleSimulators,
  addSimulatorsToMatch
} = require("../src/services/playBingoSimulators");

function timestampAtAddis(hour, minute) {
  return Date.UTC(2026, 11, 21, hour - 3, minute, 0);
}

function simulatorAccounts(count = 75) {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const id = "SIM" + String(index + 1).padStart(3, "0");
    return [id, {
      isSimulator: true,
      accountType: "simulator",
      username: "SimName" + index,
      displayName: "SimName" + index,
      balance: 100
    }];
  }));
}

test("simulator window uses Addis time and exact daily boundaries", () => {
  assert.equal(isSimulatorWindowOpen(timestampAtAddis(13, 38)), false);
  assert.equal(isSimulatorWindowOpen(timestampAtAddis(13, 39)), true);
  assert.equal(isSimulatorWindowOpen(timestampAtAddis(21, 38)), true);
  assert.equal(isSimulatorWindowOpen(timestampAtAddis(21, 39)), false);
});

test("only verified simulator accounts with two-cartela funds are eligible", () => {
  const accounts = simulatorAccounts(32);
  accounts.SIM001.accountType = "player";
  accounts.SIM002.balance = 19;
  assert.equal(getEligibleSimulators(accounts).length, 30);
});

test("a waiting match schedules 30–40 Sims to select two unique boards within 25 seconds", () => {
  const match = { status: "waiting", players: { "human-1": { boardNumbers: [1] } } };
  const startedAt = timestampAtAddis(15, 0);
  const result = addSimulatorsToMatch(match, simulatorAccounts(), startedAt);
  const plan = result.match.simulatorSelectionPlan || [];
  assert.ok(result.added >= 30 && result.added <= 40);
  assert.equal(plan.length, result.added);
  assert.ok(plan.every(item =>
    /^SIM\d{3}$/.test(item.id) && item.boardNumbers.length === 2 &&
    item.boardNumbers[0] !== item.boardNumbers[1] &&
    item.selectionAt >= startedAt && item.selectionAt < startedAt + 25000
  ));
  const allBoards = [1, ...plan.flatMap(item => item.boardNumbers)];
  assert.equal(new Set(allBoards).size, allBoards.length);
  assert.equal(result.match.simulatorsInitialized, true);
  assert.equal(result.match.status, "countdown");
  assert.equal(result.match.countdownEndsAt, startedAt + 25000);
  assert.equal(result.match.simulatorsOnly, false);
});

test("simulators do not join outside the window or join a match twice", () => {
  const outside = { status: "waiting", players: {} };
  assert.equal(addSimulatorsToMatch(outside, simulatorAccounts(), timestampAtAddis(22, 0)).added, 0);
  const active = { status: "playing", players: {} };
  assert.equal(addSimulatorsToMatch(active, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
  const once = { status: "waiting", players: {}, simulatorsInitialized: true };
  assert.equal(addSimulatorsToMatch(once, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
});
