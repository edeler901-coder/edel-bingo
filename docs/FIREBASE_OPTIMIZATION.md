# Play Bingo – Firebase usage optimization (review package)

Status: **prepared for review only.** Nothing has been pushed, committed or deployed.
Scope: Play Bingo only. Tournament code and data are not touched.

## 1. Why usage was high (from the audit)

Two things drive the download volume:

1. Every joined player calls `/state` every 2 seconds, and each call re-downloaded
   the **whole** `players/{id}` record twice (auth + wallet). That record also holds
   every past `playBingoPayments` / `playBingoPayouts` entry (~213 bytes per match
   played, never deleted), so it only ever gets bigger.
2. The same pattern exists server-side: whole Sim wallets, the whole `simulators`
   node, the whole `houseLedger`, and the whole `settlements` node are downloaded
   again and again, and all of them grow forever.

## 2. What changed and why

| # | File | Change | Why |
|---|------|--------|-----|
| 1 | `src/services/playBingoPayments.js` | `getWallet` reads only `balance` + `bonusBalance` (or none, if the caller passes the account already loaded in the same request). `checkBalance` accepts the same optional account. | Stops downloading payment history on every poll / join. Same values, same messages. |
| 2 | `src/services/playBingoPayments.js` | **Bug fix:** `settleUnclaimedPrizePool` called `recordHouseReceipt` (does not exist). It now calls `recordHouseReceipts(matchId, [{ receiptKey: "unclaimed-prize-pool", amount: pool }])`. | The old call threw a `ReferenceError`, so a match that ended with no winner could not be settled. Receipts are de-duplicated by key, so a repeat call cannot double-count. |
| 3 | `src/auth/telegramAuth.js` | Reads the 7 fields the app uses (`phoneVerified`, `phoneNumber`, `displayName`, `firstName`, `username`, `balance`, `bonusBalance`) instead of the whole record. Same 403 / 503 behaviour. | The auth read ran on every API request. |
| 4 | `src/routes/playBingoRoutes.js` | Passes `req.playerAccount` to `getWallet` / `checkBalance`. | Removes the second per-request wallet read. Balance cannot change inside one request, so the value is identical. |
| 5 | `src/services/playBingoService.js` | `claimBingo` reads only `phoneNumber` (for the winner's last-4 digits) instead of the whole human or Sim account. The existing regex is left exactly as it was. | Was downloading a whole account (with history) just to get 4 digits. |
| 6 | `src/services/playBingoCache.js` **(new)** | Attaches permanent no-op listeners on `playBingoEngine` and `simulators`. Called from `server.js` and the controller (safe to call twice; never throws). | The SDK serves `once()` reads and transaction starts from a listener's cache, so repeated reads of the match, ledger, settlements and Sim wallets stop downloading. No call site changes. |
| 7 | `src/services/playBingoSettlementQueue.js` **(new)** + controller | The 30-second settlement scan loads only `status == "pending"` records. | Settled records were re-downloaded 120 times an hour. |
| 8 | `src/server.js`, `src/workers/playBingoController.js` | Start/stop the cache; use the settlement queue loader. | Wiring only. |
| 9 | `scripts/archivePlayBingoHistory.js` **(new)** | Moves old history into `playBingoArchive/` (see section 4). | Shrinks the nodes that are still read whole, so everything above works on small data. |
| 10 | `.env.example`, `package.json` | Three optional switches; `npm run archive:history`. | Rollback levers and convenience. |

Deliberately **not** changed (to keep behaviour identical): match flow, countdown, number
calling, Sim selection/AUTO, fee collection, payout math, winner handling,
`continueAfterWinner`, `joinMatch`, the availability stream, and all frontend files.

### Tests
`test/playBingoService.test.js` was modified: your existing mock database had no
`gameConfig/boardCatalog` and one test called the async `getBoard` synchronously, so
**3 of your 21 tests already failed before any change.** The mock was repaired (no
game code involved) so those tests run again, plus 2 new `claimBingo` tests.

## 3. Firebase rules and indexes

Add one index. Merge this into your existing rules; do not replace them:

```json
{
  "rules": {
    "playBingoEngine": {
      "settlements": {
        ".indexOn": ["status"]
      }
    }
  }
}
```

* Without it the code still works (same results); the SDK logs an "unspecified index"
  warning and filters on the client, so the settlement saving would be lost.
* The server uses the Admin SDK, which ignores rules, so no rule change is needed for
  the new `playBingoArchive/` node. Check that your rules do **not** grant a broad
  `.read` / `.write` at the database root, so the archive stays server-only.
* I could not see your current rules, so please compare before publishing.

## 4. The archive script

Dry run by default; nothing is written without `--apply`.

* Wallets: `playBingoPayments` / `playBingoPayouts` entries older than 24 h.
* Ledger: `houseLedger/matches/*` older than 3 h. `houseLedger/total` is never modified.
* Settlements: `settled` records older than 7 days. `pending` records never move.
* The current match and every match with a pending settlement are always protected.
* **Nothing is deleted.** Each record is written to `playBingoArchive/...` and removed
  from the hot node in the same atomic update, so it is always in exactly one place.
* Entries without a numeric `paidAt` are never moved.

Before `--apply`, check whether anything else (an admin page, report, wallet history
screen or other project) reads `players/*/playBingoPayments`, `.../playBingoPayouts`,
`houseLedger/matches` or `settlements`. If so, it must also read `playBingoArchive/`.

## 5. Recommended rollout

1. Export a JSON backup of the database (Console -> Realtime Database -> ⋮ -> Export JSON).
2. Publish the `.indexOn` rule.
3. `node scripts/archivePlayBingoHistory.js` (dry run). Read the counts.
4. `node scripts/archivePlayBingoHistory.js --apply`. Run a second dry run: it should report 0.
   **Do this before deploying the code**: the cache listener downloads `playBingoEngine`
   and `simulators` once per process start, so those nodes should be small first. The old
   code keeps working with archived data.
5. Deploy the code. Run the archive weekly or daily (cron / Render job) so history never
   accumulates again.
6. Watch Realtime Database -> Usage -> Downloads for 24 h.

## 6. Verification

Automated: `npm test` -> 53 tests, 0 failures. They cover wallet reads, auth, the
`recordHouseReceipts` fix (including no double-counting), fee collection, human and Sim
payouts (once only), `claimBingo`, the cache switches, the settlement queue, and the
archive script (dry run changes nothing, no data lost, ledger totals conserved, pending
and current matches protected, paired atomic moves, paging).

Measured with the in-memory test database (same data, original vs optimized source):

| Operation | Original | Optimized |
|-----------|----------|-----------|
| Auth + wallet for one `/state` poll (player with 200 past matches) | 74,688 bytes | 36 bytes |
| Settlement scan (500 settled + 1 pending) | 203,133 bytes | 133 bytes |

Not measurable offline: the cache-listener effect on real Firebase. Verify it in staging
or production by comparing the Usage -> Downloads graph before and after.

Manual checklist (staging database copy recommended):

1. Two humans join, countdown runs, entry fees are charged once (balances drop by 10 per cartela).
2. In the Sim window, Sims join during the 25 s selection, play, and a Sim win pays the Sim wallet once.
3. A human claims BINGO; winners, winner popup, last-4 phone digits and payout are correct.
4. Press Continue after a win; the next match opens and the winner result appears for
   players who were away.
5. Force an invalid claim by the last player (no-winner match): the pool is booked to the house
   ledger once, and the match resets. This is the path the bug fix repairs.
6. Wallet balances and `houseLedger/total` match before/after a full match, and a match run after
   the archive is applied behaves identically.

## 7. Rollback

* `PLAY_BINGO_CACHE_LISTENERS=false` turns off every listener (original read behaviour).
* `PLAY_BINGO_CACHE_SIMULATORS=false` turns off only the `simulators` listener.
* `PLAY_BINGO_FULL_SETTLEMENT_SCAN=true` restores the full settlement scan.
* Archived records stay intact under `playBingoArchive/` and can be copied back.

## 8. Known limits and follow-ups (not included, to avoid scope creep)

* If you run the controller as a **separate worker** as well as the web service, each process
  keeps its own cache and receives the other's writes; the `render.yaml` single-process setup
  is the intended case.
* Server-to-browser traffic is unchanged: `/state` is still about 15 KB per poll and the
  availability stream about 15 KB per change. That is egress, not Firebase billing. A lighter poll
  once joined would need a frontend change.
* `houseLedger` is still updated by a whole-node transaction. With the cache and the archive it no
  longer downloads, but a later change to per-match writes is possible.
* `claimBingo` still contains `/\\D/g` (a literal backslash-D match, not "non-digits"). It works for
  normal numbers, so it was left alone.
