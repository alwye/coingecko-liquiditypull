# Liquidity Pull

**We watched 1,905 busy new Solana pools. Their creators pulled the SOL out of 1,897.**

Every 10 minutes, Liquidity Pull spots busy new PumpSwap pools on Solana, and follows on Solana the ones whose creator can take the SOL out at any time. From 6 to 12 Dec 2026 it followed 1,905 of them. The creator pulled the SOL out of 1,897, half within 40 minutes of being spotted (as read on 12 Dec 2026 at 14:36 UTC). Paste a token before you trade it, or give your bot the list of spotted tokens still trading (`/api/flags.txt`). We also tried trading new pools like these in their first seconds, on paper: no rule held up ([Can you trade them?](#can-you-trade-them)).

**Site:** https://liquiditypull.darkarbs.com, a replay of the recording from 6 Dec 2026 04:52 to 12 Dec 2026 14:36 UTC. Run the same replay with no key: `npm run replay` ([Run it](#run-it)).

![The board: 1,905 busy new Solana pools as dots, and the 1,897 their creators pulled](docs/board.png)

## Who it is for

Traders and trading bots that pick new pools from volume rankings. These pools look busy, but the trading points to bots (from the API's 24 h counts: 20 or more wallets bought for each one that sold, or 25 or more trades per wallet). Every trade pays 0.25% to the pool's liquidity, and the maker holds all of it until the maker takes it out.

Coingecko's onchain API finds the pools and their trading pattern. Solana shows who holds the liquidity, when it leaves and who signed. Liquidity Pull records how each spotted pool ended, which a screener does not. Built from 6 Dec 2026 for Long Tail.

## The record

As read on 12 Dec 2026 at 14:36 UTC (the site and `npm run replay` show the same figures):

- 1,897 of the 1,905 counted pools were pulled (their liquidity withdrawn). Half were pulled within 40 minutes of being spotted, 90% within 2 h (Kaplan-Meier, n=1,905).
- 1,897 of 1,897 pull transactions were signed by the wallet that made the pool. Counted pools are not picked by who holds their LP tokens, so a pull by a wallet they were moved to would show as another signer.
- 1,711 of the 1,715 counted pulls the 10 s watch saw were seen within 15 s of their block (median 6.1 s).

Powered by [Coingecko API](https://www.coingecko.com/en/api/) · pulls and signers read on Solana. More figures, and how each is counted: [docs/METHOD.md](docs/METHOD.md#the-record-in-figures).

## Can you trade them?

No rule we tested made money in a way that held up. We traded this kind of pool at birth: every new PumpSwap pool made by a wallet, seconds after its create, before it could be spotted. Each rule was fixed in a locked file first, then run once, as paper trades with no real money, on each set of new pools it had never seen.

| Run | New pools | Paper trades | Mean a trade, after costs | Passed |
| --- | --- | --- | --- | --- |
| 10 locked runs, pools born 7 Dec 21:00 to 8 Dec 06:00 UTC | 984 | | | none |
| 2 rules, pools born 12 Dec 00:00 to 13 Dec 06:00 UTC ¹ | 3,589 | 397 and 1,378 | −2.44% and −2.94% | no |
| A2, pools born 13 Dec 13:00 to 19:30 UTC ² | 891 | 128 | +3.19% | yes |
| A2, the next pools, 19:30 to 23:40 UTC | 540 | 64 | **−9.39%** | no |
| A2, both runs | 1,431 | 192 | **−1.00%** (−1.93 SOL) | no |

¹ The second rule ran on the 1,456 of those pools born from 12 Dec 17:27 UTC, which had trade lists.
² One of two rules that passed this run. The other, A3 (A2 plus a fast-pull filter), made +3.20%, then −8.94% on the next pools, −0.78% over both.

- **The rule (A2):** in pools seeded with 20 SOL or more and with no trade in their first 2 s, put in 1 SOL 3.5 s after the create. Out at the first second that closes 10% up, else after 20 s. Skip makers whose earlier pool was pulled within 20 s of its create. Locked at 18:56 UTC on 13 Dec, before any data of its first run was read.
- **Costs:** 0.30% pool fee each way, our own price impact, 1.5 s of latency on every order, failed orders, and the worse of each second's open and close. A pull before we are out loses the whole 1 SOL. Not counted: priority fees. A free Solana feed saw new pools a median 10.9 s late, so the rule could not run live on one.
- **Estimated yield:** −1.0% a trade. At the pace of both runs, that is about −4.35 SOL a day for 1 SOL a trade, before fixed costs.
- **Why it fails:** the gains and the losses sit in the same pools. In the second run, 8 wallets with no earlier pool in our logs (from 6 Dec) each seeded about 600 SOL and pulled it 16 to 21 s after the create. A filter on a maker's history cannot see a wallet used once.
- **Adding liquidity next to the creator fails too:** on 58 pools spotted on 6 Dec 2026, another wallet that added liquidity would have lost money under all 22 exit rules tested that do not know when the pull comes ([the LP fee study](docs/METHOD.md#the-lp-fee-study)).

The pass bar, the rule, the costs and the source file of each figure: [studies/trading-2026-12-14.json](studies/trading-2026-12-14.json). The research data and code are not in this repo. Powered by [Coingecko API](https://www.coingecko.com/en/api/).

## Run it

Needs Node 22.4 or later (tested on 22.23 and 26.11). There are no npm dependencies, so there is nothing to install.

### Replay: no key, no network

```sh
git clone https://github.com/alwye/coingecko-liquiditypull.git
cd coingecko-liquiditypull
npm run replay
```

Open http://127.0.0.1:3000 (for another port: `PORT=3001 npm run replay`). The server plays the newest file in `replay/`, now `record-2026-12-12.json.gz`: 2,034 pools recorded from 6 Dec 2026 04:52 UTC to 12 Dec 2026 14:36 UTC. The pages show it with the clock stopped at 14:36 UTC; the top bar says "Replay of 6–12 Dec" and the footer gives the full span. The board shows the figures at the top of this page; `/record` lists the other 129 pools and why they are not counted.

Start with a pulled pool: http://127.0.0.1:3000/check/gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS (hosted: https://liquiditypull.darkarbs.com/check/gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS), or any pull under "Last pulls before the recording ended" on the board. Checks answer only for the pools, tokens and pool creators in the recording; any other address gets a line that says so, with that pulled pool to try. A live check of any address needs a key ([Live](#live)). A pool still trading when the recording ends shows "Trading when the recording ended"; who holds its LP tokens is not in the recording, so that fact is tagged "Not read in replay". Nothing leaves the process: fetch, sockets, DNS, child processes and workers are blocked.

### Live

Needs a Coingecko API key on the Analyst plan or above: megafilter and liquidity events are Analyst-plan endpoints.

```sh
cp .env.example .env    # then put your key after COINGECKO_API_KEY= in .env
npm start               # http://127.0.0.1:3000
```

Without a key, `npm start` stops with `COINGECKO_API_KEY is not set. Copy .env.example to .env and add your key.` The first scan in a new data folder has no earlier scan to be timed against, so the pools it spots are listed, not counted; counting starts with the next scan, 10 min later. Solana is read on the public RPC unless `SOLANA_RPC_URL` names another. The record goes to `data/` ([settings](docs/METHOD.md#settings)).

### Docker

Not tested: the image has not been built yet. The commands, and Fly.io settings for a live host and a replay host (also not tested): [docs/METHOD.md](docs/METHOD.md#deploy).

## Use it

- **Board** (`/`): a short story you scroll. Every pool as a dot that turns red when its creator takes the SOL out; how a pull works; what the pools looked like when spotted (for each figure, half the pools were above it and half below); how fast they were pulled; the wallets that made many of them; the trading test ("Can a fast trader beat the pull?"). Then the check, the pools still trading with the SOL in each read on Solana every 10 s, the latest pulls with their signers, and the token list for bots.
- **Check** (the box on the board and every page, or `/check/<address>`): a token, pool or wallet, read now. Who made the pool, how much of its LP tokens that wallet holds, the SOL in the pool, its creator's other PumpSwap pools and how many it withdrew, the API's volume and buyer counts, whether the pool would be spotted now, and for a pulled pool the pull and its signers. Each fact names its source (Solana, Coingecko API or Record) and when it was read.
- **Record** (`/record`): Kaplan-Meier from the moment each pool was spotted, every pull with its signer and a Solscan link, the pools left out of the figures and why, gaps in watching, and the paper LP fee study. A token name that more than one spotted pool carries is followed by the first 4 characters of its pool address, as on the board.
- **For bots**: `/api/flags` and `/api/flags.txt` (the token list: one mint a line, for the spotted pools still trading), `/api/check?address=` and `/api/record.csv`. Every JSON body starts with `attribution`. [Fields and limits](docs/METHOD.md#for-bots).

![A check of a pulled pool](docs/check.png)

A check of a pulled pool in replay (clock stopped at 12 Dec 2026 14:36 UTC): each fact names its source and when it was read.

<img src="docs/record.png" width="640" alt="The record page: how fast spotted pools were pulled, and who signed the pulls">

The record in replay (clock stopped at 12 Dec 2026 14:36 UTC): how fast spotted pools were pulled (Kaplan-Meier), and who signed the pulls.

<img src="docs/board-phone.png" width="300" alt="The board on a phone">

The board on a phone (390 px wide), in replay, clock stopped at 12 Dec 2026 14:36 UTC.

## Why Liquidity Pull exists

On one night of new PumpSwap pools made by a wallet, nearly every pool lost its liquidity to that wallet, and busy trading, listed liquidity and token checks gave no sign of it.

- 979 of 984 (99.5%) were pulled by the wallet that made them, always as the only signer. The other 5 were still open 4-9 h after launch.
- About half were pulled within 7 minutes of launch, and 880 of 984 (89%) within an hour. Every pull came within 6 h.
- Busy-looking pools were pulled too. When Liquidity Pull's new-pool log (read every 5 min) first saw them, the 694 still open showed a median 185 buyers and $16k of volume. 689 of those 694 were pulled.
- Listed liquidity, token checks and tiny LP burns gave no sign: [more facts from that night](docs/METHOD.md#the-night-of-new-pools).

Scope: the 984 wallet-made PumpSwap SOL pools born 7 Dec 2026 21:00 to 8 Dec 2026 06:00 UTC that Liquidity Pull's new-pool log found on the Coingecko API, checked on Solana. One row per pool, with the method, what the log missed, and each fact above recomputed in its test: [studies/newpools-2026-12-08.json](studies/newpools-2026-12-08.json). Powered by [Coingecko API](https://www.coingecko.com/en/api/).

## How Coingecko API is used

Only the server calls the API, on its onchain endpoints for Solana. The key comes from the environment, travels only in the `x-cg-pro-api-key` header (redirects refused) and is redacted from logs; the pages and the JSON API never see it.

| Endpoint | Used for | How often |
| --- | --- | --- |
| `GET /onchain/pools/megafilter` | The scan for busy PumpSwap pools (reserve, volume, trade and wallet counts, age), and the new-pool log | Up to 4 a scan, every 10 min; 1 or 2 every 5 min for the log |
| `GET /onchain/networks/solana/pools/multi/{addresses}` | Volume, trades, wallets, price and reserve of followed pools | 1 per 50 pools every 5 min, plus newly spotted pools and checks |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Kept with each newly spotted pool; used only when Solana could not be read when it was spotted | 1 per spotted pool |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | A checked token the record does not have | 1 per such check |

On 12 Dec 2026 from 00:00 to 14:37 UTC the live server's own usage counter (`usage.json`, shown on `/healthz`) counted 1,020 calls (megafilter 602, pools/multi 247, liquidity_events 171, one for each pool spotted that day) and 0 errors. It was read from a copy of the server's data folder taken at 14:37 UTC; that file is not in this repo, and the replay's `/healthz` shows no API counts. At that rate it is about 1,670 calls a day, or about 52,000 in a 31-day month.

`MAX_CALLS_PER_DAY` (4,000) caps the spend at 124,000 credits in a 31-day month; the Analyst plan has 500,000 (Coingecko's pricing page, 7 Dec 2026). Each call and the credit budget: [docs/METHOD.md](docs/METHOD.md#coingecko-api-calls-in-full).

## How Solana is used

The SOL in each pool, its LP supply, and every counted pull with its signers are read on Solana, over plain JSON-RPC with no SDK.

| Method | When | Why |
| --- | --- | --- |
| `getMultipleAccounts` | Every 10 s, 50 pools a call | LP supply and SOL in each followed pool: the watch |
| `getSignaturesForAddress`, `getTransaction` | When the LP supply moves 1% or more or the SOL falls under 5% of its peak; when a pool is spotted; on start | The LP mint's transactions: adds, removes, the pull, its signers and SOL out |
| `getAccountInfo` | Each newly spotted pool; every 6 h | The pool account (its creator, LP mint and SOL vault); PumpSwap's fee rates |
| `getProgramAccounts` | Each newly spotted pool's creator, 10 min after each pull, and each check | Every PumpSwap pool that wallet made, and how many it withdrew |
| `getMultipleAccounts` with dataSlice | Every 5 min | New PumpSwap pools, and their LP supply at 15 min, 1 h and 6 h of age |
| `getTokenAccountsByOwner` | Each check | The LP tokens the pool's creator holds |

The public RPC (`https://api.mainnet-beta.solana.com`) is the default. It throttles; when it does, set `SOLANA_RPC_URL` to a keyed RPC. Every read, its schedule, its queue and the calls measured on 7 Dec 2026 (about 12,400 a day): [docs/METHOD.md](docs/METHOD.md#solana-reads-in-full).

## Limits

- The record starts 6 Dec 2026 04:52 UTC. Pulls from before the v2 watch started were read on Solana later, so how soon they were seen after the block is unknown: 181 of 1,897 counted pulls, plus 1 in a restart gap on 10 Dec (as read on 12 Dec 2026 at 14:36 UTC). Their block times and signers are exact.
- Pools are not independent: a few wallets made many of the spotted pools. As read on 12 Dec 2026 at 14:36 UTC, 130 wallets made two or more counted pools each, 793 of the 1,905 in all; one made 31.
- A pool is spotted by a pattern in the API's 24 h counts, read every 10 min, so a pool pulled before a scan saw it is not in the record. The record shows how spotted pools ended. It does not show who traded in these pools or what they paid.
- The check reads the share of LP tokens held by the wallet that made the pool, not the other holders. The next-30 rate is an average over the record, not a forecast for one pool.
- One server watches, the public RPC throttles, and LP is not followed per holder: [more limits](docs/METHOD.md#more-limits).

## Tests

`npm test` runs the `node:test` suite in `test/`: no dependencies and no outbound calls. Its 40 fixture files (plus one probe script, `test/fixtures/server/probe.mjs`) are trimmed from real API replies, RPC replies and record files (a few are built from them, and say so), and each names its source in `_source`. All 402 tests passed on 14 Dec 2026 on Node 26.11.1 and 22.23.2.

## More

[docs/METHOD.md](docs/METHOD.md): how it works, the rule that spots a pool and the counting rules, the record in figures, every Coingecko call and Solana read, the JSON API for bots, what we learned about the data, settings, deploy and the code.

## Licence

MIT. See `LICENSE`.
