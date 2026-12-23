"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { createFakeDb } = require("../test-support/fakeDb");

const configPath = require.resolve("../src/config/firebase");
const configModule = new Module(configPath);
configModule.filename = configPath;
configModule.loaded = true;
configModule.exports = { db: { ref() { throw new Error("not used"); } } };
require.cache[configPath] = configModule;

const { startPlayBingoCache, stopPlayBingoCache, getAttachedPaths, getCachePaths } = require("../src/services/playBingoCache");
const quiet = { log() {}, error() {} };

test.afterEach(() => stopPlayBingoCache());

test("attaches one permanent listener on the engine and on simulators", () => {
  const fake = createFakeDb();
  startPlayBingoCache({ database: fake.db, env: {}, logger: quiet });
  assert.deepEqual(getAttachedPaths().sort(), ["playBingoEngine", "simulators"]);
  assert.deepEqual(fake.listeners.map(l => l.path).sort(), ["playBingoEngine", "simulators"]);
});

test("calling start twice does not attach duplicate listeners", () => {
  const fake = createFakeDb();
  startPlayBingoCache({ database: fake.db, env: {}, logger: quiet });
  startPlayBingoCache({ database: fake.db, env: {}, logger: quiet });
  assert.equal(fake.listeners.length, 2);
});

test("PLAY_BINGO_CACHE_LISTENERS=false turns everything off", () => {
  const fake = createFakeDb();
  startPlayBingoCache({ database: fake.db, env: { PLAY_BINGO_CACHE_LISTENERS: "false" }, logger: quiet });
  assert.equal(fake.listeners.length, 0);
  assert.deepEqual(getCachePaths({ PLAY_BINGO_CACHE_LISTENERS: "false" }), []);
});

test("PLAY_BINGO_CACHE_SIMULATORS=false keeps only the engine listener", () => {
  const fake = createFakeDb();
  startPlayBingoCache({ database: fake.db, env: { PLAY_BINGO_CACHE_SIMULATORS: "false" }, logger: quiet });
  assert.deepEqual(fake.listeners.map(l => l.path), ["playBingoEngine"]);
});

test("stop detaches every listener", () => {
  const fake = createFakeDb();
  startPlayBingoCache({ database: fake.db, env: {}, logger: quiet });
  stopPlayBingoCache();
  assert.equal(fake.listeners.length, 0);
  assert.deepEqual(getAttachedPaths(), []);
});

test("a failure to attach never throws (the cache is only an optimisation)", () => {
  const broken = { ref() { throw new Error("firebase not configured"); } };
  assert.doesNotThrow(() => startPlayBingoCache({ database: broken, env: {}, logger: quiet }));
  assert.deepEqual(getAttachedPaths(), []);
});
