"use strict";

// Small in-memory stand-in for the Realtime Database used only by tests.
// It records every call (calls[]) so tests can assert exactly which paths a
// function reads, and supports once / transaction / update / set / remove /
// on / off plus orderByChild().equalTo() and orderByKey().startAt().limitToFirst().

const clone = value => (value === undefined || value === null ? null : structuredClone(value));
const split = path => String(path || "").split("/").filter(Boolean);

function createFakeDb(initial = {}) {
  let root = clone(initial) || {};
  const calls = [];
  const listeners = [];

  function getAt(path) {
    let node = root;
    for (const key of split(path)) {
      if (node === null || typeof node !== "object" || node[key] === undefined) return null;
      node = node[key];
    }
    return node === undefined ? null : node;
  }

  function setAt(path, value) {
    const keys = split(path);
    if (!keys.length) { root = clone(value) || {}; return; }
    const trail = [];
    let node = root;
    for (let i = 0; i < keys.length - 1; i++) {
      if (node[keys[i]] === null || typeof node[keys[i]] !== "object") {
        if (value === null) return;
        node[keys[i]] = {};
      }
      trail.push([node, keys[i]]);
      node = node[keys[i]];
    }
    const last = keys[keys.length - 1];
    if (value === null || value === undefined) delete node[last];
    else node[last] = clone(value);
    for (let i = trail.length - 1; i >= 0; i--) {
      const [parent, key] = trail[i];
      if (parent[key] && typeof parent[key] === "object" && !Object.keys(parent[key]).length) delete parent[key];
    }
  }

  function snapshotOf(value, key = null) {
    return {
      key,
      val: () => clone(value),
      exists: () => value !== null && value !== undefined,
      forEach(callback) {
        if (!value || typeof value !== "object") return false;
        for (const [childKey, childValue] of Object.entries(value)) {
          if (callback(snapshotOf(childValue, childKey)) === true) return true;
        }
        return false;
      }
    };
  }

  function makeQuery(path, state = {}) {
    const next = patch => makeQuery(path, { ...state, ...patch });
    return {
      orderByChild: child => next({ orderChild: child }),
      orderByKey: () => next({ orderKey: true }),
      equalTo: value => next({ equal: value }),
      startAt: value => next({ start: value }),
      limitToFirst: count => next({ limit: count }),
      async once() {
        calls.push({ op: "query", path, state });
        const children = getAt(path);
        let entries = children && typeof children === "object" ? Object.entries(children) : [];
        if (state.orderKey) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        if (state.orderChild !== undefined && state.equal !== undefined) {
          entries = entries.filter(([, value]) => value && value[state.orderChild] === state.equal);
        }
        if (state.start !== undefined) entries = entries.filter(([key]) => key >= state.start);
        if (state.limit !== undefined) entries = entries.slice(0, state.limit);
        const result = Object.fromEntries(entries);
        const snapshot = snapshotOf(entries.length ? result : null, split(path).pop() || null);
        snapshot.forEach = callback => {
          for (const [key, value] of entries) {
            if (callback(snapshotOf(value, key)) === true) return true;
          }
          return false;
        };
        return snapshot;
      }
    };
  }

  function ref(path = "") {
    const query = makeQuery(path);
    return {
      path,
      ...query,
      child: key => ref(path ? path + "/" + key : key),
      async once() {
        calls.push({ op: "once", path });
        return snapshotOf(getAt(path), split(path).pop() || null);
      },
      async transaction(update) {
        calls.push({ op: "transaction", path });
        const proposed = update(clone(getAt(path)));
        if (proposed === undefined) {
          return { committed: false, snapshot: snapshotOf(getAt(path)) };
        }
        setAt(path, proposed);
        return { committed: true, snapshot: snapshotOf(getAt(path)) };
      },
      async update(updates) {
        calls.push({ op: "update", path, updates: Object.keys(updates) });
        for (const [key, value] of Object.entries(updates)) {
          setAt(path ? path + "/" + key : key, value);
        }
      },
      async set(value) { calls.push({ op: "set", path }); setAt(path, value); },
      async remove() { calls.push({ op: "remove", path }); setAt(path, null); },
      on(event, callback, onError) {
        calls.push({ op: "on", path });
        listeners.push({ path, callback, onError });
      },
      off(event, callback) {
        calls.push({ op: "off", path });
        const index = listeners.findIndex(item => item.path === path && item.callback === callback);
        if (index >= 0) listeners.splice(index, 1);
      }
    };
  }

  return {
    db: { ref },
    calls,
    listeners,
    get: path => clone(getAt(path)),
    set: (path, value) => setAt(path, value),
    paths: op => calls.filter(call => !op || call.op === op).map(call => call.path),
    reset: () => { calls.length = 0; }
  };
}

module.exports = { createFakeDb };
