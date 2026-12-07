# Tollbooth

Tollbooth flags busy new PumpSwap pools on Solana where bots make the volume and the wallet that made the pool holds all the liquidity. It reads each flagged pool on Solana every 10 seconds until that liquidity leaves, and keeps a public record of how every flag ended. [Data by Coingecko API](https://www.coingecko.com/en/api)

The record as read on 7 Dec 2026 at 04:29 UTC: since 6 Dec 2026 04:52 UTC, 257 pools made by a wallet were flagged while trading in an on-time scan (the counted pools), and 243 of them were pulled (their liquidity withdrawn). Half were pulled within 42 minutes of the flag (Kaplan-Meier, n=257). All 243 pull transactions were signed by the wallet that made the pool. In the 198 of these pools whose liquidity history was read from their creation, no other wallet added liquidity.

Before a trade, paste a token, pool or wallet into the check. It reads on Solana who holds the pool's liquidity and what that wallet did with its other pools, and shows whether the pool meets the flag rule now. Bots can read the same flags as a skip list.

Coingecko's onchain API finds the pools and their trading pattern. Solana shows who holds the liquidity, when it leaves and who signed.

Live: not deployed yet.

![The board](docs/board.png)

The board, live on 7 Dec 2026 at about 02:55 UTC: flagged pools still trading, with the SOL in each pool read on Solana every 10 s.

## Run it

Needs Node 22.4 or later (tested on 22.23 and 26.11). There are no npm dependencies, so there is nothing to install.

### Replay: no key, no network

```sh
git clone https://github.com/alwye/coingecko-tollbooth.git
cd coingecko-tollbooth
npm run replay
```

Open http://127.0.0.1:3000 (for another port: `PORT=3001 npm run replay`). The server plays the newest file in `replay/`, now `record-2026-12-07.json.gz`: 281 pools recorded from 6 Dec 2026 04:52 UTC to 7 Dec 2026 03:12 UTC. The board and the record show it with the clock stopped at 03:12 UTC and a banner that says so. The board reads: "Since 6 Dec 2026 04:52 UTC: 241 pools flagged while trading, 224 pulled. Half were pulled within 42 minutes of the flag (Kaplan-Meier, n=241)." The 241 are the counted pools; `/record` lists the other 40 and why they are not counted. Click any row to open its check. Checks answer for the pools, tokens and pool makers in the recording, with no per-IP limit. Checks of pulled pools show the pull, with its signers where the record read them on Solana. A pool still trading when the recording ends shows "Not available" for who holds its LP tokens, tagged "Not read in replay", because a replay reads nothing on Solana. Nothing leaves the process: fetch, sockets, DNS, child processes and workers are blocked, and `/healthz` counts any attempt under `blocked`.

### Live

Needs a Coingecko API key on the Analyst plan or above: megafilter and liquidity events are Analyst-plan endpoints.

```sh
cp .env.example .env    # then put your key after COINGECKO_API_KEY= in .env
npm start               # http://127.0.0.1:3000
```

Without a key, `npm start` stops with `COINGECKO_API_KEY is not set. Copy .env.example to .env and add your key.` The first scan runs at once. In a new data folder it has no earlier scan to be timed against, so its flags are listed, not counted; counted flags start with the next scan, 10 min later. Solana is read on the public RPC unless `SOLANA_RPC_URL` names another.

The record goes to `data/` in this folder (`DATA_DIR`): one JSON file per flagged pool in `data/pools/`, plus `creators.json`, `events.jsonl` (each flag, pull, emptied pool and LP change as seen), `state.json` (last scan, watch start and gaps), `usage.json` (API calls today) and `newpools/<UTC day>.jsonl`. A restart goes on from there and records the gap. `npm run snapshot -- data` writes a replay file of that folder into `replay/`.

### Docker

Build from this folder: the Dockerfile stops a build whose context is another folder or that lets an env file or `data/` in.

```sh
docker build -t tollbooth .
docker run -p 3000:3000 tollbooth node src/server.js --replay      # replay: no key, no volume
read -rs COINGECKO_API_KEY && export COINGECKO_API_KEY             # live: paste the key; nothing is shown
docker run -e COINGECKO_API_KEY -p 3000:3000 -v tollbooth-data:/data tollbooth
```

The image is `node:22-alpine` with `HOST=0.0.0.0`, `PORT=3000` and `DATA_DIR=/data`, so the record lives on the volume. The entrypoint gives `/data` to the `node` user and runs the server as `node`.

## Use it

- **Board** (`/`): flagged pools still trading, with the SOL in each pool read on Solana every 10 s, how many recorded pools still trading as long after their flag were pulled in the next 30 minutes, and what the pool's maker did with its other pools. Below them, the pulls of the last 24 hours: signer, SOL out, minutes from the flag, and how many seconds after its block each pull was seen.
- **Check** (the box on every page, or `/check/<address>`): a token, pool or wallet, read now. Who made the pool, how much of its LP tokens that wallet holds, the SOL in the pool, the maker's other PumpSwap pools and how many it withdrew, the API's volume and buyer counts, whether the pool meets the flag rule now, and for a pulled pool the pull transaction and its signers. Each fact names its source (Solana, Coingecko API or Record) and when it was read. For a record pool it also shows the SOL line and the pool's timeline.
- **Record** (`/record`): Kaplan-Meier from the flag, every pull with its signer and a Solscan link, the pools left out of the figures and why, gaps in watching, and the paper toll study.

![A check of a pulled pool](docs/check.png)

A check of a pulled pool, 7 Dec 2026 02:56 UTC: each fact names its source and when it was read.

[<img src="docs/record.png" width="640" alt="The record page">](docs/record.png)

The record, 7 Dec 2026 02:54 UTC: Kaplan-Meier from the flag, every pull with its signer, the pools left out, and the paper toll study.

<img src="docs/board-phone.png" width="300" alt="The board on a phone">

The board on a phone (390 px wide), 7 Dec 2026 at about 02:55 UTC.

### For bots

All routes answer GET and HEAD. Against a local server:

```sh
curl -s http://127.0.0.1:3000/api/flags                        # flagged pools still trading or quiet
curl -s 'http://127.0.0.1:3000/api/flags?status=all'           # also pools pulled or emptied in the last 24 h
curl -s 'http://127.0.0.1:3000/api/flags?since=1796609539193'  # flags changed at or after 7 Dec 2026 02:12:19 UTC (ms): 72 in the replay
curl -s http://127.0.0.1:3000/api/flags.txt                    # mints only, one a line, after two lines starting with #
curl -s 'http://127.0.0.1:3000/api/check?address=<token, pool or wallet>'
```

- `/api/flags` returns `{attribution, mode, generatedAt, rule, flags}`. Each flag has `pool`, `mint`, `symbol`, `creator`, `status`, `flaggedAt`, `pulledAt`, `solNow`, `lpDownPct`, `creatorPools`, `creatorWithdrawn`, `updatedAt` and `reasons` (`flagged`, `pulled`, `emptied`, `lp_down`, `lp_burned`, `creator_withdrew_before`). To poll, pass your last `generatedAt` as `since` and dedupe by pool and `updatedAt`.
- `/api/flags.txt` returns the same pools' mints, for a skip list.
- `/api/check` returns what the address is, its status (`pulled`, `emptied`, `lp_burned`, `one_wallet`, `creator_part`, `no_pool`, `wallet`, `not_supported`, or null with `statusText` `Not available` when Solana or the Coingecko API could not be read or the day's check budget is used, and in replay for a pool still trading), one sentence, the flag rule now, and facts that each carry `source` and read time `at` (in replay, a fact that needs a read now has `source` `Not read in replay` and `at` null). Live limit: 20 checks per IP address (per IPv6 /64) per 10 min, then HTTP 429 with `retry-after`; 4 run at once and 16 wait, then HTTP 503; the same address within 60 s is answered from cache. Replay has no per-IP limit, and only addresses in the recording can be checked.
- CORS: `/api/flags`, `/api/flags.txt`, `/api/record` and `/api/record.csv` send `access-control-allow-origin: *`. `/api/check` does not.
- Attribution: every JSON body starts with `attribution` (`Data by Coingecko API`, https://www.coingecko.com/en/api) and `mode` (`live` or `replay`). `flags.txt` carries it in its first line, and `record.csv` in its last column (`attribution`, on every row) and an `x-attribution` header. Show it wherever you show this data.
- Also: `/api/board`, `/api/record?page=N`, `/api/record.csv` (one row per flagged pool), `/api/pools/<pool>`, `/healthz` (200 when the watch read Solana in the last 2 min, else 503) and `/livez`.

## How Coingecko API is used

Only the server calls the API, on its onchain endpoints for Solana. The key comes from the environment, travels only in the `x-cg-pro-api-key` header (redirects refused) and is redacted from logs; the pages and the JSON API never see it. Calls run 3 at a time at most, 250 ms apart, and are retried twice after HTTP 429, 5xx or a network error (checks never retry). Every HTTP attempt, retries and errors included, is counted per endpoint in `usage.json`.

| Endpoint | Used for | Calls |
| --- | --- | --- |
| `GET /onchain/pools/megafilter` | The scan: PumpSwap pools up to 72 h old by 24 h volume (reserve from $20k, volume from $150k, up to 3 pages), plus one page of pools under 2 h old (volume from $30k), newest first. It reads reserve, volume, trade and wallet counts, creation time and the token. The new-pool log: the newest PumpSwap pools. | Up to 4 a scan, every 10 min. 1 every 5 min for the new-pool log, 2 when page 1 does not reach back to the last read. |
| `GET /onchain/networks/solana/pools/multi/{addresses}` with `include_composition` | Volume, trade and wallet counts, price and reserve of followed pools; liquidity per side of new flags; a checked pool the record does not have. | 1 per 50 trading or quiet pools every 5 min; 1 per scan with new flags; 1 per such check. |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Kept in each new flag's file. Used only when Solana could not be read at the flag, to tell a pool already drained. | 1 per new flag. |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | A checked token the record does not have: its SOL-paired PumpSwap pool with the most 24 h volume. | 1 per such check. |

Measured on the live server (`/healthz`, `coingecko`) on 7 Dec 2026 from 00:00 to 04:29 UTC: 322 calls (megafilter 178, pools/multi 82, liquidity_events 62, one for each flag in that time) and 0 errors. That is about 1,700 calls a day, or about 53,000 in a 31-day month.

Credit budget: 1 call is 1 credit, and the Analyst plan has 500,000 credits a month (Coingecko's pricing page, 7 Dec 2026). `MAX_CALLS_PER_DAY` (4,000) stops API calls for the rest of the UTC day while the watch on Solana goes on, so the server spends at most 124,000 credits in a 31-day month. Checks have their own `CHECK_CALLS_PER_DAY` (500) inside that cap. Both counts survive a restart.

## How Solana is used

The SOL in each pool, its LP supply, and every counted pull with its signers are read on Solana, over plain JSON-RPC with no SDK: `src/solana.js` has base58, program-derived addresses and the account decoders. Every `getTransaction` asks for `maxSupportedTransactionVersion` 1, because pump.fun's migrations are version-1 transactions.

| When | Methods | What it reads | Lane |
| --- | --- | --- | --- |
| Every 10 s | `getMultipleAccounts` | LP mint supply and SOL vault balance of each followed pool, 50 pools a call | watch |
| The LP supply moved 1% or more, or the vault fell under 5% of its peak | `getSignaturesForAddress`, `getTransaction` | The LP mint's new transactions, up to 100 a read: adds, removes, the pull, its signers and SOL out | watch (bg for a history from the pool's creation) |
| Each new flag | `getAccountInfo`, `getMultipleAccounts`, `getSignaturesForAddress` | The pool account, its LP supply and SOL at the flag, the newest LP-mint signature | bg |
| Each new flag's creator, and 10 min after each pull | `getProgramAccounts` | Every PumpSwap pool the wallet made: memcmp on the pool discriminator (offset 0) and the creator (offset 11), only `lp_supply` back (dataSlice offset 203, 8 bytes); 100 or less is withdrawn. One at a time, 3 s apart, cached 10 min | bg |
| Every 5 min | `getMultipleAccounts` with dataSlice | New PumpSwap pools (creator, mints, `lp_supply`), and `lp_supply` again at 15 min, 1 h and 6 h of age, 100 pools a call | bg |
| Every 6 h | `getAccountInfo` | PumpSwap's fee config, for fee rates | bg |
| Every 5 min, for pools the watch failed to read 3 times in a row | `getMultipleAccounts` | SOL vault balances, the vault read that stands in for the watch | bg |
| On start | `getSignaturesForAddress`, `getTransaction` | Whole LP-mint histories of pulls taken from v1 and of wallet-made pools never read, again up to 3 times 15 min apart while reads fail | bg |
| Each check | `getAccountInfo`, `getMultipleAccounts`, `getTokenAccountsByOwner`, `getProgramAccounts`, `getSignaturesForAddress`, `getTransaction` | What the address is, the pool, the creator's LP tokens and pools, and a pull the record does not have (the LP mint's 20 newest signatures, up to 3 transactions) | check |

The PumpSwap pool account (program `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`): creator at byte 11, base mint 43, quote mint 75, LP mint 107, base vault 139, quote vault 171, `lp_supply` (u64) 203, coin creator 211. The SOL vault is the vault of the wrapped-SOL side. A pool whose creator is pump.fun's pool-authority address for its mint (seeds `pool-authority` and the mint, under the pump.fun program) came from pump.fun's migration and has burned LP; any other creator is the wallet that made the pool.

Three lanes, each with its own queue, so a slow history read never holds up the 10 s watch: watch (1 call at a time, 100 ms apart), bg (1 at a time, 250 ms apart) and check (3 at a time, 100 ms apart). Most calls retry HTTP 429, 5xx and network errors after 1, 2 and 4 s plus jitter (once on the check lane).

Measured on the live server (`/healthz`, `rpc`), which reads the public RPC, from its last start at 03:10 UTC to 04:29 UTC on 7 Dec 2026: 683 calls (`getMultipleAccounts` 525, `getSignaturesForAddress` 65, `getProgramAccounts` 38, `getTransaction` 36, `getAccountInfo` 19), and 20 of 700 requests answered HTTP 429. That is about 12,400 calls a day.

The public RPC (`https://api.mainnet-beta.solana.com`) is the default. It throttles: on 6 Dec 2026, 29 of 104 `getProgramAccounts` requests got HTTP 429 in a research run. When it does, set `SOLANA_RPC_URL` to a keyed RPC. A user and password in that URL go into an Authorization header, and the URL's secret parts are kept out of logs.

## How it works

1. **Scan**, every 10 min, on the Coingecko API. megafilter lists busy PumpSwap pools; up to 25 new ones a scan are flagged when they meet the flag rule.
2. **Read at the flag**, on Solana. The pool account names the wallet that made the pool, its LP mint and its SOL vault; the LP supply and SOL at the flag are read. A pool that pump.fun's migration made has burned LP: it is listed, not counted. One `getProgramAccounts` call lists every PumpSwap pool the maker made and how many it withdrew.
3. **Watch**, every 10 s, on Solana. One `getMultipleAccounts` call per 50 pools reads each pool's LP supply and SOL. When the LP supply moves 1% or more, or the SOL falls under 5% of its peak, the LP mint's new transactions are read: adds, removes, signers and SOL out. Every 5 min the API is read again for volume, trades and price. A pool is followed for 48 h after its flag.
4. **Pull**. The remove that empties the pool is the pull, timed at its block, with its signers and SOL out. The record keeps when the server saw it, so the pages show how many seconds after the block that was.
5. **Record**. `/record`, `/api/record` and `/api/record.csv` hold every flag and how it ended, with the counting rules below.

The flag rule, as `/api/flags` states it: a PumpSwap SOL pool up to 72 h old is flagged when it has a reserve of at least $20k and 24 h volume of at least $150k ($30k if under 2 h old), trades at least 20 times its liquidity a day, and in 24 h either at least 200 wallets bought with 20 or more for each wallet that sold, or it had at least 1,000 trades at 25 or more per wallet.

- Counted (`counted` in `src/record.js`): pools made by a wallet, flagged in an on-time scan, and holding SOL when first seen. Listed, not counted: pump.fun pools with burned LP, flags from a scan more than 15 min after the previous one (late: the first scan of a new data folder, or after a stop of more than 15 min), and pools already empty on Solana when first seen. A pool whose maker is not read yet counts until it is.
- Pulled: a remove of LP after the flag that leaves the SOL vault under 5% of its reference (the larger of its peak since the flag and the SOL before the first remove after the flag), or removes all the LP and takes SOL. A remove from a vault already under 5% is not a pull. The pull is timed at that transaction's block. A pull found by the vault read that stands in while the watch fails is timed when it was seen, until its transaction is read. Removes in the next 10 min are follow-ups.
- Emptied: the vault under 5% of its peak on two reads in a row with no LP change. It is not a pull.
- Signers come from the pull transaction on Solana. Signed by the creator means the wallet that made the pool is among its signers.
- Timing is Kaplan-Meier from the flag, in minutes. Pools still followed count as not yet pulled, and pools emptied or no longer followed (48 h after the flag) count up to then. The half-pulled time is the first time the curve reaches 50%. The next-30 rate (of pools still at risk t minutes after the flag, the share pulled in the next 30 min) stays blank under 10 pools at risk.
- Gaps in watching (no completed read on Solana for more than 60 s, restarts included) are listed on `/record` with their times, from 6 Dec 2026 23:35 UTC, when the v2 watch started.

As read on 7 Dec 2026 at 04:29 UTC (the live pages have the current figures):

- 257 counted pools flagged while trading since 6 Dec 2026 04:52 UTC: 243 pulled, 14 still trading. Pulled by 30 min after the flag: 37%; by 60 min: 69%; by 2 h: 86%; half by 42 min (Kaplan-Meier, n=257).
- 243 of 243 pull transactions were signed by the wallet that made the pool. 195 were one withdraw, 30 a withdraw that also sold tokens in the same transaction, and 18 came in steps.
- Liquidity added by other wallets: 0, in the 198 counted pools whose LP-mint history was read from their creation.
- Since the 10 s watch started (6 Dec 2026 23:35 UTC) it saw 62 pulls, 58 of them within 15 s of their block (median 8.1 s). The other 4 had their blocks in the watch's first 3 minutes.
- 21 more pools were already empty on Solana when first seen, while the API still showed $1.76M of reserve for them (20 of 21 vaults read). They are listed, not counted.
- Also listed, not counted: 8 pump.fun pools with burned LP, and 11 flags from the record's first scan (6 Dec 2026 04:52 UTC), which had no earlier scan to be timed against. With them, 276 pools were flagged while trading, and the record holds 297 (one row each in `/api/record.csv`).
- Gaps in watching since 6 Dec 2026 23:35 UTC: none.

## Can an outsider collect the toll? A paper test on recorded data

Paper test on recorded data. 58 pools flagged on 6 Dec 2026, 04:52 to 09:17 UTC. $50 per pool, joined at the flag. A pull counts as a total loss (an assumption; at half that loss every realistic rule still lost). No real money.

In pools made by a wallet, every trade pays 0.25% to the pool's liquidity, and that wallet holds all of it. On recorded data, an outside LP would have lost money under all 22 exit rules tested that do not know when the pull comes. The least bad, Hold 5 min, came to −$477.26 over 58 positions; Hold 60 min to −$1,232.97. Only perfect foresight, out the minute before the pull, came out ahead (+$817.56), and it is not a rule anyone can follow.

Pulls come without warning: bots traded until a median 1.5 s before each pull (48 pulls), and the price in SOL rose a median 6.4% in the 15 minutes before it (46 pools). The table, method and a source for each figure are on `/record` and in `studies/toll-2026-12-06.json`.

## What we learned about the data

- `reserve_in_usd` can stay high after the liquidity has left. In a census on 6 Dec 2026, 127 drained PumpSwap pools 24 to 72 h old still showed a reserve of $20k or more; one showed $1.21B with 0.00002 SOL left in its vault. In the live record (7 Dec 2026, 04:29 UTC), 21 pools were already empty on Solana when first seen while the API showed $1.76M of reserve for them. Tollbooth reads SOL on Solana.
- The busiest pools by volume can be empty. On 6 Dec 2026, all 20 of PumpSwap's busiest pools by 24 h volume ($13.7M to $34.5M each) were made by a wallet, and 16 of them showed a reserve under $1.
- In liquidity events, `volume_in_usd` can be wildly wrong: a remove on 5 Dec 2026 (checked on 6 Dec) took out 1,414.5 SOL and its tokens, about $156.6k in all, and was valued at $11.56B; 33 of 1,200 events checked were off by more than 2x. Tollbooth uses SOL amounts read on Solana.
- `tx_from_address` can be a separate fee payer. On 6 Dec 2026, in 2 of 2 pulls where it named a wallet other than the creator, the creator co-signed the transaction and burned its own LP tokens. Tollbooth reads the signers from the transaction on Solana.
- `is_anomalous` marked 0 of 600 recent trades in two flagged pools that were still trading (6 Dec 2026, trades from 09:56 to 10:05 UTC).
- On the public Solana RPC, one `getProgramAccounts` call with a memcmp on the pool creator (offset 11) lists every PumpSwap pool a wallet made (one wallet on 6 Dec 2026: 545 pools, 544 withdrawn). `getTokenLargestAccounts` answered HTTP 429 every time (5 of 5 on 6 Dec 2026), so it is not used: a check reads the creator's LP tokens with `getTokenAccountsByOwner`.

## Limits

- One server watches. When it stops, its gap is listed on `/record` with its times and pulls are read later from the LP mint's history. Gaps before the v2 watch started (6 Dec 2026 23:35 UTC) were not recorded.
- The record starts 6 Dec 2026 04:52 UTC. Pulls from before the v2 watch started were read on Solana later, so how soon they were seen after the block is unknown: 181 of 243 counted pulls (blocks from 6 Dec 05:08 to 23:25 UTC), as read on 7 Dec 2026 at 04:29 UTC. Their block times and signers are exact.
- The public RPC throttles. A slow read delays when a pull is seen; its block time stays exact.
- Pools are not independent: a few wallets made many of the flagged pools. As read on 7 Dec 2026 at 04:29 UTC, 23 wallets made 98 of the 257 counted pools, one of them 19.
- A flag is a pattern in the API's 24 h counts, read every 10 min, so a pool pulled before a scan saw it is not in the record. The record shows how flags ended. It does not show who traded in these pools or what they paid.
- The check reads the share of LP tokens held by the wallet that made the pool, not the other holders. The next-30 rate is an average over the record, not a forecast for one pool.
- The toll study covers one morning, 6 Dec 2026: 58 pools, and 4 creators made 15 of its 48 pulls.

## Tests

`npm test` runs the `node:test` suite in `test/`: no dependencies and no outbound calls. Its 38 fixture files are trimmed from real API replies, RPC replies and record files, and each names its source in `_source`. All 283 tests passed on 7 Dec 2026 on Node 22.23.5 and Node 26.11.1.

## Deploy

`fly.toml` runs one Fly.io machine that never stops, with a 1 GB volume at `/data` for the record and a health check on `/livez`. `/healthz` answers 503 when Solana reads stop, so it is for monitoring, not for Fly's check.

```sh
fly apps create <name>      # then put <name> and a region code such as fra in fly.toml
read -rs KEY && printf 'COINGECKO_API_KEY=%s\n' "$KEY" | fly secrets import && unset KEY
fly deploy
```

`fly secrets import` reads the key from stdin, so it stays off the screen and out of the shell history. A keyed Solana RPC is set the same way, as `SOLANA_RPC_URL`. On Fly (`FLY_APP_NAME` set) the per-IP check limit reads Fly's `Fly-Client-IP` header.

To start from an existing record, copy its data folder onto the volume, then restart the machine: the entrypoint hands the files to the `node` user on start. A host with no key can serve the replay instead: run the image with the command `node src/server.js --replay`, as in the Docker example above. It needs no volume.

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

## Code

Node 22, no dependencies, no build step.

- `src/server.js`: starts the server live (`npm start`) or in replay (`npm run replay -- [file]`), and stops it cleanly on SIGTERM.
- `src/app.js`: builds one data folder's parts (store, creator history, new-pool log, tracker) and the replay app.
- `src/routes.js`: every HTTP route: pages, JSON API, skip list, `/healthz` and `/livez`.
- `src/config.js`: settings from the environment and the env file.
- `src/tracker.js`: the scan, the 5-min API read, the 10 s watch, the vault fallback, creator reads and the start-up backfill.
- `src/chain.js`: decodes watch reads and liquidity transactions, and holds the pull rule.
- `src/record.js`: the counting rule, Kaplan-Meier, the summary and the CSV.
- `src/check.js`: `/api/check`, read now on Solana and the API, each fact with its source and read time.
- `src/flags.js`: the skip list and the flag rule's wording.
- `src/creators.js`: every PumpSwap pool a wallet made, from one `getProgramAccounts` call, cached in `creators.json`.
- `src/newpools.js`: logs each new PumpSwap SOL pool, its maker and its LP supply at 15 min, 1 h and 6 h.
- `src/backfill.js`: reads whole LP-mint histories for pulls taken from v1 and for wallet-made pools never read.
- `src/solana.js`: JSON-RPC in three lanes, base58, program-derived addresses, and the pool and fee config decoders.
- `src/cg.js`: the Coingecko client: pacing, retries, counts per endpoint and the daily caps.
- `src/signals.js`: reads API pool rows and tests the flag rule's trading pattern.
- `src/lp.js`: fee rates, fees paid by volume, and liquidity-event helpers.
- `src/store.js`: one JSON file per flagged pool, written atomically.
- `src/migrate.js`: turns v1 pool records into the v2 shape.
- `src/replay.js`: builds, writes and loads replay snapshots.
- `src/offline.js`: blocks every outbound call in replay.
- `src/log.js`: log lines with the key and keyed RPC URL parts redacted.
- `src/util.js`: small helpers.
- `public/index.html`: the page shell.
- `public/app.js`: picks the page by path, draws the board and feeds the status line from `/api/board` every 10 s.
- `public/check.js`: the check page.
- `public/record.js`: the record page.
- `public/ui.js`: shared DOM helpers, formats, tables, sparkline and chart.
- `public/style.css`: the style every page shares.
- `public/check.css`: the check page's style.
- `public/record.css`: the record page's style.
- `public/favicon.svg`: the tab icon.
- `scripts/snapshot.mjs`: writes a replay snapshot of a data folder (`npm run snapshot -- <data folder>`).
- `scripts/backfill.mjs`: reads histories into a data folder no server is running on, as the server does at start (`npm run backfill -- <data folder>`).
- `scripts/rpc-check.mjs`: load test of the Solana RPC from a host, before the server depends on it.
- `studies/toll-2026-12-06.json`: the recorded toll study shown on `/record`, with a source for each figure.
- `Dockerfile`, `docker-entrypoint.sh`, `fly.toml`: the container and the Fly.io settings.

## Licence

MIT. See `LICENSE`.
