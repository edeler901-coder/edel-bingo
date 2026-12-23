"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentMatch = null;

function clone(value) {
  return value == null ? value : structuredClone(value);
}

let boardCatalogStore = null;
const playerPhones = {};
const requestedPaths = [];

const db = {
  ref(path) {
    requestedPaths.push(path);
    if (path === "simulators") {
      return {
        async once() {
          return { val: () => ({}) };
        }
      };
    }
    // The permanent board catalog is loaded through this node. The original
    // mock did not provide it, so getBoard()/claimBingo() tests could not run.
    if (path === "gameConfig/boardCatalog") {
      return {
        async transaction(update) {
          const proposed = update(clone(boardCatalogStore));
          if (proposed === undefined) {
            return { committed: false, snapshot: { val: () => clone(boardCatalogStore) } };
          }
          boardCatalogStore = clone(proposed);
          return { committed: true, snapshot: { val: () => clone(boardCatalogStore) } };
        }
      };
    }
    if (path.startsWith("players/") || path.startsWith("simulators/")) {
      return {
        async once() {
          const phone = /^(?:players|simulators)\/([^/]+)\/phoneNumber$/.exec(path);
          return { val: () => (phone ? (playerPhones[phone[1]] ?? null) : null) };
        }
      };
    }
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
  addBoardsWithResult,
  removeBoard,
  leaveMatch,
  getBoard,
  hasWinningPattern,
  claimBingo
} = require("../src/services/playBingoService");

test.beforeEach(() => {
  currentMatch = null;
  requestedPaths.length = 0;
  for (const key of Object.keys(playerPhones)) delete playerPhones[key];
});

test("addBoard updates the same match atomically", async () => {
  const first = await joinMatch("player-1", "Player One", [1]);
  const updated = await addBoard("player-1", 151);

  assert.equal(updated.matchId, first.matchId);
  assert.deepEqual(updated.players["player-1"].boardNumbers, [1, 151]);
});

test("addBoardsWithResult adds available cartelas and skips ones reserved by another player", async () => {
  await joinMatch("player-1", "Player One", [1]);
  await joinMatch("player-2", "Player Two", [152]);

  const result = await addBoardsWithResult("player-1", [151, 152, 153, 154]);

  assert.deepEqual(result.addedBoards, [151, 153, 154]);
  assert.deepEqual(result.skippedBoards, [152]);
  assert.deepEqual(result.match.players["player-1"].boardNumbers, [1, 151, 153, 154]);
  assert.deepEqual(result.match.players["player-2"].boardNumbers, [152]);
});

test("addBoardsWithResult rejects a batch when no selected cartelas are available", async () => {
  await joinMatch("player-1", "Player One", [1]);
  await joinMatch("player-2", "Player Two", [152]);

  await assert.rejects(
    addBoardsWithResult("player-1", [152]),
    /None of the selected cartelas are available/
  );
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [1]);
});

