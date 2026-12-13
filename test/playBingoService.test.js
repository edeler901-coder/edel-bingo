"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentMatch = null;

function clone(value) {
  return value == null ? value : structuredClone(value);
}

const db = {
  ref(path) {
    assert.equal(path, "playBingoEngine/currentMatch");
    return {
      async once() {
        return { val: () => clone(currentMatch) };
      },
      async transaction(update) {
        const proposed = update(clone(currentMatch));
        if (proposed === undefined) {
          return {
            committed: false,
            snapshot: { val: () => clone(currentMatch) }
          };
        }
        currentMatch = clone(proposed);
        return {
          committed: true,
          snapshot: { val: () => clone(currentMatch) }
        };
      }
    };
  }
};

const configPath = require.resolve("../src/config/firebase");
const configModule = new Module(configPath);
configModule.filename = configPath;
configModule.loaded = true;
configModule.exports = { db };
require.cache[configPath] = configModule;

const {
  joinMatch,
  addBoard,
  leaveMatch
} = require("../src/services/playBingoService");

test.beforeEach(() => {
  currentMatch = null;
});

test("addBoard updates the same match atomically", async () => {
  const first = await joinMatch("player-1", "Player One", [1]);
  const updated = await addBoard("player-1", 101);

  assert.equal(updated.matchId, first.matchId);
  assert.deepEqual(updated.players["player-1"].boardNumbers, [1, 101]);
});

test("addBoard does not create or join a different match for a stale player", async () => {
  currentMatch = {
    matchId: "new-match",
    status: "waiting",
    players: {},
    calledNumbers: [],
    numberPool: []
  };

  await assert.rejects(
    addBoard("player-from-old-match", 101),
    /not in the current match/
  );
  assert.equal(currentMatch.matchId, "new-match");
  assert.deepEqual(currentMatch.players, {});
});

test("players cannot add boards after number calling begins", async () => {
  currentMatch = {
    matchId: "playing-match",
    status: "playing",
    players: {
      "player-1": {
        telegramId: "player-1",
        displayName: "Player One",
        boardNumbers: [1]
      }
    },
    calledNumbers: [4],
    numberPool: [5],
    nextCallAt: Date.now() + 4000
  };

  await assert.rejects(addBoard("player-1", 101), /Cartelas are locked/);
  await assert.rejects(
    joinMatch("player-1", "Player One", [101]),
    /Cartelas are locked/
  );
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [1]);
});

test("two players cannot reserve the same cartela", async () => {
  await joinMatch("player-1", "Player One", [25]);

  await assert.rejects(
    joinMatch("player-2", "Player Two", [25]),
    /already selected by another player/
  );
  assert.equal(currentMatch.players["player-2"], undefined);
});

test("leaving during countdown returns a one-player match to waiting", async () => {
  currentMatch = {
    matchId: "countdown-match",
    status: "countdown",
    countdownStartedAt: Date.now() - 1000,
    countdownEndsAt: Date.now() + 29000,
    players: {
      "player-1": { telegramId: "player-1", boardNumbers: [1] },
      "player-2": { telegramId: "player-2", boardNumbers: [2] }
    },
    calledNumbers: [],
    numberPool: []
  };

  const updated = await leaveMatch("player-2");
  assert.equal(updated.status, "waiting");
  assert.equal(updated.countdownEndsAt, null);
  assert.deepEqual(Object.keys(updated.players), ["player-1"]);
});

test("expired countdown locks board additions and leaving", async () => {
  currentMatch = {
    matchId: "expired-countdown",
    status: "countdown",
    countdownEndsAt: Date.now() - 1,
    players: {
      "player-1": { telegramId: "player-1", displayName: "Player One", boardNumbers: [1] },
      "player-2": { telegramId: "player-2", displayName: "Player Two", boardNumbers: [2] }
    },
    calledNumbers: [],
    numberPool: []
  };

  await assert.rejects(addBoard("player-1", 101), /countdown has ended/);
  await assert.rejects(leaveMatch("player-2"), /countdown has ended/);
  assert.equal(currentMatch.status, "countdown");
  assert.equal(currentMatch.players["player-2"] !== undefined, true);
});
