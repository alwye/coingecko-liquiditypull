# Liquidity Pull: method and reference

The detail behind the [README](../README.md): how the record is counted, the record's figures, every Solana read, the JSON API, what we learned about the data, settings, deploy and the code.

A word used below: a pool is **flagged** when a scan picks it. The site says *spotted*; the code, the API and this page say flag (`/api/flags`, `flaggedAt`).

- [How it works](#how-it-works)
- [The pages and the replay](#the-pages-and-the-replay)
- [The record in figures](#the-record-in-figures)
- [The night of new pools](#the-night-of-new-pools)
- [The LP fee study](#the-lp-fee-study)
- [Coingecko API calls in full](#coingecko-api-calls-in-full)
- [Solana reads in full](#solana-reads-in-full)
- [For bots](#for-bots)
- [What we learned about the data](#what-we-learned-about-the-data)
- [More limits](#more-limits)
- [Settings](#settings)
- [Deploy](#deploy)
- [Code](#code)

## How it works

1. **Scan**, every 10 min, on the Coingecko API. megafilter lists busy PumpSwap pools; up to 25 new ones a scan are flagged when they meet the flag rule.
2. **Read at the flag**, on Solana. The pool account names the wallet that made the pool, its LP mint and its SOL vault; the LP supply and SOL at the flag are read. A pool that pump.fun's migration made has burned LP: it is listed, not counted. A wallet pool with no LP tokens in supply at the flag and `lp_supply` back at the 100 units locked at creation was withdrawn before the flag. With `lp_supply` above 100, some LP was burnt: its LP history from creation tells a withdraw after a small burn from a lock, and until it is read the pool is listed, not counted. One `getProgramAccounts` call lists every PumpSwap pool the maker made; their LP mints, and the LP history of up to 3 pools with no LP left, say how many it withdrew, how many have burned LP and how many are not known yet.
3. **Watch**, every 10 s, on Solana. One `getMultipleAccounts` call per 50 pools reads each pool's LP supply and SOL. When the LP supply moves 1% or more, or the SOL falls under 5% of its peak, the LP mint's new transactions are read: adds, removes, signers and SOL out. Every 5 min the API is read again for volume, trades and price. A pool is followed for 48 h after its flag.
4. **Pull**. The withdraw that empties the pool is the pull, timed at its block, with its signers and SOL out. The record keeps when the server saw it, so the pages show how many seconds after the block that was.
5. **Record**. `/record`, `/api/record` and `/api/record.csv` hold every flag and how it ended, with the counting rules below.

The flag rule, as `/api/flags` and `/record` state it: a PumpSwap SOL pool up to 72 h old is spotted when it holds at least $20k, has at least $150k of trades in 24 h ($30k if under 2 h old), trades at least 20 times the money in it a day (a pool under 1 h old counts as 1 h old for this rate), and in 24 h either at least 200 wallets bought with 20 or more for each wallet that sold, or it had at least 1,000 trades at 25 or more per wallet. What it holds is the API's `reserve_in_usd`, and the rate a day is 24 h volume over that reserve.

- Counted (`counted` in `src/record.js`): pools made by a wallet, flagged in an on-time scan, and holding SOL when first seen. Listed, not counted: pools with burned LP (pump.fun pools, and wallet pools whose LP history shows the LP burned by the flag), wallet pools with no LP tokens in supply at the flag and some LP burned whose LP history is not read yet, flags from a scan more than 15 min after the previous one (late: the first scan of a new data folder, or after a stop of more than 15 min), and pools already empty on Solana when first seen. A pool whose maker is not read yet counts until it is.
- Pulled: a withdraw of LP after the flag that leaves the SOL vault under 5% of its reference (the larger of its peak since the flag and the SOL before the first withdraw after the flag), or withdraws all the LP left and takes SOL, when it took 95% or more of the LP it and earlier burns held. A withdraw from a vault already under 5% is not a pull. An SPL burn of LP tokens is never a pull: it takes no SOL, which stays in the pool. When a burn and a withdraw share a transaction, only the LP the withdraw instruction names counts as withdrawn. The pull is timed at that transaction's block. A pull found by the vault read that stands in while the watch fails is timed when it was seen, until its transaction is read. Removes in the next 10 min are follow-ups.
- Emptied: the vault under 5% of its peak on two reads in a row with no LP change. It is not a pull.
- Signers come from the pull transaction on Solana. Signed by the creator means the wallet that made the pool is among its signers.
- Timing is Kaplan-Meier from the flag, in minutes. Pools still followed count as not yet pulled, and pools emptied or no longer followed (48 h after the flag) count up to then. The half-pulled time is the first time the curve reaches 50%. The next-30 rate (of pools still at risk t minutes after the flag, the share pulled in the next 30 min) stays blank under 10 pools at risk.
- Gaps in watching (no completed read on Solana for more than 60 s, restarts included) are listed on `/record` with their times, from 6 Dec 2026 23:35 UTC, when the v2 watch started.

## The pages and the replay

- **Board** (`/`): a story you scroll. Every counted pool as a dot that turns red when its creator takes the SOL out; how a pull works, with how many pulls the pool's creator signed; the pools at the flag, each figure the one half of them were above and half below (wallets that bought and sold, the money in the pool and how much of it was SOL, the money traded so far over the money in the pool, age); the Kaplan-Meier curve; the wallets that made more than one pool; the trading test ("Can a fast trader beat the pull?": the first 128 paper trades +3.2% a trade, the next 64 −9.4%, all 192 −1.0%). Then the check box, the flagged pools still trading with the SOL in each read on Solana every 10 s, the latest pulls with their signer, time and minutes from the flag, and for bots the "Token list" (`/api/flags.txt`) and its JSON (`/api/flags`). A symbol that two pools on the board share is followed by the first 4 characters of each pool's address; `/record` does the same for a symbol any two spotted pools share.
- **Check** (the box on every page, or `/check/<address>`): a token, pool or wallet, read now. Who made the pool, how much of its LP tokens that wallet holds, the SOL in the pool, its creator's other PumpSwap pools and how many it withdrew (and how many have burned LP or are not known yet), the API's volume and buyer counts, whether the pool meets the flag rule now, and for a pulled pool the pull transaction and its signers. Each fact names its source (Solana, Coingecko API or Record) and when it was read. For a record pool it also shows the SOL line and the pool's timeline.

In replay, click any row to open its check. Checks answer only for the pools, tokens and pool creators in the recording, with no per-IP limit; the line under the check box says so, and any other address gets a line with a pulled pool to try. Checks of pulled pools show the pull, with its signers where the record read them on Solana. A pool still trading when the recording ends shows "Trading when the recording ended" and the end time. Nothing leaves the process: fetch, sockets, DNS, child processes and workers are blocked, and `/healthz` counts any attempt under `blocked`.

## The record in figures

As read on 12 Dec 2026 at 14:36 UTC, from a copy of the live record taken at 14:37 UTC. `replay/record-2026-12-12.json.gz` was made from that copy (`npm run snapshot`), so `npm run replay` and the hosted replay (https://liquiditypull.darkarbs.com) show the same figures. A live server shows the current ones.

- 1,905 counted pools flagged while trading since 6 Dec 2026 04:52 UTC: 1,897 pulled, 8 still trading. Pulled by 30 min after the flag: 40%; by 60 min: 71%; by 2 h: 90%; half by 40 min (Kaplan-Meier, n=1,905).
- 1,897 of 1,897 pull transactions were signed by the wallet that made the pool. 1,672 were one withdraw, 108 a withdraw and a swap in the same transaction, and 117 came in steps. Counted pools are not picked by who holds their LP tokens, so a pull by a wallet they were moved to would count as another wallet, and the signers come from the transaction, not from the API's `tx_from_address`, which can be a separate fee payer.
- Liquidity added by other wallets: 0, in the 201 counted pools whose LP-mint history was read from their creation: the 195 flagged before the 10 s watch started, and 6 later ones. At each flag the watch notes the pool's newest LP-mint transaction and reads on from it; it reads from creation only when it has no such note, as for the pools flagged before it started. So the others were read from their flag on, and adds before the flag are not seen.
- Since the 10 s watch started (6 Dec 2026 23:35 UTC) it saw 1,715 counted pulls, 1,711 of them within 15 s of their block (median 6.1 s). The other 4 had their blocks in the watch's first 3 minutes.
- 87 more pools were already empty on Solana when first seen, while the API still showed $5.55M of reserve for them (86 of 87 vaults read). They are listed, not counted.
- Also listed, not counted: 22 pools with burned LP, and 20 flags from late scans (more than 15 min after the previous scan). With them, 1,947 pools were flagged while trading, and the record holds 2,034 (one row each in `/api/record.csv`).
- Gaps in watching since 6 Dec 2026 23:35 UTC: one, from 10 Dec 2026 12:34 to 12:38 UTC (a server restart). One counted pull had its block in it (12:34:38 UTC) and was read on Solana after the restart.
- 130 wallets made two or more counted pools each, 793 of the 1,905 in all; one made 31.

Powered by [Coingecko API](https://www.coingecko.com/en/api/) · pulls, signers and vaults read on Solana.

## The night of new pools

More of the facts behind the README's "Why Liquidity Pull exists", from the same 984 pools (pools born 7 Dec 2026 21:00 to 8 Dec 2026 06:00 UTC; [studies/newpools-2026-12-08.json](../studies/newpools-2026-12-08.json), each fact recomputed in `test/newpools-study.test.js`):

- Listed liquidity is not the creator's stake. 102 pools listed at $20k or more were seeded with exactly 1 SOL, by 7 wallets. All 102 were pulled within an hour.
- A 20 s research poll of the Coingecko API (not part of Liquidity Pull) saw new pools a median 48 s after launch. By then 12.6% were already empty (96 of the 759 pools born after the poll started).
- Token checks do not warn. 983 of 984 mints had no mint or freeze authority, fee or hook (read after the pulls).
- A tiny LP burn is not a lock. 60 pools burnt a sliver of LP 11-29 s after launch, and all 60 were pulled within 8 minutes. Liquidity Pull counts such a pool as withdrawn once its LP history shows the withdraw. Until then it counts it as neither open nor withdrawn.

Powered by [Coingecko API](https://www.coingecko.com/en/api/) · checked on Solana.

## The LP fee study

Paper test on recorded data. 58 pools flagged on 6 Dec 2026, 04:52 to 09:17 UTC. $50 per pool, joined at the flag. A pull counts as a total loss (an assumption; at half that loss every realistic rule still lost). No real money.

In pools made by a wallet, every trade pays 0.25% to the pool's liquidity, and that wallet holds all of it. On recorded data, another wallet that added liquidity would have lost money under all 22 exit rules tested that do not know when the pull comes. The least bad, Hold 5 min, came to −$477.26 over 58 positions; Hold 60 min to −$1,232.97. Only perfect foresight, out the minute before the pull, came out ahead (+$817.56), and it is not a rule anyone can follow.

Pulls come with little warning: trading went on until a median 1.5 s before each pull (48 pulls), and the price in SOL rose a median 6.4% in the 15 minutes before it (46 pools). The table and method are on `/record`, and a source for each figure is in `studies/toll-2026-12-06.json` (also in `/api/record`). The sources are files from the 6 Dec research run, not in this repo; a second run with its own code checked each report on the same data. The study covers one morning: 4 creators made 15 of its 48 pulls.

Powered by [Coingecko API](https://www.coingecko.com/en/api/).

## Coingecko API calls in full

| Endpoint | Used for | Calls |
| --- | --- | --- |
| `GET /onchain/pools/megafilter` | The scan: PumpSwap pools up to 72 h old by 24 h volume (reserve from $20k, volume from $150k, up to 3 pages), plus one page of pools under 2 h old (volume from $30k), newest first. It reads reserve, volume, trade and wallet counts, creation time and the token. The new-pool log: the newest PumpSwap pools. | Up to 4 a scan, every 10 min. 1 every 5 min for the new-pool log, 2 when page 1 does not reach back to the last read. |
| `GET /onchain/networks/solana/pools/multi/{addresses}` with `include_composition` | Volume, trade and wallet counts, price and reserve of followed pools; liquidity per side of new flags; a checked pool the record does not have. | 1 per 50 trading or quiet pools every 5 min; 1 per scan with new flags; 1 per such check. |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Kept in each new flag's file. Used only when Solana could not be read at the flag, to tell a pool already drained. | 1 per new flag. |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | A checked token the record does not have: its SOL-paired PumpSwap pool with the most 24 h volume. | 1 per such check. |

Credit budget: 1 call is 1 credit, and the Analyst plan has 500,000 credits a month (Coingecko's pricing page, 7 Dec 2026). `MAX_CALLS_PER_DAY` (4,000) stops API calls for the rest of the UTC day while the watch on Solana goes on, so the server spends at most 124,000 credits in a 31-day month.

Calls run 3 at a time at most, 250 ms apart, and are retried twice after HTTP 429, 5xx or a network error (checks never retry). Every HTTP attempt, retries and errors included, is counted per endpoint in `usage.json`. Checks have their own `CHECK_CALLS_PER_DAY` (500) inside the daily cap. Both counts survive a restart.

## Solana reads in full

Every `getTransaction` asks for `maxSupportedTransactionVersion` 1, because pump.fun's migrations are version-1 transactions. `src/solana.js` has base58, program-derived addresses and the account decoders.

| When | Methods | What it reads | Lane |
| --- | --- | --- | --- |
| Every 10 s | `getMultipleAccounts` | LP mint supply and SOL vault balance of each followed pool, 50 pools a call | watch |
| The LP supply moved 1% or more, or the vault fell under 5% of its peak | `getSignaturesForAddress`, `getTransaction` | The LP mint's new transactions, up to 100 a read: adds, removes, the pull, its signers and SOL out | watch (bg for a history from the pool's creation) |
| Each new flag | `getAccountInfo`, `getMultipleAccounts`, `getSignaturesForAddress`, `getTransaction` | The pool account, its LP supply and SOL at the flag, the newest LP-mint signature, and for a wallet pool with no LP tokens in supply its LP history from creation (withdrawn before the flag, or LP burned) | bg |
| Each new flag's creator, 10 min after each pull, after a check that leaves pools not known yet, on start for creators read under the rule before `src/lpstate.js` (at any age), and again after a lookup whose LP history read failed or a failed start-up lookup: the sweep asks once the saved read is 30 min old, at most every 10 min, and again on the next start | `getProgramAccounts`, `getMultipleAccounts`, `getSignaturesForAddress`, `getTransaction` | See [the creator lookup](#the-creator-lookup) below | bg |
| Every 5 min | `getMultipleAccounts` with dataSlice | New PumpSwap pools (creator, mints, `lp_supply`), and `lp_supply` again at 15 min, 1 h and 6 h of age, 100 pools a call | bg |
| Every 6 h | `getAccountInfo` | PumpSwap's fee config, for fee rates | bg |
| Every 5 min, for pools the watch failed to read 3 times in a row | `getMultipleAccounts` | SOL vault balances, the vault read that stands in for the watch | bg |
| Every 5 min, for wallet pools with no LP tokens in supply at the flag whose LP history is not read yet: 12 times, then after 1 h, 6 h and a day, then once a day, until it gives up | `getSignaturesForAddress`, `getTransaction` | The LP history from creation, which says whether the pool was withdrawn before the flag or its LP burned | bg |
| On start | `getSignaturesForAddress`, `getTransaction` | Whole LP-mint histories of pulls taken from v1 and of wallet-made pools never read, again up to 3 times 15 min apart while reads fail | bg |
| Each check | `getAccountInfo`, `getMultipleAccounts`, `getTokenAccountsByOwner`, `getProgramAccounts`, `getSignaturesForAddress`, `getTransaction` | What the address is, the pool, the creator's LP tokens and pools (no LP histories), and for a wallet pool with no LP tokens left or a pull the record does not have, the LP mint's 20 newest signatures and up to 3 of their transactions | check |

### The creator lookup

Every PumpSwap pool the wallet made: memcmp on the pool discriminator (offset 0) and the creator (offset 11), dataSlice offset 43, 168 bytes (mints, vaults and `lp_supply`). `lp_supply` of 100 or less is withdrawn. Above that, one `getMultipleAccounts` per 100 LP mints reads their supply: LP in supply is open. No LP in supply means some LP was burnt: for up to 3 such pools a lookup reads the LP mint's 20 newest signatures and up to 6 of their transactions, pools whose read failed last after the others. 95% or more of the LP withdrawn is withdrawn (the creator's withdraws less what it deposited after the creation); a history from creation that shows less is LP burned; else the pool is not known yet (`src/lpstate.js`). A pool with no signatures on the RPC, or still not known after its transactions were read, is not asked again for 6 h under the same `lp_supply`. One at a time, 3 s apart, cached 10 min.

### The pool account and the lanes

The PumpSwap pool account (program `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`): creator at byte 11, base mint 43, quote mint 75, LP mint 107, base vault 139, quote vault 171, `lp_supply` (u64) 203, coin creator 211. The SOL vault is the vault of the wrapped-SOL side. A pool whose creator is pump.fun's pool-authority address for its mint (seeds `pool-authority` and the mint, under the pump.fun program) came from pump.fun's migration and has burned LP; any other creator is the wallet that made the pool.

Three lanes, each with its own queue, so a slow history read never holds up the 10 s watch: watch (1 call at a time, 100 ms apart), bg (1 at a time, 250 ms apart) and check (3 at a time, 100 ms apart). Most calls retry HTTP 429, 5xx and network errors after 1, 2 and 4 s plus jitter (once on the check lane).

Measured on the live server (`/healthz`, `rpc`), which reads the public RPC, from its last start at 03:10 UTC to 04:29 UTC on 7 Dec 2026: 683 calls (`getMultipleAccounts` 525, `getSignaturesForAddress` 65, `getProgramAccounts` 38, `getTransaction` 36, `getAccountInfo` 19), and 20 of 700 requests answered HTTP 429. That is about 12,400 calls a day. The server keeps these counts in memory only, so later reads of the record (such as the copy of 12 Dec) do not have them.

The public RPC throttles: on 6 Dec 2026, 29 of 104 `getProgramAccounts` requests got HTTP 429 in a research run. A user and password in `SOLANA_RPC_URL` go into an Authorization header, and the URL's secret parts are kept out of logs. The creator lookup needs `getProgramAccounts`, and the watch, the creator lookup and the new-pool log ask for up to 100 accounts per `getMultipleAccounts`. On 12 Dec 2026 publicnode (`solana-rpc.publicnode.com`) answered `getProgramAccounts` with HTTP 403 and took at most 10 accounts per `getMultipleAccounts`, so it cannot serve Liquidity Pull as written.

## For bots

All routes answer GET and HEAD. The hosted replay answers them too, from the recording (for example `curl -s https://liquiditypull.darkarbs.com/api/flags.txt`). Against a local server:

```sh
curl -s http://127.0.0.1:3000/api/flags                        # flagged pools still trading or quiet
curl -s 'http://127.0.0.1:3000/api/flags?status=all'           # also pools pulled or emptied in the last 24 h
curl -s 'http://127.0.0.1:3000/api/flags?since=1797076800000'  # flags changed at or after 12 Dec 2026 12:00 UTC (ms): 76 in the replay
curl -s http://127.0.0.1:3000/api/flags.txt                    # mints only, one a line, after two lines starting with #
curl -s 'http://127.0.0.1:3000/api/check?address=<token, pool or wallet>'
```

- `/api/flags` returns `{attribution, mode, generatedAt, rule, flags}`. Each flag has `pool`, `mint`, `symbol`, `creator`, `status`, `flaggedAt`, `pulledAt`, `solNow`, `lpDownPct`, `creatorPools`, `creatorWithdrawn`, `updatedAt` and `reasons` (`flagged`, `pulled`, `emptied`, `lp_down`, `lp_burned`, `creator_withdrew_before`). To poll, pass your last `generatedAt` as `since` and dedupe by pool and `updatedAt`.
- `/api/flags.txt` returns the same pools' mints, one a line: the list of spotted tokens still trading. Its first line says what the list holds (with `status=all` or `since`, also the tokens of pools pulled, emptied by trades or no longer followed in the last 24 h), says so when it is a replay, and carries the attribution; the second gives when it was generated.
- `/api/check` returns what the address is, its status (`pulled`, `emptied`, `lp_burned`, `no_lp`, `one_wallet`, `creator_part`, `no_pool`, `wallet`, `not_supported`, or null with `statusText` `Not available` when Solana or the Coingecko API could not be read or the day's check budget is used; in replay a pool the record still followed at the end also has status null, with `statusText` `Trading when the recording ended` or `Quiet when the recording ended`), one sentence, the flag rule now, and facts that each carry `source` and read time `at` (in replay, a fact that needs a read now has `source` `Not read in replay` and `at` null). `no_lp`: a wallet pool with no LP tokens in supply where the reads do not show whether its LP was withdrawn or burned. A wallet check's `wallet` has `made`, `withdrawn`, `open`, `burned` (LP burned) and `unclear` (no LP tokens left and some burned, not known yet whether the rest was withdrawn). Live limit: 20 checks per IP address (per IPv6 /64) per 10 min, then HTTP 429 with `retry-after`; 4 run at once and 16 wait, then HTTP 503; the same address within 60 s is answered from cache. Replay has no per-IP limit, and only addresses in the recording can be checked: any other gets `not_supported`, with `example` (`address`, `symbol`) naming a pulled pool to try when the recording has it.
- CORS: `/api/flags`, `/api/flags.txt`, `/api/record` and `/api/record.csv` send `access-control-allow-origin: *`. `/api/check` does not.
- Attribution: every JSON body starts with `attribution` (`Powered by Coingecko API`, https://www.coingecko.com/en/api/) and `mode` (`live` or `replay`). `flags.txt` carries it in its first line, and `record.csv` in its last column (`attribution`, on every row) and an `x-attribution` header. Show it wherever you show this data.
- Also: `/api/board`, `/api/record?page=N`, `/api/record.csv` (one row per flagged pool), `/api/pools/<pool>`, `/healthz` (200 when the watch read Solana in the last 2 min, else 503) and `/livez`. In `/api/pools/<pool>`, `creator` has `made`, `withdrawn`, `open`, `burned` and `unclear` (0 for a creator read before these were counted, null with no read). A pool's `notCountedReason` (also in `/api/record` and `/api/record.csv`) is `seenEmpty`, `lpUnread` (no LP tokens in supply at the flag and some burned, its LP history not read yet), `lpBurned`, `coldStart`, or null when it counts.

## What we learned about the data

- `reserve_in_usd` can stay high after the liquidity has left. In a census on 6 Dec 2026, 127 drained PumpSwap pools 24 to 72 h old still showed a reserve of $20k or more; one showed $1.21B with 0.00002 SOL left in its vault. In the live record (12 Dec 2026, 14:36 UTC), 87 pools were already empty on Solana when first seen while the API showed $5.55M of reserve for them. Liquidity Pull reads SOL on Solana.
- The busiest pools by volume can be empty. On 6 Dec 2026, all 20 of PumpSwap's busiest pools by 24 h volume ($13.7M to $34.5M each) were made by a wallet, and 16 of them showed a reserve under $1.
- In liquidity events, `volume_in_usd` can be wildly wrong: a remove on 5 Dec 2026 (checked on 6 Dec) took out 1,414.5 SOL and its tokens, about $156.6k in all, and was valued at $11.56B; 33 of 1,200 events checked were off by more than 2x. Liquidity Pull uses SOL amounts read on Solana.
- `tx_from_address` can be a separate fee payer. On 6 Dec 2026, in 2 of 2 pulls where it named a wallet other than the creator, the creator co-signed the transaction and withdrew its own LP tokens. Liquidity Pull reads the signers from the transaction on Solana.
- `is_anomalous` marked 0 of 600 recent trades in two flagged pools that were still trading (6 Dec 2026, trades from 09:56 to 10:05 UTC).
- On the public Solana RPC, one `getProgramAccounts` call with a memcmp on the pool creator (offset 11) lists every PumpSwap pool a wallet made (one wallet on 6 Dec 2026: 545 pools, 544 withdrawn, counted then by `lp_supply` alone, the rule before 12 Dec). `getTokenLargestAccounts` answered HTTP 429 every time (5 of 5 on 6 Dec 2026), so it is not used: a check reads the creator's LP tokens with `getTokenAccountsByOwner`.

Powered by [Coingecko API](https://www.coingecko.com/en/api/) · vaults, signers and pool accounts read on Solana.

## More limits

- The record's 181 counted pulls from before the v2 watch started have blocks from 6 Dec 05:08 to 23:25 UTC (as read on 12 Dec 2026 at 14:36 UTC).
- The LP fee study covers one morning, 6 Dec 2026: 58 pools, and 4 creators made 15 of its 48 pulls.
- One server watches. When it stops, its gap is listed on `/record` with its times and pulls are read later from the LP mint's history. Gaps before the v2 watch started (6 Dec 2026 23:35 UTC) were not recorded.
- The public RPC throttles. A slow read delays when a pull is seen; its block time stays exact.
- A wallet pool with no LP tokens left after a burn of some LP is told apart from a lock only by its LP history. The public RPC may no longer keep that history for older pools: such a pool stays not known yet, and the creator lookup asks again after 6 h. A record pool in this state whose history cannot be read is read again every 5 min 12 times (about an hour), then after 1 h, 6 h and a day, then once a day. It stays listed, not counted, as LP history not read. Reads stop when the RPC twice in a row shows no history from the pool's creation a day or more after it was made, or when the pool has not been followed for 3 days.
- LP is not followed per holder. When LP the creator deposited after the creation is withdrawn by another wallet, that withdraw counts as withdrawn; when the creator withdraws it, it is netted against the deposit. So a pool whose creation LP was all burned, and whose creator then deposited 20 times that LP and took it out through another wallet, reads withdrawn, while the same moves signed by the creator alone read LP burned. None of the live records were in this state on 12 Dec 2026.

## Settings

All optional except the key for a live run. Variables already set in the environment win over the file. `.env.example` lists them all.

| Variable | Default | What it does |
| --- | --- | --- |
| `ENV_FILE` | `.env` | File the settings are read from (set it in the environment) |
| `COINGECKO_API_KEY` | none | Coingecko API key; a live run stops without it |
| `COINGECKO_API_BASE` | `https://pro-api.coingecko.com/api/v3` | API base URL |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | Solana JSON-RPC URL |
| `HOST` | `127.0.0.1` | Address to listen on (`0.0.0.0` in a container) |
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `data` | Folder for the record, relative to this folder |
| `PUBLIC_URL` | unset | The site's public address for share links (`og:url`, `og:image`); unset, each request's `Host` |
| `SCAN_MINUTES` | `10` | Minutes between scans for new flags |
| `TRACK_MINUTES` | `5` | Minutes between API reads of followed pools |
| `WATCH_SECONDS` | `10` | Seconds between Solana reads of followed pools |
| `NEWPOOLS_MINUTES` | `5` | Minutes between new-pool log reads |
| `FOLLOW_HOURS` | `48` | Hours after its flag a pool is followed |
| `MIN_RESERVE_USD` | `20000` | Scan: least reserve in USD |
| `MIN_VOLUME_24H_USD` | `150000` | Scan: least 24 h volume in USD |
| `MAX_AGE_HOURS` | `72` | Scan: oldest pool age in hours |
| `SCAN_PAGES` | `3` | Scan: megafilter pages by volume |
| `MIN_TURNOVER_PER_DAY` | `20` | Flag rule: least volume over liquidity a day |
| `MIN_BUYER_SELLER_RATIO` | `20` | Flag rule: wallets that bought per wallet that sold |
| `MIN_TRADES_PER_WALLET` | `25` | Flag rule: least trades per wallet |
| `MAX_CALLS_PER_DAY` | `4000` | Coingecko calls a UTC day, checks included |
| `CHECK_CALLS_PER_DAY` | `500` | Coingecko calls a UTC day for checks |
| `CHECKS_PER_IP` | `20` | Checks per IP address per 10 min (live; replay has no limit) |

The record goes to `data/` in this folder (`DATA_DIR`): one JSON file per flagged pool in `data/pools/`, plus `creators.json`, `events.jsonl` (each flag, pull, emptied pool and LP change as seen), `state.json` (last scan, watch start and gaps), `usage.json` (API calls today) and `newpools/<UTC day>.jsonl`. A restart goes on from there and records the gap. `npm run snapshot -- data` writes a replay file of that folder into `replay/`.

## Deploy

### Docker

Not tested: the image has not been built yet (there was no Docker on the machine it was written on). Build from this folder:

```sh
docker build -t liquiditypull .
docker run -p 3000:3000 liquiditypull node src/server.js --replay      # replay: no key, no volume
read -rs COINGECKO_API_KEY && export COINGECKO_API_KEY             # live: paste the key; nothing is shown
docker run -e COINGECKO_API_KEY -p 3000:3000 -v liquiditypull-data:/data liquiditypull
```

The image is `node:22-alpine` with `HOST=0.0.0.0`, `PORT=3000` and `DATA_DIR=/data`, so the record lives on the volume. The entrypoint gives `/data` to the `node` user and runs the server as `node`. The Dockerfile stops a build whose context is another folder or that lets an env file or `data/` in.

### Fly.io

Not tested: no Fly.io deploy has run yet, and Fly builds the image on the first one.

`fly.toml` runs one Fly.io machine that never stops, with a 1 GB volume at `/data` for the record and a health check on `/livez`. `/healthz` answers 503 when Solana reads stop, so it is for monitoring, not for Fly's check.

```sh
fly apps create <name>      # then put <name> and a region code such as fra in fly.toml
read -rs KEY && printf 'COINGECKO_API_KEY=%s\n' "$KEY" | fly secrets import && unset KEY
fly deploy
```

`fly secrets import` reads the key from stdin, so it stays off the screen and out of the shell history. A keyed Solana RPC is set the same way, as `SOLANA_RPC_URL`. On Fly (`FLY_APP_NAME` set) the per-IP check limit reads Fly's `Fly-Client-IP` header.

To start from an existing record, copy its data folder onto the volume, then restart the machine: the entrypoint hands the files to the `node` user on start.

A host with no key can serve the replay instead. `fly.replay.toml` runs the same image with the command `node src/server.js --replay`, with no volume, no secrets and the same check on `/livez`:

```sh
fly apps create <name>      # then put <name> and a region code in fly.replay.toml
fly deploy -c fly.replay.toml
```

## Code

Node 22, no dependencies, no build step.

- `src/server.js`: starts the server live (`npm start`) or in replay (`npm run replay -- [file]`), and stops it cleanly on SIGTERM.
- `src/app.js`: builds one data folder's parts (store, creator history, new-pool log, tracker) and the replay app.
- `src/routes.js`: every HTTP route: pages, JSON API, token list, `/healthz` and `/livez`.
- `src/config.js`: settings from the environment and the env file.
- `src/tracker.js`: the scan, the 5-min API read, the 10 s watch, the vault fallback, the LP-history read of pools with burnt LP and no LP in supply at the flag (`settleBurnt`), creator reads and the start-up backfill.
- `src/chain.js`: decodes watch reads and liquidity transactions, and holds the pull rule.
- `src/record.js`: the counting rule, Kaplan-Meier, the summary and the CSV.
- `src/check.js`: `/api/check`, read now on Solana and the API, each fact with its source and read time.
- `src/flags.js`: the token list for bots (`/api/flags`, `/api/flags.txt`) and the flag rule's wording.
- `src/creators.js`: every PumpSwap pool a wallet made and what happened to its LP (`getProgramAccounts`, then the LP mints and up to 3 LP histories), cached in `creators.json`.
- `src/lpstate.js`: the LP rule every part shares: withdrawn, open, LP burned or not known yet, from `lp_supply`, the LP mint supply and the LP history.
- `src/newpools.js`: logs each new PumpSwap SOL pool, its maker and its LP supply at 15 min, 1 h and 6 h, and keeps the highest `lp_supply` read per pool (`lpSeen`) for creator lookups.
- `src/backfill.js`: reads whole LP-mint histories for pulls taken from v1 and for wallet-made pools never read.
- `src/solana.js`: JSON-RPC in three lanes, base58, program-derived addresses, and the pool and fee config decoders.
- `src/cg.js`: the Coingecko client: pacing, retries, counts per endpoint and the daily caps.
- `src/signals.js`: reads API pool rows and tests the flag rule's trading pattern.
- `src/lp.js`: fee rates, fees paid by volume, and liquidity-event helpers.
- `src/store.js`: one JSON file per flagged pool, written atomically.
- `src/migrate.js`: turns v1 pool records into the v2 shape, picks a stored pull before the flag again by the current rule, and sends wallet records marked LP burned by the rule before `src/lpstate.js` back to have their LP history read.
- `src/replay.js`: builds, writes and loads replay snapshots.
- `src/offline.js`: blocks every outbound call in replay.
- `src/log.js`: log lines with the key and keyed RPC URL parts redacted.
- `src/util.js`: small helpers.
- `public/index.html`: the page shell. The server adds each page's share tags (`og:`, `twitter:card`).
- `public/app.js`: picks the page by path, draws the board and feeds the status line from `/api/board` every 10 s (in replay, once).
- `public/check.js`: the check page.
- `public/record.js`: the record page.
- `public/ui.js`: shared DOM helpers, formats, tables, sparkline and chart.
- `public/style.css`: the style every page shares.
- `public/check.css`: the check page's style.
- `public/record.css`: the record page's style.
- `public/favicon.svg`: the tab icon.
- `public/og.png`: the share image, the board in replay at 1200x630.
- `scripts/snapshot.mjs`: writes a replay snapshot of a data folder (`npm run snapshot -- <data folder>`).
- `scripts/backfill.mjs`: reads histories into a data folder no server is running on, as the server does at start (`npm run backfill -- <data folder>`).
- `scripts/rpc-check.mjs`: load test of the Solana RPC from a host, before the server depends on it.
- `studies/toll-2026-12-06.json`: the recorded LP fee study shown on `/record`, with a source for each figure.
- `studies/newpools-2026-12-08.json`: the night of new pools behind "Why Liquidity Pull exists", one row per pool (`test/newpools-study.test.js` recomputes each fact).
- `studies/trading-2026-12-14.json`: the trading test on the board and in the README's "Can you trade them?", with the source file of each figure (`test/public-check.test.js` checks the board against it).
- `Dockerfile`, `docker-entrypoint.sh`, `fly.toml`, `fly.replay.toml`: the container, and the Fly.io settings for a live host and a replay host.