test("addBoardsWithResult keeps the 10-cartela maximum", async () => {
  await joinMatch("player-1", "Player One", [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await assert.rejects(
    addBoardsWithResult("player-1", [151, 152]),
    /maximum of 10/
  );
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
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
    addBoard("player-from-old-match", 151),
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

  await assert.rejects(addBoard("player-1", 151), /Cartelas are locked/);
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

  await assert.rejects(addBoard("player-1", 151), /countdown has ended/);
  await assert.rejects(leaveMatch("player-2"), /countdown has ended/);
  assert.equal(currentMatch.status, "countdown");
  assert.equal(currentMatch.players["player-2"] !== undefined, true);
});

test("server recognizes horizontal, vertical, diagonal, and four-corner wins", async () => {
  const board = (await getBoard(1)).card;
  const letters = ["B", "I", "N", "G", "O"];
  const valuesFor = positions => positions
    .map(([row, column]) => board[letters[column]][row])
    .filter(value => Number(value) !== 0);

  const horizontal = valuesFor([[0,0],[0,1],[0,2],[0,3],[0,4]]);
  const vertical = valuesFor([[0,1],[1,1],[2,1],[3,1],[4,1]]);
  const diagonal = valuesFor([[0,0],[1,1],[2,2],[3,3],[4,4]]);
  const corners = valuesFor([[0,0],[0,4],[4,0],[4,4]]);

  assert.equal(hasWinningPattern(1, horizontal), true);
  assert.equal(hasWinningPattern(1, vertical), true);
  assert.equal(hasWinningPattern(1, diagonal), true);
  assert.equal(hasWinningPattern(1, corners), true);
  assert.equal(hasWinningPattern(1, [board.B[0], board.I[1]]), false);
});

test("one valid claim automatically includes every player who won on the same called number", async () => {
  const board = await getBoard(1);
  const letters = ["B", "I", "N", "G", "O"];
  const winningCalls = letters.map(letter => board.card[letter][2]).filter(value => Number(value) !== 0);
  currentMatch = {
    matchId: "shared-call-winners",
    status: "playing",
    players: {
      "player-1": { telegramId: "player-1", displayName: "Player One", boardNumbers: [1] },
      "player-2": { telegramId: "player-2", displayName: "Player Two", boardNumbers: [1] }
    },
    calledNumbers: winningCalls,
    winners: [],
    winner: null,
    resetAt: null,
    nextCallAt: Date.now() + 4000
  };

  const first = await claimBingo("player-1", 1);

  assert.equal(first.telegramId, "player-1");
  assert.deepEqual(currentMatch.winners.map(winner => winner.telegramId), ["player-1", "player-2"]);
  assert.equal(currentMatch.winners[1].autoIncluded, true);
  assert.equal(currentMatch.winners[0].winningCallNumber, winningCalls[winningCalls.length - 1]);
  assert.equal(currentMatch.winners[1].winningCallNumber, winningCalls[winningCalls.length - 1]);
  assert.equal(currentMatch.status, "claiming");
  await assert.rejects(claimBingo("player-2", 1), /already been recorded/);
});

test("the match completes immediately when the final player is eliminated by an invalid claim", async () => {
  await getBoard(1);
  currentMatch = {
    matchId: "all-eliminated",
    status: "playing",
    players: {
      "player-1": { telegramId: "player-1", displayName: "Player One", boardNumbers: [1] },
      "player-2": { telegramId: "player-2", displayName: "Player Two", boardNumbers: [2] }
    },
    calledNumbers: [],
    numberPool: [3, 4, 5],
    prizePool: 100,
    winners: [],
    nextCallAt: Date.now() + 4000
  };

  await assert.rejects(claimBingo("player-1", 1), /cartela has been forfeited/);
  assert.equal(currentMatch.status, "playing");
  assert.deepEqual(Object.keys(currentMatch.players), ["player-2"]);

  await assert.rejects(claimBingo("player-2", 2), /cartela has been forfeited/);
  assert.equal(currentMatch.status, "completed");
  assert.deepEqual(Object.keys(currentMatch.players), []);
  assert.equal(currentMatch.nextCallAt, null);
  assert.equal(currentMatch.resetAt <= Date.now(), true);
});

test("a disconnected player remains in an active match", async () => {
  currentMatch = {
    matchId: "disconnect-match",
    status: "playing",
    players: {
      "player-1": { telegramId: "player-1", displayName: "Player One", boardNumbers: [1] }
    },
    calledNumbers: [1],
    numberPool: [2]
  };

  await assert.rejects(leaveMatch("player-1"), /stays in the active match/);
  assert.ok(currentMatch.players["player-1"]);
});


test("removeBoard releases only the selected additional cartela before the game starts", async () => {
  await joinMatch("player-1", "Player One", [1]);
  await addBoard("player-1", 151);
  await addBoard("player-1", 152);

  const updated = await removeBoard("player-1", 151);

  assert.deepEqual(updated.players["player-1"].boardNumbers, [1, 152]);
  assert.equal(updated.status, "waiting");
});

test("removeBoard cannot remove the player's final cartela", async () => {
  await joinMatch("player-1", "Player One", [151]);

  await assert.rejects(
    removeBoard("player-1", 151),
    /Keep at least one cartela/
  );
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [151]);
});

test("removeBoard only accepts owned additional cartelas 151–300", async () => {
  await joinMatch("player-1", "Player One", [1]);
  await addBoard("player-1", 151);

  await assert.rejects(removeBoard("player-1", 1), /151–300/);
  await assert.rejects(removeBoard("player-1", 152), /not currently held/);
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [1, 151]);
});

test("removeBoard is locked after the countdown ends or play starts", async () => {
  await joinMatch("player-1", "Player One", [1]);
  await addBoard("player-1", 151);
  currentMatch.status = "playing";

  await assert.rejects(removeBoard("player-1", 151), /game has started/);
  assert.deepEqual(currentMatch.players["player-1"].boardNumbers, [1, 151]);
});

test("claimBingo reads only the claimant's phone number field, never the whole account", async () => {
  const board = await getBoard(1);
  const letters = ["B", "I", "N", "G", "O"];
  const winningCalls = letters.map(letter => board.card[letter][2]).filter(value => Number(value) !== 0);
  playerPhones["player-1"] = "+251911234567";
  currentMatch = {
    matchId: "phone-read",
    status: "playing",
    players: { "player-1": { telegramId: "player-1", displayName: "Player One", boardNumbers: [1] } },
    calledNumbers: winningCalls,
    winners: [],
    winner: null,
    resetAt: null,
    nextCallAt: Date.now() + 4000
  };
  requestedPaths.length = 0;

  const winner = await claimBingo("player-1", 1);

  assert.equal(winner.phoneLast4, "4567");
  assert.ok(requestedPaths.includes("players/player-1/phoneNumber"));
  assert.equal(requestedPaths.includes("players/player-1"), false);
});

test("a Sim claim reads the phone field from the simulators node", async () => {
  const board = await getBoard(1);
  const letters = ["B", "I", "N", "G", "O"];
  const winningCalls = letters.map(letter => board.card[letter][2]).filter(value => Number(value) !== 0);
  currentMatch = {
    matchId: "sim-claim",
    status: "playing",
    players: {
      SIM001: { telegramId: "SIM001", displayName: "Sim One", username: "sim_one", isSimulator: true, boardNumbers: [1] },
      "player-2": { telegramId: "player-2", displayName: "Player Two", boardNumbers: [2] }
    },
    calledNumbers: winningCalls,
    winners: [],
    winner: null,
    resetAt: null,
    nextCallAt: Date.now() + 4000
  };
  requestedPaths.length = 0;

  const winner = await claimBingo("SIM001", 1);

  assert.equal(winner.isSimulator, true);
  assert.ok(requestedPaths.includes("simulators/SIM001/phoneNumber"));
  assert.equal(requestedPaths.includes("simulators/SIM001"), false);
});
