"use strict";

// Keeps a permanent, in-process Realtime Database listener on the hot Play
// Bingo paths. The Firebase Admin SDK serves once("value") reads and the first
// pass of transactions from the data a listener already holds, so every later
// read/transaction under these paths stops downloading from Firebase. Data is
// downloaded once when the listener attaches and afterwards only changes are
// pushed. No game logic changes: callers keep using db.ref(...) exactly as before.
//
// Covered paths:
//   playBingoEngine  -> currentMatch, houseLedger, settlements, playerResults
//   simulators       -> Sim wallets (read at every match start and every join)
//
// Switches (environment variables, all default to "on"):
//   PLAY_BINGO_CACHE_LISTENERS=false   disable every listener (old behaviour)
//   PLAY_BINGO_CACHE_SIMULATORS=false  disable only the simulators listener

const { db } = require("../config/firebase");

const ENGINE_PATH = "playBingoEngine";
const SIMULATORS_PATH = "simulators";

const attached = new Map();

function envFlag(value, defaultValue) {
  if (value === undefined || value === null || String(value).trim() === "") return defaultValue;
  return !["false", "0", "off", "no"].includes(String(value).trim().toLowerCase());
}

function getCachePaths(env = process.env) {
  if (!envFlag(env.PLAY_BINGO_CACHE_LISTENERS, true)) return [];
  const paths = [ENGINE_PATH];
  if (envFlag(env.PLAY_BINGO_CACHE_SIMULATORS, true)) paths.push(SIMULATORS_PATH);
  return paths;
}

function stopPlayBingoCache() {
  for (const { ref, onValue } of attached.values()) {
    try {
      ref.off("value", onValue);
    } catch (error) {
      console.warn("Play Bingo cache: could not detach listener:", error.message);
    }
  }
  attached.clear();
}

// Safe to call more than once (web server and controller both call it).
// Never throws: the cache is only an optimisation, so a failure to attach must
// not stop the game.
function startPlayBingoCache({ database = db, env = process.env, logger = console } = {}) {
  const paths = getCachePaths(env);
  if (!paths.length) {
    logger.log("Play Bingo cache listeners are disabled (PLAY_BINGO_CACHE_LISTENERS=false).");
    return stopPlayBingoCache;
  }
  for (const path of paths) {
    if (attached.has(path)) continue;
    try {
      const ref = database.ref(path);
      const onValue = () => {};
      const onError = error => {
        logger.error("Play Bingo cache listener cancelled for " + path + ":", error);
        attached.delete(path);
      };
      ref.on("value", onValue, onError);
      attached.set(path, { ref, onValue });
      logger.log("Play Bingo cache listener attached: " + path);
    } catch (error) {
      logger.error("Play Bingo cache listener could not attach for " + path + ":", error);
    }
  }
  return stopPlayBingoCache;
}

function getAttachedPaths() {
  return [...attached.keys()];
}

module.exports = {
  startPlayBingoCache,
  stopPlayBingoCache,
  getAttachedPaths,
  getCachePaths
};
