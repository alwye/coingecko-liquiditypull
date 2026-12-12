# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:6cd5cc61 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


## Build & Test

```bash
npm test                         # node:test, no dependencies to install
ENV_FILE=../../.env npm start    # the key lives in the monorepo root .env
```

## Architecture Overview

Node 22 server, no dependencies, no build step. It finds busy new PumpSwap pools whose volume comes from bots while the wallet that made the pool holds the liquidity, flags them, follows each one on Solana until the liquidity leaves, and publishes how every flag ended.

- `src/server.js` boots: live (`npm start`) through `src/app.js` createApp, or replay (`npm run replay`, `node src/server.js --replay [file]`), which calls `src/offline.js` blockNetwork() before any other module loads. `src/routes.js` has every route.
- The tracker (`src/tracker.js`): scan every 10 min (megafilter), track every 5 min (pools/multi with composition), watch every 10 s (one getMultipleAccounts per 50 pools: LP mint and SOL vault), new pools every 5 min (`src/newpools.js`), creator history (`src/creators.js`: getProgramAccounts, the LP mints of pools above 100 units, and on bg the LP history of up to 3 pools with no LP left; creators.json keeps the record's creators, wallets read only for checks stay in memory), and on start a backfill of LP-mint histories (`src/backfill.js`), read again up to 3 times 15 min apart while reads fail. One JSON file per flagged pool in `DATA_DIR/pools/`, plus creators.json, events.jsonl, state.json, usage.json and newpools/.
- The LP rule (`src/lpstate.js` lpState, shared by the tracker, creators, check and migrations): lp_supply - 100 = LP mint supply + LP burnt, so lp_supply at 100 is withdrawn, LP in supply is open (unless the creator's withdraws read took 95% of the LP), and no LP in supply with lp_supply above 100 needs the LP history (withdrawn at 95% of the LP withdrawn, burned when a history from creation shows less, else unclear). Each side's withdraws count less what it deposited after the creation. Withdraw vs burn is the PumpSwap withdraw instruction (its lp_token_amount_in; a burn in the same transaction is `lpBurnt` on the entry, as is a burn in the create_pool transaction), the SOL vault as fallback. Never withdrawn or burned without a read that shows it. A wallet pool with no LP in supply at its flag and lp_supply above 100 gets `chain.lpUnsettled` until `Tracker.settleBurnt` reads a history from creation that matches the flag's reads (no LP in supply, same lp_supply): every track run 12 times, then after 1 h, 6 h and a day, then daily. It gives up (`lpUnsettled.gaveUpAt`, one log line, still out of the counts as lpUnread) after two reads in a row with no history from the creation a day or more after the pool was made, or once the pool is not followed for 3 days after those waits (`settleGiveUp`). Creator entries name up to 20 withdrawn and 20 burned pools (`withdrawnPools`, so `/api/flags` never gives `creator_withdrew_before` for the pool itself, and `burnedPools`) and carry `settleFailed` when an LP history read failed (read again 30 min later and on start). An entry read by an older rule (lpRule not 3, `oldRule`) is never fresh, is read on start, and the creator sweep reads it again 30 min after its read while that fails (`readAgain`). A check-lane read keeps the pools a history read named and keeps `settleFailed` while it leaves a pool unclear.
- The record (`src/record.js`): one counting rule, `counted(p) = walletMade !== false && !lpBurned && !chain.lpUnsettled && !coldStart && !seenEmpty` (not-counted reasons: seenEmpty, lpUnread, lpBurned, coldStart). Kaplan-Meier runs from the flag in minutes; pools still followed count as not yet pulled. The next-30 rate is blank (null) under 10 pools at risk. Pulls and their signers come from Solana transactions (`src/chain.js`).
- The check (`src/check.js`, `/api/check`): one Checker per server. It reads a pasted token, pool or wallet on Solana (check lane, 1 retry) and on the Coingecko API (no retries, a daily credit cap kept in usage.json), with a 60 s cache, 20 checks per IP (per IPv6 /64) per 10 min, at most 4 running and 16 waiting. A pulled pool the record has no transaction or signer for gets a pull read (LP-mint signatures and up to 3 transactions, all read, under the record's pull rule). A wallet pool with no LP tokens in supply gets the same read to tell a withdraw from a burn (status `no_lp` when it cannot); the check lane reads no creator LP histories.
- The skip list (`src/flags.js`): `/api/flags` and `/api/flags.txt` for bots, with `?since=` (inclusive, on each flag's changedAt) and `?status=all`.
- Replay: `scripts/snapshot.mjs <dataDir>` writes `replay/record-<day>.json.gz` (under 5 MB); `src/replay.js` ReplayStore migrates records like Store (`src/migrate.js`: migrateV1, migrateV2 re-picks a stored pull before the flag, migrateLpBurned sends wallet records the old rule marked LP burned back to unsettled). The clock stops at the end of the recording and nothing leaves the process.
- `/healthz`: Coingecko calls per endpoint, check credits, RPC calls and 429s per lane and method, last watch and scan, backfill, signer coverage and gaps. 200 when the watch ran in the last 2 min (always in replay), else 503: for monitoring. `/livez` answers 200 while the process serves; Fly's check uses it.

## Conventions & Patterns

- Never print, log or copy the Coingecko API key. It goes only in the `x-cg-pro-api-key` header. `src/log.js` redacts it.
- Show "Data by Coingecko API" (lower-case g, linked to https://www.coingecko.com/en/api) wherever API data appears. Every JSON body starts with `attribution` and `mode` ('live' or 'replay'), plus `replay: {from, to}` in replay.
- Every Coingecko HTTP attempt is a credit, retries and errors included; usage.json counts them per endpoint.
- Never base a signer, SOL or pulled claim on Coingecko liquidity events, volume_in_usd or reserve_in_usd: read them on Solana.
- Every getTransaction uses maxSupportedTransactionVersion 1. getTokenLargestAccounts always answers 429 on the public RPC: do not use it.
- UI and docs copy: short, plain sentences that say what the chain shows. No advice or verdict words (safe, buy, sell, avoid, scam, rug, profit). There is no paper position in v2.
- Pure logic (signals, record, chain decoding, flags, check wording) stays in functions with tests in `test/`. Tests use node:test, no network, and small real fixtures with a `_source` field.
