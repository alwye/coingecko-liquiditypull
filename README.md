# Tollbooth

Tollbooth follows busy new PumpSwap pools on Solana whose maker holds all the liquidity. Since 6 Dec 2026 its record counts 1,905 of them, each flagged while it traded. The maker pulled the liquidity from 1,897, half within 39 minutes of the flag (as read on 12 Dec 2026 at 14:36 UTC). Paste a token before a trade, or read the flags as a skip list.

Hosted replay: https://tollbooth.darkarbs.com shows the board as recorded from 6 Dec 2026 04:52 to 12 Dec 2026 14:36 UTC. Its checks answer only for the pools, tokens and pool makers in the recording; a live check of any address needs your own Coingecko API key ([Live](#live)).

Tollbooth is for traders and trading bots that pick new pools from volume rankings. The trading in these pools points to bots (inferred from the API's 24 h counts: 20 or more wallets bought for each one that sold, or 25 or more trades per wallet). Every trade pays 0.25% to the pool's liquidity (the toll), and the maker holds all of it.

Coingecko's onchain API finds the pools and their trading pattern. Solana shows who holds the liquidity, when it leaves and who signed. Built from 6 Dec 2026 for Long Tail. It records how each flag ended, read on Solana, which a screener does not.

Run the same replay on your machine with no key: `npm run replay` (see [Run it](#run-it)).

The record as read on 12 Dec 2026 at 14:36 UTC (the hosted replay and `npm run replay` show the same figures):

- 1,897 of the 1,905 counted pools were pulled (their liquidity withdrawn). Half were pulled within 39 minutes of the flag, 90% within 2 h (Kaplan-Meier, n=1,905).
- 1,897 of 1,897 pull transactions were signed by the wallet that made the pool. Counted pools are not picked by who holds their LP tokens, so a pull by a wallet they were moved to would show as another signer.
- 1,711 of the 1,715 counted pulls the 10 s watch saw were seen within 15 s of their block (median 6.1 s).

Powered by [Coingecko API](https://www.coingecko.com/en/api/) · pulls and signers read on Solana. More figures, and how each is counted: [docs/METHOD.md](docs/METHOD.md#the-record-in-figures).

![The board](docs/board.png)

The board in replay, clock stopped at 12 Dec 2026 14:36 UTC: flagged pools still trading, with the SOL in each pool read on Solana every 10 s.

## Run it

Needs Node 22.4 or later (tested on 22.23 and 26.11). There are no npm dependencies, so there is nothing to install.

### Replay: no key, no network

```sh
git clone https://github.com/alwye/coingecko-tollbooth.git
cd coingecko-tollbooth
npm run replay
```

Open http://127.0.0.1:3000 (for another port: `PORT=3001 npm run replay`). The server plays the newest file in `replay/`, now `record-2026-12-12.json.gz`: 2,034 pools recorded from 6 Dec 2026 04:52 UTC to 12 Dec 2026 14:36 UTC. The pages show it with the clock stopped at 14:36 UTC and a banner that says so. The board shows the figures at the top of this page; `/record` lists the other 129 pools and why they are not counted.

Start with a pulled pool: http://127.0.0.1:3000/check/gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS (hosted: https://tollbooth.darkarbs.com/check/gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS), or any row under Pulled in the last 24 hours. Checks answer only for the pools, tokens and pool makers in the recording; any other address gets a line that says so, with that pulled pool to try. A live check of any address needs a key ([Live](#live)). A pool still trading when the recording ends shows "Trading when the recording ended"; who holds its LP tokens is not in the recording, so that fact is tagged "Not read in replay". Nothing leaves the process: fetch, sockets, DNS, child processes and workers are blocked.

### Live

Needs a Coingecko API key on the Analyst plan or above: megafilter and liquidity events are Analyst-plan endpoints.

```sh
cp .env.example .env    # then put your key after COINGECKO_API_KEY= in .env
npm start               # http://127.0.0.1:3000
```

Without a key, `npm start` stops with `COINGECKO_API_KEY is not set. Copy .env.example to .env and add your key.` The first scan in a new data folder has no earlier scan to be timed against, so its flags are listed, not counted; counted flags start with the next scan, 10 min later. Solana is read on the public RPC unless `SOLANA_RPC_URL` names another. The record goes to `data/` ([settings](docs/METHOD.md#settings)).

### Docker

Not tested: the image has not been built yet. The commands, and Fly.io settings for a live host and a replay host (also not tested): [docs/METHOD.md](docs/METHOD.md#deploy).

## Use it

- **Board** (`/`): flagged pools still trading, with the SOL in each pool read on Solana every 10 s and what the pool's maker did with its other pools. Below them, the pulls of the last 24 hours: signer, SOL out, minutes from the flag, and how many seconds after its block each pull was seen.
- **Check** (the box on every page, or `/check/<address>`): a token, pool or wallet, read now. Who made the pool, how much of its LP tokens that wallet holds, the SOL in the pool, the maker's other PumpSwap pools and how many it withdrew, the API's volume and buyer counts, whether the pool meets the flag rule now, and for a pulled pool the pull and its signers. Each fact names its source (Solana, Coingecko API or Record) and when it was read.
- **Record** (`/record`): Kaplan-Meier from the flag, every pull with its signer and a Solscan link, the pools left out of the figures and why, gaps in watching, and the paper toll study.
- **For bots**: `/api/flags` and `/api/flags.txt` (mints only, a skip list), `/api/check?address=` and `/api/record.csv`. Every JSON body starts with `attribution`. [Fields and limits](docs/METHOD.md#for-bots).

![A check of a pulled pool](docs/check.png)

A check of a pulled pool in replay (clock stopped at 12 Dec 2026 14:36 UTC): each fact names its source and when it was read.

<img src="docs/record.png" width="640" alt="The record page: Kaplan-Meier from the flag, and who signed the pulls">

The record in replay (clock stopped at 12 Dec 2026 14:36 UTC): Kaplan-Meier from the flag, and who signed the pulls.

<img src="docs/board-phone.png" width="300" alt="The board on a phone">

The board on a phone (390 px wide), in replay, clock stopped at 12 Dec 2026 14:36 UTC.

## Why Tollbooth exists

On one night of new PumpSwap pools made by a wallet, nearly every pool lost its liquidity to that wallet, and busy trading, listed liquidity and token checks gave no sign of it.

- 979 of 984 (99.5%) were pulled by the wallet that made them, always as the only signer. The other 5 were still open 4-9 h after launch.
- About half were pulled within 7 minutes of launch, and 880 of 984 (89%) within an hour. Every pull came within 6 h.
- Busy-looking pools were pulled too. When Tollbooth's new-pool log (read every 5 min) first saw them, the 694 still open showed a median 185 buyers and $16k of volume. 689 of those 694 were pulled.
- Listed liquidity, token checks and tiny LP burns gave no sign: [more facts from that night](docs/METHOD.md#the-night-of-new-pools).

Scope: the 984 wallet-made PumpSwap SOL pools born 7 Dec 2026 21:00 to 8 Dec 2026 06:00 UTC that Tollbooth's new-pool log found on the Coingecko API, checked on Solana. One row per pool, with the method, what the log missed, and each fact above recomputed in its test: [studies/newpools-2026-12-08.json](studies/newpools-2026-12-08.json). Powered by [Coingecko API](https://www.coingecko.com/en/api/).

## How Coingecko API is used

Only the server calls the API, on its onchain endpoints for Solana. The key comes from the environment, travels only in the `x-cg-pro-api-key` header (redirects refused) and is redacted from logs; the pages and the JSON API never see it.

| Endpoint | Used for | How often |
| --- | --- | --- |
| `GET /onchain/pools/megafilter` | The scan for busy PumpSwap pools (reserve, volume, trade and wallet counts, age), and the new-pool log | Up to 4 a scan, every 10 min; 1 or 2 every 5 min for the log |
| `GET /onchain/networks/solana/pools/multi/{addresses}` | Volume, trades, wallets, price and reserve of followed pools | 1 per 50 pools every 5 min, plus new flags and checks |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Kept with each new flag; used only when Solana could not be read at the flag | 1 per new flag |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | A checked token the record does not have | 1 per such check |

On 12 Dec 2026 from 00:00 to 14:37 UTC the live server's own usage counter (`usage.json`, shown on `/healthz`) counted 1,020 calls (megafilter 602, pools/multi 247, liquidity_events 171, one for each flag that day) and 0 errors. It was read from a copy of the server's data folder taken at 14:37 UTC; that file is not in this repo, and the replay's `/healthz` shows no API counts. At that rate it is about 1,670 calls a day, or about 52,000 in a 31-day month.

`MAX_CALLS_PER_DAY` (4,000) caps the spend at 124,000 credits in a 31-day month; the Analyst plan has 500,000 (Coingecko's pricing page, 7 Dec 2026). Each call and the credit budget: [docs/METHOD.md](docs/METHOD.md#coingecko-api-calls-in-full).

## How Solana is used

The SOL in each pool, its LP supply, and every counted pull with its signers are read on Solana, over plain JSON-RPC with no SDK.

| Method | When | Why |
| --- | --- | --- |
| `getMultipleAccounts` | Every 10 s, 50 pools a call | LP supply and SOL in each followed pool: the watch |
| `getSignaturesForAddress`, `getTransaction` | When the LP supply moves 1% or more or the SOL falls under 5% of its peak; at each flag; on start | The LP mint's transactions: adds, removes, the pull, its signers and SOL out |
| `getAccountInfo` | Each new flag; every 6 h | The pool account (its maker, LP mint and SOL vault); PumpSwap's fee rates |
| `getProgramAccounts` | Each new flag's maker, 10 min after each pull, and each check | Every PumpSwap pool that wallet made, and how many it withdrew |
| `getMultipleAccounts` with dataSlice | Every 5 min | New PumpSwap pools, and their LP supply at 15 min, 1 h and 6 h of age |
| `getTokenAccountsByOwner` | Each check | The LP tokens the pool's maker holds |

The public RPC (`https://api.mainnet-beta.solana.com`) is the default. It throttles; when it does, set `SOLANA_RPC_URL` to a keyed RPC. Every read, its schedule, its queue and the calls measured on 7 Dec 2026 (about 12,400 a day): [docs/METHOD.md](docs/METHOD.md#solana-reads-in-full).

## Can an outsider collect the toll?

A paper test on recorded data, with no real money, of 58 pools flagged on 6 Dec 2026: an outside LP would have lost money under all 22 exit rules tested that do not know when the pull comes. Only perfect foresight, out the minute before the pull, came out ahead ([the toll study](docs/METHOD.md#the-toll-study)). The study's data and code come from a research run of 6 Dec 2026 and are not in this repo; [studies/toll-2026-12-06.json](studies/toll-2026-12-06.json) names the source of each figure. Powered by [Coingecko API](https://www.coingecko.com/en/api/).

## Limits

- The record starts 6 Dec 2026 04:52 UTC. Pulls from before the v2 watch started were read on Solana later, so how soon they were seen after the block is unknown: 181 of 1,897 counted pulls, plus 1 in a restart gap on 10 Dec (as read on 12 Dec 2026 at 14:36 UTC). Their block times and signers are exact.
- Pools are not independent: a few wallets made many of the flagged pools. As read on 12 Dec 2026 at 14:36 UTC, 130 wallets made two or more counted pools each, 793 of the 1,905 in all; one made 31.
- A flag is a pattern in the API's 24 h counts, read every 10 min, so a pool pulled before a scan saw it is not in the record. The record shows how flags ended. It does not show who traded in these pools or what they paid.
- The check reads the share of LP tokens held by the wallet that made the pool, not the other holders. The next-30 rate is an average over the record, not a forecast for one pool.
- One server watches, the public RPC throttles, and LP is not followed per holder: [more limits](docs/METHOD.md#more-limits).

## Tests

`npm test` runs the `node:test` suite in `test/`: no dependencies and no outbound calls. Its 40 fixture files (plus one probe script, `test/fixtures/server/probe.mjs`) are trimmed from real API replies, RPC replies and record files (a few are built from them, and say so), and each names its source in `_source`. All 399 tests passed on 13 Dec 2026 on Node 26.11.1 and 22.23.2.

## More

[docs/METHOD.md](docs/METHOD.md): how it works, the flag rule and the counting rules, the record in figures, every Coingecko call and Solana read, the JSON API for bots, what we learned about the data, settings, deploy and the code.

## Licence

MIT. See `LICENSE`.
