"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isSimulatorWindowOpen,
  getEligibleSimulators,
  addSimulatorsToMatch,
  activateDueSimulatorSelections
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

test("Sims select two unique cartelas at random times within the 25-second window", () => {
  const match = { status: "waiting", players: { "human-1": { boardNumbers: [1] } } };
  const startedAt = timestampAtAddis(15, 0);
  const result = addSimulatorsToMatch(match, simulatorAccounts(), startedAt);
  const plan = result.match.simulatorSelectionPlan || [];
  assert.ok(result.added >= 30 && result.added <= 40);
  assert.equal(plan.length, result.added);
  assert.ok(plan.every(item =>
    /^SIM\d{3}$/.test(item.id) &&
    item.selectionAt >= startedAt && item.selectionAt < startedAt + 25000 &&
    !Object.prototype.hasOwnProperty.call(item, "boardNumbers")
  ));
  assert.ok(new Set(plan.map(item => Math.floor((item.selectionAt - startedAt) / 5000))).size >= 3);
  const firstDue = Math.min(...plan.map(item => item.selectionAt));
  const early = activateDueSimulatorSelections(result.match, firstDue - 1);
  assert.equal(early.activated, 0);
  const activated = activateDueSimulatorSelections(result.match, startedAt + 25000);
  const simulators = Object.entries(activated.match.players).filter(([, player]) => player.isSimulator === true);
  assert.equal(activated.activated, result.added);
  assert.equal(simulators.length, result.added);
  assert.ok(simulators.every(([id, player]) =>
    /^SIM\d{3}$/.test(id) && player.boardNumbers.length === 2 &&
    player.boardNumbers[0] !== player.boardNumbers[1]
  ));
  const allBoards = Object.values(activated.match.players).flatMap(player => player.boardNumbers);
  assert.equal(new Set(allBoards).size, allBoards.length);
  assert.equal(activated.match.simulatorsOnly, false);
});

test("simulators do not join outside the window or join a match twice", () => {
  const outside = { status: "waiting", players: {} };
  assert.equal(addSimulatorsToMatch(outside, simulatorAccounts(), timestampAtAddis(22, 0)).added, 0);
  const active = { status: "playing", players: {} };
  assert.equal(addSimulatorsToMatch(active, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
  const once = { status: "waiting", players: {}, simulatorsInitialized: true };
  assert.equal(addSimulatorsToMatch(once, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
});
