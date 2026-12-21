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

test("a waiting match receives 30–40 unique simulators with two unique boards each", () => {
  const match = { status: "waiting", players: { "human-1": { boardNumbers: [1] } } };
  const result = addSimulatorsToMatch(match, simulatorAccounts(), timestampAtAddis(15, 0));
  const simulators = Object.entries(result.match.players).filter(([, player]) => player.isSimulator === true);
  assert.ok(result.added >= 30 && result.added <= 40);
  assert.equal(simulators.length, result.added);
  assert.ok(simulators.every(([id, player]) =>
    /^SIM\d{3}$/.test(id) && player.boardNumbers.length === 2 &&
    player.boardNumbers[0] !== player.boardNumbers[1]
  ));
  const allBoards = Object.values(result.match.players).flatMap(player => player.boardNumbers);
  assert.equal(new Set(allBoards).size, allBoards.length);
  assert.equal(result.match.simulatorsInitialized, true);
});

test("simulators do not join outside the window or join a match twice", () => {
  const outside = { status: "waiting", players: {} };
  assert.equal(addSimulatorsToMatch(outside, simulatorAccounts(), timestampAtAddis(22, 0)).added, 0);
  const active = { status: "playing", players: {} };
  assert.equal(addSimulatorsToMatch(active, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
  const once = { status: "waiting", players: {}, simulatorsInitialized: true };
  assert.equal(addSimulatorsToMatch(once, simulatorAccounts(), timestampAtAddis(15, 0)).added, 0);
});
