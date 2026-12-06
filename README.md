# Tollbooth

Solana pools where the volume is fake. Bots trade each pool's liquidity dozens of times a day, every trade pays a fee to whoever owns that liquidity, and the owner later pulls it out. Tollbooth finds these pools live, shows who collects the fee, and follows each pool until the liquidity leaves.

Data by [Coingecko API](https://www.coingecko.com/en/api).

![The board](docs/board.png)

## Why

High volume looks like demand. On new PumpSwap pools it is often a bot fleet trading against liquidity that belongs to the pool's creator, so the creator pays the trading fee to themselves and loses only the protocol's cut. The volume pushes the pool up trending lists. Then the liquidity goes.

Tollbooth is for traders who want to know which busy pools to stay away from, and for anyone asking whether an outsider could collect that fee instead. Each pool gets a $50 paper liquidity position so the answer is measured, not guessed.

## Run it

Needs Node 22.4 or later and a paid Coingecko API key (Analyst plan or above). There are no npm dependencies.

```sh
cp .env.example .env   # put your key in .env
npm start              # http://127.0.0.1:3000
npm test
```

With Docker:

```sh
docker build -t tollbooth .
docker run --env-file .env -p 3000:3000 -v tollbooth-data:/data tollbooth
```

The first scan runs at start. The board fills within a minute and the track record builds over the following hours.

## How it works

1. **Find.** Every 10 minutes the server reads the busiest PumpSwap pools of the last three days and the newest ones of the last two hours.
2. **Flag.** A pool is flagged when its volume is at least 20 times its liquidity a day (a pool under a day old is scaled up to a full day) and its wallets look like a bot fleet: at least 200 buying wallets and 20 of them for every selling one, or at least 1,000 trades and 25 trades per wallet. All counts are from the last 24 hours.
3. **Who owns the liquidity.** The pool account on Solana names the pool's creator. A pool made by pump.fun's migration has pump.fun's pool-authority address for that token as its creator. Any other creator is the wallet that made the pool. Liquidity events show whether anyone else ever added liquidity.
4. **The toll.** The fee rates come from PumpSwap's fee account on Solana. Wallet-made pools pay 0.25% of each trade to liquidity owners and 0.05% to the protocol. Volume times rate is the toll.
5. **Follow.** Every 5 minutes the server re-reads each flagged pool from the API and reads the SOL left in its vault on Solana. When the SOL is under 5% of the most it held, or under $100, the pool is drained. The chain decides, because the API's liquidity numbers can stay stale for hours after a drain.
6. **The drain.** The server reads the pool's liquidity events and adds up the removes by wallet since the last read that showed SOL in the vault. The wallet that took the most is the drainer, so a drain split over several transactions counts as one. If the removes are not indexed yet, it looks again every 5 minutes for 30 minutes. If none turn up, the pool is marked "SOL side emptied", with the time between the two reads.
7. **Paper position.** When a pool is flagged, a $50 paper position joins its liquidity. It earns its share of fees and moves with the price. At the drain it gets two results: out at the last check before the drain, it keeps its fees; still in, it is the only liquidity left and token holders can sell into it, so it can lose everything.

Pools that were already drained when first seen are shown but left out of the track record.

![Drained pools](docs/drained.png)

## How Coingecko API is used

| Endpoint | Used for | Calls |
| --- | --- | --- |
| `GET /onchain/pools/megafilter` | Busiest and newest PumpSwap pools: volume, liquidity, buyers and sellers | Up to 4 per scan |
| `GET /onchain/networks/solana/pools/multi/{addresses}` with `include_composition` | Followed pools, 30 per call: volume windows, price, and liquidity per side | 1 per 30 pools every 5 minutes, and 1 per 30 new pools at a scan |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Who added liquidity, and the removes at the drain (50 events a page, up to 3 pages) | 1 to 3 per new pool and per drain, and again every 5 minutes for up to 30 minutes while a drain's removes are not indexed |

Each call is one credit. In a one-hour test on 6 Dec 2026, following 33 to 42 pools, the server made 69 calls: about 1.2 a minute, or 1,700 a day.

The key stays on the server. It is read from `.env`, sent only in the `x-cg-pro-api-key` header, and redacted from logs. The browser only talks to this server. `MAX_CALLS_PER_DAY` (4,000) stops API calls for the rest of the UTC day; drains are still checked on Solana. The count is saved in `DATA_DIR/usage.json`, so a restart does not reset it.

## How Solana is used

- Every pool is a PumpSwap pool on Solana, and every token is a Solana token.
- **Fee rates** are read from the PumpSwap fee account (`5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx`, owned by the pump fees program) and decoded from its published layout: flat fees for wallet-made pools and 25 market-cap tiers for pump.fun pools.
- **Pool accounts** are read and decoded for each flagged pool: creator, mints, vaults, LP supply. A pool whose creator is pump.fun's pool-authority address for its token (seeds `pool-authority` and the mint, under the pump.fun program) came from a migration and pays pump.fun's market-cap tiers. Any other creator made the pool directly, and the pool pays the flat fees.
- **Drains** are detected on chain: every 5 minutes one `getMultipleAccounts` call reads the SOL vaults of all followed pools. In testing, the API still showed about $50k of SOL in pools whose vaults on chain were empty. Each drain links to its largest remove transaction on Solscan, and the remove's signer is checked against the pool's creator.
- All of this uses plain Solana JSON-RPC (`getAccountInfo`, `getMultipleAccounts`, `getTokenAccountBalance`). The address maths (base58, program-derived addresses, the curve check) is in `src/solana.js` with no libraries.

## Caveats

- The paper position is a simple model: a fixed share of the pool, fees at the published rate on the API's volume, value following the square root of the price. It ignores its own price impact and other liquidity coming and going.
- The worst case at a drain is an assumption, not an observation: no outside position was in these pools to watch.
- While a pool is under a day old, the API's 24-hour volume is its whole life, so its volume and toll are exact. After that, volume between checks is estimated from the API's 5, 15, 30 and 60-minute windows, and the page says "at least".
- A pool emptied by heavy selling, or pulled in pieces too small to find, is marked "SOL side emptied".
- If a chain read fails, the server falls back to the API's numbers and needs a remove event after the flag before it calls a drain.
- Nothing here is advice.

## Settings

All optional except the key.

| Variable | Default | |
| --- | --- | --- |
| `COINGECKO_API_KEY` | | Required |
| `PORT`, `HOST` | `3000`, `127.0.0.1` | Use `HOST=0.0.0.0` in a container |
| `DATA_DIR` | `data` | One JSON file per followed pool |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | |
| `SCAN_MINUTES`, `TRACK_MINUTES` | `10`, `5` | |
| `FOLLOW_HOURS` | `48` | Stop following a pool that has not drained by then |
| `MIN_RESERVE_USD`, `MIN_VOLUME_24H_USD`, `MAX_AGE_HOURS` | `20000`, `150000`, `72` | Scan floors |
| `MIN_TURNOVER_PER_DAY`, `MIN_BUYER_SELLER_RATIO`, `MIN_TRADES_PER_WALLET` | `20`, `20`, `25` | Flag rules |
| `PAPER_LP_USD` | `50` | |
| `MAX_CALLS_PER_DAY` | `4000` | |

## Code

- `src/signals.js` reads pool rows and scores the wash pattern.
- `src/lp.js` has the fee, toll, ownership, drain and paper-position maths.
- `src/solana.js` reads and decodes the PumpSwap accounts.
- `src/tracker.js` runs the scans and checks.
- `src/server.js` serves the page and the JSON API (`/api/board`, `/api/pools/<address>`).
- `public/` is the page: plain HTML, CSS and JavaScript.

## Licence

MIT
