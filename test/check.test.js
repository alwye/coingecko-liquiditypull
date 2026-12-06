import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Checker, statusOf, kindOf, pickPool, flagRule, LINES, STATUS_TEXT } from '../src/check.js';
import { poolRow } from '../src/signals.js';

// Replies saved on 6 Dec 2026; each entry's _source says where it came from. Two are built
// from a real reply with one field changed, and say so: Jesus_lp_vault_low and BG_creator_lp_part.
const load = (f) => JSON.parse(fs.readFileSync(new URL(`./fixtures/check/${f}`, import.meta.url), 'utf8'));
const RPC = load('rpc.json').replies;
const CG = load('cg.json').replies;
const RECORD = load('record.json').pools;
const STATS = load('stats.json').summary;
const CREATORS = new Map(load('creators.json').wallets.map((w) => [w.wallet, w.history]));

const T = (iso) => Date.parse(iso);
const MINT_BG = '41vBvTXYj6k4nUEZNWv6KEQiDo1J6GjJ2D6Yq3BiVYVR';
const POOL_BG = '9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1';
const LP_BG = 'BJa95jY6XtqNBwVW4saijkYxAwECxQDkLdDasRfp2sPq';
const VAULT_BG = '8XLig59JBBxkThn1vuK625zbCz52Pp5gQwMxRrsASxS5';
const CREATOR_BG = '9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi';
const POOL_FLY = 'EzXNFgRFzetj6rGqrC78DFz11oi4iP5tuN4yowxA8YUu';
const POOL_G20 = '25ASAveCrGQGyLpzaGHD5dwzZhT3vkiqhv1CsqA4EfEB';
const POOL_QAURA = '4kvZE46sVsy9Zo5TijS6jBkvWgtvxb6tvxvy4GsYMter';
const POOL_VAULT = 'BcJF84Lnkrqu8qbdqr75GFanCpVEPJ3xmUXpkPDiPtCY';
const POOL_JESUS = 'CEirCDSktbqoNDaZcX7ERqVJqUZzNP1LPT1chBtKWeUY';
const MINT_QXM = 'HwmurLFF9M1YxjMKQPKpnQirvVKTZxgoh9Pdo7H9pump';
const POOL_QXM = 'hSYPiehruupYbHk9usxZWG8iZwk566qu5ePmVrknw3W';
const WALLET_DXX = 'DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS';
const WALLET_FMY = 'FmYHv4LFP55r5M1Gv5nUPPT9jWP8Ur5Q6v4tn9uwNnhr';
const FRESH = RPC.find((r) => r.name === 'fresh_wallet_info').params[0];
const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const POOL_ORION = 'GjJRge1YKpkghn7ok8VyPnH4GEJ6wqkCmMthK1V72NZT';
const WSOL = 'So11111111111111111111111111111111111111112';

// Every answer, for the wording test at the end.
const seen = [];
const keep = (r) => (seen.push(r), r);
const texts = (r) => r.facts.map((f) => f.text);
const record = (...pools) => RECORD.filter((p) => pools.includes(p.pool));

// A checker over saved replies. An RPC or API call without a saved reply fails like a 429 or a 500.
function setup({ rpc = [], cg = [], pools = [], now, history = (w) => CREATORS.get(w) ?? null, ...opts }) {
  const calls = { rpc: [], cg: [], history: [] };
  const replies = new Map(rpc.map((name) => {
    const r = RPC.find((x) => x.name === name);
    return [`${r.method} ${JSON.stringify(r.params[0])}`, r.result];
  }));
  const fakeRpc = async (method, params, o) => {
    calls.rpc.push({ method, params, lane: o?.lane });
    const r = replies.get(`${method} ${JSON.stringify(params[0])}`);
    if (!r) throw Object.assign(new Error(`rpc ${method} 429`), { status: 429 });
    return structuredClone(r);
  };
  const answer = (prefix) => {
    const e = cg.map((name) => CG.find((x) => x.name === name)).find((x) => x.path.startsWith(prefix));
    if (!e) throw Object.assign(new Error('Coingecko API returned 500'), { status: 500 });
    if (e.status !== 200) throw Object.assign(new Error(`Coingecko API returned ${e.status}`), { status: e.status });
    return structuredClone(e.reply);
  };
  const fakeCg = {
    pools: async (a) => (calls.cg.push(['pools', a]), answer(`onchain/networks/solana/pools/multi/${a.join(',')}?`)),
    tokenPools: async (m) => (calls.cg.push(['tokenPools', m]), answer(`onchain/networks/solana/tokens/${m}/pools?`)),
  };
  const map = new Map(pools.map((p) => [p.pool, structuredClone(p)]));
  const store = { all: () => [...map.values()], get: (a) => map.get(a) || null, has: (a) => map.has(a), save: (p) => map.set(p.pool, p) };
  const creatorHistory = async (w, o) => (calls.history.push([w, o?.lane]), history(w));
  const clock = { t: now };
  const checker = new Checker({ rpc: fakeRpc, cg: fakeCg, store, creatorHistory, recordStats: () => STATS, now: () => clock.t, ...opts });
  return { checker, calls, clock };
}

const RECORD_LINE = 'Record since 6 Dec 04:52 UTC: half of flagged pools were pulled within 31 min of the flag (n=90).';

test('one_wallet: a mint outside the record costs 1 credit and is read on Solana', async () => {
  const { checker, calls } = setup({ rpc: ['BG_mint_info', 'BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_token_pools'], now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(MINT_BG, '203.0.113.7'));
  assert.deepEqual(r.attribution, { text: 'Data by Coingecko API', url: 'https://www.coingecko.com/en/api' });
  assert.equal(r.mode, 'live');
  assert.equal(r.kind, 'mint');
  assert.equal(r.status, 'one_wallet');
  assert.equal(r.statusText, 'One wallet holds the liquidity');
  assert.equal(r.sentence, 'The wallet that made this pool holds 100% of its LP tokens and can withdraw all the liquidity at any time.');
  assert.equal(r.credits, 1);
  assert.equal(r.checkedAt, T('2026-12-06T14:31:08Z'));
  assert.deepEqual(r.token, { mint: MINT_BG, symbol: 'Bill Gates', name: 'Bill Gates' });
  assert.deepEqual(r.pool, {
    address: POOL_BG, creator: CREATOR_BG, walletMade: true, lpMint: LP_BG, solVault: VAULT_BG,
    sol: 941.088923447, lpSupply: 26457513110545, creatorLpShare: 1, createdAt: T('2026-12-06T13:50:48Z'),
  });
  assert.deepEqual(r.creator, { wallet: CREATOR_BG, made: 1, withdrawn: 0, readAt: T('2026-12-06T14:31:12.813Z') });
  assert.equal(r.inRecord, null);
  assert.equal(r.flagRule.met, true);
  assert.equal(r.flagRule.text, 'Flag rule now: met. Traded 25 times its liquidity in 40 minutes; 1,955 wallets bought, 15 sold.');
  assert.deepEqual(texts(r), [
    'Made by 9rce…oHbi, a wallet, not pump.fun.',
    'The wallet that made the pool holds 100% of the LP tokens.',
    'SOL in the pool: 941.1 SOL.',
    'Made 13:50 UTC, 40 minutes ago.',
    'Volume so far: $2.81M, 590 times its liquidity a day.',
    '1,955 wallets bought and 15 sold in 24 hours.',
    'This wallet made 1 PumpSwap pool. 0 are withdrawn.',
    'In this record: no flagged pools from this wallet.',
  ]);
  assert.deepEqual(r.facts.map((f) => f.source), ['Solana', 'Solana', 'Solana', 'Coingecko API', 'Coingecko API', 'Coingecko API', 'Solana', 'Record']);
  assert.ok(r.facts.every((f) => Number.isFinite(f.at)));
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE, LINES.ifYouHold] });
  assert.deepEqual(calls.rpc.map((c) => [c.method, c.params[0], c.params.at(-1).encoding, c.lane]), [
    ['getAccountInfo', MINT_BG, 'jsonParsed', 'check'],
    ['getAccountInfo', POOL_BG, 'base64', 'check'],
    ['getMultipleAccounts', [LP_BG, VAULT_BG], 'jsonParsed', 'check'],
    ['getTokenAccountsByOwner', CREATOR_BG, 'jsonParsed', 'check'],
  ]);
  assert.deepEqual(calls.rpc[3].params[1], { mint: LP_BG });
  assert.deepEqual(calls.cg, [['tokenPools', MINT_BG]]);
  assert.deepEqual(calls.history, [[CREATOR_BG, 'check']]);
});

test('one_wallet: a pool or mint in the record costs 0 credits and uses the stored API values', async () => {
  const { checker, calls } = setup({ rpc: ['BG_lp_vault', 'BG_creator_lp'], pools: record(POOL_BG), now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.equal(r.kind, 'pool');
  assert.equal(r.status, 'one_wallet');
  assert.equal(r.credits, 0);
  assert.equal(r.flagRule.text, 'Flag rule now: met (Coingecko API values read 14:14 UTC). Traded 15 times its liquidity in 23 minutes; 1,147 wallets bought, 14 sold.');
  assert.deepEqual(r.inRecord, { flaggedAt: T('2026-12-06T13:59:04.953Z'), status: 'trading', pull: null, counted: true });
  assert.ok(texts(r).includes('In this record: 1 flagged pool from this wallet, 0 pulled.'));
  assert.ok(texts(r).includes('Flagged 13:59 UTC, 32 minutes ago: traded 5.4 times its liquidity in 8 minutes; 414 wallets bought, 14 sold.'));
  assert.deepEqual(r.box, {
    kind: 'flagged',
    lines: [RECORD_LINE, 'Of those still trading 30 min after the flag, 36% were pulled in the next 30 min (47 at risk). An average, not a forecast.', LINES.ifYouHold],
  });
  const m = keep(await checker.check(MINT_BG, 'a'));
  assert.equal(m.kind, 'mint');
  assert.equal(m.status, 'one_wallet');
  assert.deepEqual(m.token, { mint: MINT_BG, symbol: 'Bill Gates', name: null });
  assert.equal(m.credits, 0);
  assert.deepEqual(calls.cg, []);
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts', 'getTokenAccountsByOwner', 'getMultipleAccounts', 'getTokenAccountsByOwner']);
});

test('creator_part: the creator holds under 90% (built: its LP balance cut to 40%)', async () => {
  const { checker, calls } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp_part'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.equal(r.kind, 'pool');
  assert.equal(r.status, 'creator_part');
  assert.equal(r.statusText, 'Creator holds part');
  assert.equal(r.sentence, 'The wallet that made this pool holds 40% of its LP tokens. Other holders not read.');
  assert.equal(r.pool.creatorLpShare, 0.4);
  assert.equal(r.credits, 1);
  assert.deepEqual(calls.cg, [['pools', [POOL_BG]]]);
  assert.deepEqual(calls.rpc.map((c) => [c.method, c.params.at(-1).encoding]), [
    ['getAccountInfo', 'jsonParsed'], ['getMultipleAccounts', 'jsonParsed'], ['getTokenAccountsByOwner', 'jsonParsed'],
  ]);
});

test('pulled: a pool outside the record, its creator made only this pool', async () => {
  const { checker, calls } = setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault'], cg: ['FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') });
  const r = keep(await checker.check(POOL_FLY, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.statusText, 'Pulled');
  assert.equal(r.sentence, 'The liquidity was withdrawn: no LP tokens are left and the pool holds less than 0.01 SOL.');
  assert.equal(r.pool.lpSupply, 0);
  assert.equal(r.flagRule.met, false);
  assert.equal(r.flagRule.text, 'Flag rule now: not met. Liquidity $0 is under $20k.');
  assert.ok(texts(r).includes('Volume so far: $3.29M.'));
  assert.ok(texts(r).includes('This wallet made 1 PumpSwap pool. 1 is withdrawn.'));
  // The one withdrawn pool is this one, so there is no repeat-creator line.
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
  // lp_supply of 100 in the pool account: no LP holder read.
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo', 'getMultipleAccounts']);
});

test('pulled: a pool outside the record whose creator withdrew pools before', async () => {
  const { checker } = setup({ rpc: ['G20_pool_info', 'G20_lp_vault'], cg: ['G20_pool_multi'], now: T('2026-12-06T14:33:11Z') });
  const r = keep(await checker.check(POOL_G20, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.flagRule.text, 'Flag rule now: not met. Liquidity $0 is under $20k; no bot-fleet wallet pattern: 2,110 wallets bought and 107 sold, 2 trades per wallet.');
  assert.ok(texts(r).includes('This wallet made 27 PumpSwap pools. 27 are withdrawn.'));
  assert.deepEqual(r.box, { kind: 'creator_history', lines: [LINES.repeatCreators] });
  assert.deepEqual(r.token, { mint: 'CAZqLKTnc3hfDoAqDCS98ZiS5yhUjxs9o9G1hMYZ9jBS', symbol: 'G20USA', name: 'Miami G20 / Trump Doral Summit' });
});

test('pulled: a pool in the record, with the signer read on Solana', async () => {
  const { checker, calls } = setup({ rpc: ['QAURA_lp_vault'], pools: RECORD, now: T('2026-12-06T14:31:57Z') });
  const r = keep(await checker.check(POOL_QAURA, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, 'Pulled at 11:02:02 UTC by the wallet that made the pool: 1,129 SOL out in one transaction, 24 min after the flag.');
  assert.equal(r.inRecord.pull.byCreator, true);
  assert.equal(r.credits, 0);
  // Already pulled: the box keeps the record line and drops the next-30 rate and the holder line.
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE] });
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts']);
});

test('pulled: a v1 pull in the record says its signer is not read yet', async () => {
  const { checker } = setup({ rpc: ['G20_lp_vault'], pools: RECORD, now: T('2026-12-06T14:33:11Z') });
  const r = keep(await checker.check(POOL_G20, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, 'Pulled at 14:09:36 UTC: 11 min after the flag. Signer not read yet.');
  assert.ok(texts(r).includes('In this record: 8 flagged pools from this wallet, 8 pulled.'));
});

test('pulled: Solana shows the pull before the record does', async () => {
  const { checker } = setup({ rpc: ['VAULT_lp_vault', 'VAULT_creator_lp'], pools: RECORD, now: T('2026-12-06T14:32:47Z') });
  const r = keep(await checker.check(POOL_VAULT, 'a'));
  assert.equal(r.inRecord.status, 'trading');
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, 'The liquidity was withdrawn: no LP tokens are left and the pool holds less than 0.01 SOL.');
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE] });
});

test('lp_burned: a pump.fun token picks its PumpSwap pool, not the curve or Meteora', async () => {
  const { checker, calls } = setup({ rpc: ['QXM_mint_info', 'QXM_pool_info', 'QXM_lp_vault'], cg: ['QXM_token_pools'], now: T('2026-12-06T14:31:35Z') });
  const r = keep(await checker.check(MINT_QXM, 'a'));
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.statusText, 'LP burned');
  assert.equal(r.sentence, 'The LP tokens are burned, so no one can withdraw the liquidity. Trading can still empty the pool.');
  assert.equal(r.pool.address, POOL_QXM);
  assert.equal(r.pool.walletMade, false);
  assert.deepEqual(r.token, { mint: MINT_QXM, symbol: 'QXM', name: 'Quantum X Money' });
  assert.equal(r.creator, null);
  assert.equal(texts(r)[0], 'Made by pump.fun, not by a wallet.');
  assert.ok(texts(r).includes('SOL in the pool: 354 SOL.'));
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
  // No LP holder read and no creator history for a pump.fun pool.
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo', 'getAccountInfo', 'getMultipleAccounts']);
  assert.deepEqual(calls.history, []);
});

test('lp_burned and emptied: a pump.fun pool in the record, at 1.21 SOL and (built) at 0.21 SOL', async () => {
  const burned = keep(await setup({ rpc: ['Jesus_lp_vault'], pools: RECORD, now: T('2026-12-06T14:28:00Z') }).checker.check(POOL_JESUS, 'a'));
  assert.equal(burned.status, 'lp_burned');
  assert.deepEqual(burned.inRecord, { flaggedAt: T('2026-12-06T06:05:54.867Z'), status: 'emptied', pull: null, counted: false });
  assert.ok(texts(burned).includes('Listed in the record, not counted: a pump.fun pool with burned LP tokens.'));
  // Flagged on trades per wallet, which the stored API values cannot show again: the liquidity floor alone decides.
  assert.equal(burned.flagRule.met, false);
  assert.equal(burned.flagRule.text, 'Flag rule now: not met (Coingecko API values read 06:10 UTC). Liquidity $1.3k is under $20k; wallet pattern not known: 391 wallets bought and 1,351 sold, and the record keeps no trade counts.');
  assert.deepEqual(burned.box, { kind: 'none', lines: [LINES.noBaseRate] });

  const emptied = keep(await setup({ rpc: ['Jesus_lp_vault_low'], pools: RECORD, now: T('2026-12-06T14:28:00Z') }).checker.check(POOL_JESUS, 'a'));
  assert.equal(emptied.status, 'emptied');
  assert.equal(emptied.statusText, 'Emptied');
  assert.equal(emptied.sentence, 'The LP tokens are burned and only 0.21 SOL is left in the pool: trading took its SOL out.');
  assert.equal(emptied.pool.sol, 0.209003298);
});

test('no_pool: the API has no pools for this token (HTTP 404)', async () => {
  const { checker, calls } = setup({ rpc: ['BG_lpmint_info'], cg: ['BG_lpmint_token_pools'], now: T('2026-12-06T14:31:59Z') });
  const r = keep(await checker.check(LP_BG, 'a'));
  assert.equal(r.kind, 'mint');
  assert.equal(r.status, 'no_pool');
  assert.equal(r.statusText, 'No PumpSwap pool');
  assert.equal(r.sentence, LINES.noPool);
  assert.equal(r.credits, 1);
  assert.equal(r.pool, null);
  assert.deepEqual(calls.cg, [['tokenPools', LP_BG]]);
});

test('wallet: read on Solana, from the record without a chain call, and with no account', async () => {
  const live = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z') });
  const fmy = keep(await live.checker.check(WALLET_FMY, 'a'));
  assert.equal(fmy.kind, 'wallet');
  assert.equal(fmy.status, 'wallet');
  assert.equal(fmy.statusText, 'Wallet');
  assert.equal(fmy.sentence, 'This wallet made 559 PumpSwap pools. 558 are withdrawn.');
  assert.deepEqual(fmy.wallet, { address: WALLET_FMY, made: 559, withdrawn: 558, open: 1, readAt: T('2026-12-06T14:32:20.627Z'), pools: [] });
  assert.deepEqual(texts(fmy), ['This wallet made 559 PumpSwap pools. 558 are withdrawn.', 'In this record: no flagged pools from this wallet.']);
  assert.deepEqual(live.calls.history, [[WALLET_FMY, 'check']]);

  const rec = setup({ pools: RECORD, now: T('2026-12-06T14:32:16Z') });
  const dxx = keep(await rec.checker.check(WALLET_DXX, 'a'));
  assert.equal(dxx.status, 'wallet');
  assert.equal(dxx.wallet.pools.length, 8);
  assert.ok(dxx.wallet.pools.every((p) => p.status === 'pulled' && Number.isFinite(p.pulledAt)));
  assert.deepEqual(texts(dxx), ['This wallet made 27 PumpSwap pools. 27 are withdrawn.', 'In this record: 8 flagged pools from this wallet, 8 pulled.', LINES.skipList]);
  assert.equal(rec.calls.rpc.length, 0);

  const fresh = keep(await setup({ rpc: ['fresh_wallet_info'], now: T('2026-12-06T14:32:54Z') }).checker.check(FRESH, 'a'));
  assert.equal(fresh.status, 'wallet');
  assert.equal(fresh.sentence, 'A wallet. Its PumpSwap pools: not available.');
  assert.equal(texts(fresh)[0], 'Pools made by this wallet: not available.');
});

test('not_supported: a token account and a program; bad_address for anything else', async () => {
  const { checker } = setup({ rpc: ['BG_vault_info', 'program_info'], now: T('2026-12-06T14:32:25Z') });
  const account = keep(await checker.check(VAULT_BG, 'a'));
  assert.equal(account.kind, 'not_supported');
  assert.equal(account.status, 'not_supported');
  assert.equal(account.statusText, 'Not supported');
  assert.equal(account.sentence, LINES.notSupported);
  assert.deepEqual(texts(account), ['A token account, not a token mint.']);
  const program = keep(await checker.check(PUMP_AMM, 'a'));
  assert.equal(program.status, 'not_supported');
  assert.deepEqual(texts(program), ['A program.']);
  for (const bad of ['', 'not an address', '0x1234', `${MINT_BG}x`, null]) {
    assert.deepEqual(await checker.check(bad, 'a'), { error: 'bad_address', message: LINES.badAddress });
  }
});

test('credit cap: past the daily check budget the Coingecko part is skipped', async () => {
  const { checker, calls, clock } = setup({
    rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp', 'FLY_pool_info', 'FLY_lp_vault', 'BG_mint_info'],
    cg: ['BG_pool_multi', 'FLY_pool_multi'],
    now: T('2026-12-06T14:31:55Z'),
    creditsPerDay: 1,
  });
  assert.equal(keep(await checker.check(POOL_BG, 'a')).credits, 1);
  const fly = keep(await checker.check(POOL_FLY, 'a'));
  assert.equal(fly.credits, 0);
  assert.deepEqual(fly.notes, [LINES.budget]);
  assert.equal(fly.status, 'pulled'); // Solana still answers
  assert.equal(fly.flagRule.text, 'Flag rule now: not available.');
  const mint = keep(await checker.check(MINT_BG, 'a'));
  assert.equal(mint.kind, 'mint');
  assert.equal(mint.status, null);
  assert.equal(mint.sentence, LINES.budget);
  assert.deepEqual(calls.cg, [['pools', [POOL_BG]]]);
  assert.deepEqual(checker.creditsToday(), { day: '2026-12-06', credits: 1, cap: 1 });

  clock.t = T('2026-12-07T00:00:05Z'); // a new UTC day
  assert.equal(keep(await checker.check(POOL_FLY, 'a')).credits, 1);
  assert.deepEqual(calls.cg.at(-1), ['pools', [POOL_FLY]]);
});

test('per-IP limit: the 21st check from one IP within 10 minutes is refused', async () => {
  const { checker, clock } = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z') });
  for (let i = 0; i < 20; i++) {
    assert.equal((await checker.check(WALLET_FMY, '203.0.113.7')).status, 'wallet');
    clock.t += 1000;
  }
  assert.deepEqual(await checker.check(WALLET_FMY, '203.0.113.7'), { error: 'rate_limited', message: LINES.tooMany });
  assert.equal((await checker.check(WALLET_FMY, '198.51.100.2')).status, 'wallet');
  clock.t = T('2026-12-06T14:42:12Z'); // the first two checks are now older than 10 minutes
  assert.equal((await checker.check(WALLET_FMY, '203.0.113.7')).status, 'wallet');
});

test('cache: one answer per address for 60 s, shared by checks running at once', async () => {
  const { checker, calls, clock } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') });
  const [a, b] = await Promise.all([checker.check(POOL_BG, 'x'), checker.check(POOL_BG, 'y')]);
  assert.equal(a, b);
  clock.t += 59_000;
  assert.equal(await checker.check(POOL_BG, 'x'), a);
  assert.equal(calls.rpc.length, 3);
  assert.equal(calls.cg.length, 1);
  clock.t += 2_000;
  const c = await checker.check(POOL_BG, 'x');
  assert.notEqual(c, a);
  assert.equal(c.checkedAt, a.checkedAt + 61_000);
  assert.equal(calls.cg.length, 2);
});

test('replay: only addresses in the recording, with no call to Solana or the Coingecko API', async () => {
  const { checker, calls } = setup({ pools: RECORD, now: T('2026-12-06T14:21:34Z'), mode: 'replay' });
  const pulled = keep(await checker.check(POOL_QAURA, 'r'));
  assert.equal(pulled.status, 'pulled');
  assert.equal(pulled.sentence, 'Pulled at 11:02:02 UTC by the wallet that made the pool: 1,129 SOL out in one transaction, 24 min after the flag.');
  const burned = keep(await checker.check(MINT_QXM, 'r'));
  assert.equal(burned.kind, 'mint');
  assert.equal(burned.status, 'lp_burned');
  const trading = keep(await checker.check(POOL_BG, 'r'));
  assert.equal(trading.status, null);
  assert.equal(trading.statusText, 'Not available');
  assert.equal(trading.sentence, LINES.replayChain);
  assert.equal(trading.flagRule.met, true);
  const wallet = keep(await checker.check(WALLET_DXX, 'r'));
  assert.equal(wallet.status, 'wallet');
  const unknown = keep(await checker.check(WALLET_FMY, 'r'));
  assert.equal(unknown.status, 'not_supported');
  assert.equal(unknown.sentence, LINES.replay);
  assert.deepEqual(unknown.notes, [LINES.replay]);
  for (const r of [pulled, burned, trading, wallet, unknown]) {
    assert.equal(r.mode, 'replay');
    assert.equal(r.credits, 0);
  }
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.cg.length, 0);
});

test('errors: failed reads become "not available", never a thrown error', async () => {
  // Every RPC call fails, and so does the creator lookup.
  const down = keep(await setup({ pools: record(POOL_BG), now: T('2026-12-06T14:31:08Z'), history: () => null }).checker.check(POOL_BG, 'e'));
  assert.equal(down.status, null);
  assert.equal(down.statusText, 'Not available');
  assert.equal(down.sentence, LINES.solanaDown);
  assert.ok(texts(down).includes('LP tokens: not available.'));
  assert.ok(texts(down).includes('SOL in the pool: not available.'));
  assert.ok(texts(down).includes('Pools made by the wallet: not available.'));
  // A recorded pull still answers from the record.
  const kept = keep(await setup({ pools: RECORD, now: T('2026-12-06T14:31:57Z') }).checker.check(POOL_QAURA, 'e'));
  assert.equal(kept.status, 'pulled');
  // The kind read fails.
  const blind = keep(await setup({ now: T('2026-12-06T14:31:55Z') }).checker.check(POOL_FLY, 'e'));
  assert.equal(blind.kind, null);
  assert.equal(blind.status, null);
  assert.equal(blind.sentence, LINES.solanaDown);
  // The LP holder read fails.
  const holders = keep(await setup({ rpc: ['BG_pool_info', 'BG_lp_vault'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') }).checker.check(POOL_BG, 'e'));
  assert.equal(holders.status, null);
  assert.ok(texts(holders).includes('Who holds the LP tokens: not available.'));
  // The API fails: the chain part still answers.
  const api = keep(await setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault'], now: T('2026-12-06T14:31:55Z') }).checker.check(POOL_FLY, 'e'));
  assert.equal(api.status, 'pulled');
  assert.equal(api.flagRule.text, 'Flag rule now: not available.');
  assert.ok(texts(api).includes('Coingecko API figures: not available.'));
  const mint = keep(await setup({ rpc: ['BG_mint_info'], now: T('2026-12-06T14:31:08Z') }).checker.check(MINT_BG, 'e'));
  assert.equal(mint.status, null);
  assert.equal(mint.sentence, LINES.apiDown);
  // The creator history throws.
  const boom = () => { throw new Error('getProgramAccounts 429'); };
  const hist = keep(await setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z'), history: boom }).checker.check(WALLET_FMY, 'e'));
  assert.equal(hist.sentence, 'A wallet. Its PumpSwap pools: not available.');
  // Anything else that fails answers "not available" and is not cached.
  const { checker: flaky } = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z') });
  const store = flaky.store;
  flaky.store = { ...store, all: () => { throw new Error('store read failed'); } };
  const failed = keep(await flaky.check(WALLET_FMY, 'e'));
  assert.equal(failed.status, null);
  assert.equal(failed.sentence, LINES.failed);
  flaky.store = store;
  assert.equal(keep(await flaky.check(WALLET_FMY, 'e')).status, 'wallet');
});

test('statusOf: each status from the chain values', () => {
  const W = { walletMade: true, canonical: false };
  const P = { walletMade: false, canonical: true };
  const rows = [
    [{ ...W, lpSupply: 0, sol: 0.000000001 }, 'pulled'],
    [{ ...W, lpSupply: 0, sol: null }, 'pulled'],
    [{ ...W, lpSupply: 0, sol: 941.088923447 }, 'lp_burned'], // LP burned by a wallet, SOL still in
    [{ ...W, lpSupply: 0, sol: 2.5, withdrawn: true }, 'pulled'], // pool lp_supply at the locked 100: withdrawn, whatever came in since
    [{ ...W, lpSupply: 0, sol: 941.088923447, withdrawn: false }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: 354.02951699 }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: null }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: 0.209003298 }, 'emptied'],
    [{ ...W, lpSupply: 26457513110545, sol: 0.209003298, creatorShare: 1 }, 'emptied'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 1 }, 'one_wallet'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 0.9 }, 'one_wallet'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 0.4 }, 'creator_part'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: null }, null],
    [{ ...W, lpSupply: null, sol: null, creatorShare: null }, null],
  ];
  for (const [input, want] of rows) assert.equal(statusOf(input), want, JSON.stringify(input));
});

test('kindOf, pickPool and flagRule on saved replies', () => {
  const value = (name) => RPC.find((r) => r.name === name).result.value;
  assert.deepEqual(
    ['BG_mint_info', 'QXM_mint_info', 'BG_lpmint_info', 'BG_pool_info', 'FmY_wallet_info', 'fresh_wallet_info', 'BG_vault_info', 'program_info'].map((n) => kindOf(value(n))),
    ['mint', 'mint', 'mint', 'pool', 'wallet', 'wallet', 'not_supported', 'not_supported'],
  );

  const qxm = CG.find((c) => c.name === 'QXM_token_pools').reply;
  assert.equal(pickPool(qxm, MINT_QXM).pool, POOL_QXM);
  const others = { ...qxm, data: qxm.data.filter((d) => d.relationships.dex.data.id !== 'pumpswap') };
  assert.equal(others.data.length, 2);
  assert.equal(pickPool(others, MINT_QXM), null);

  const res = CG.find((c) => c.name === 'BG_pool_multi').reply;
  const row = poolRow(res.data[0], new Map(res.included.map((i) => [i.id, i.attributes])));
  const at = T('2026-12-06T14:31:08Z');
  const met = flagRule(row, at, at);
  assert.equal(met.met, true);
  assert.deepEqual(met.reasons, ['traded 25 times its liquidity in 40 minutes', '1,955 wallets bought, 15 sold']);
  // Five hours later the same row is past the young-pool floor of $30k but still over $150k: still met.
  assert.equal(flagRule(row, at + 5 * 3_600_000, at).met, true);
  // Over 72 hours old: not met.
  assert.equal(flagRule(row, T('2026-12-10T14:00:00Z'), at).text, 'Flag rule now: not met. Made 96 hours ago, over 72.');
  assert.equal(flagRule(null, at, at).text, 'Flag rule now: not available.');
});

test('flag rule: stored values without trade counts give "not known", not "not met", for a pool flagged on trades per wallet', async () => {
  const { checker } = setup({ rpc: ['Orion_lp_vault', 'Orion_creator_lp'], pools: record(POOL_ORION), now: T('2026-12-06T15:06:12Z') });
  const r = keep(await checker.check(POOL_ORION, 'a'));
  assert.equal(r.status, 'one_wallet');
  assert.ok(texts(r).includes('Flagged 14:49 UTC, 17 minutes ago: traded 9.9 times its liquidity in 16 minutes; 51 trades per wallet.'));
  // The live API row read at 15:07 UTC had 107 trades per wallet, so the rule was met then.
  assert.equal(r.flagRule.met, null);
  assert.equal(r.flagRule.text, 'Flag rule now: not known (Coingecko API values read 14:54 UTC). Wallet pattern not known: 159 wallets bought and 155 sold, and the record keeps no trade counts.');
  assert.equal(r.box.kind, 'flagged');
});

test('WSOL: the wrapped SOL mint is not answered with another token\'s pool', async () => {
  const reply = CG.find((c) => c.name === 'WSOL_token_pools').reply;
  assert.equal(pickPool(reply, WSOL), null);
  const { checker, calls } = setup({ rpc: ['WSOL_mint_info'], cg: ['WSOL_token_pools'], now: T('2026-12-06T15:08:20Z') });
  const r = keep(await checker.check(WSOL, 'a'));
  assert.equal(r.kind, 'mint');
  assert.equal(r.status, 'no_pool');
  assert.deepEqual(r.token, { mint: WSOL, symbol: null, name: null });
  assert.equal(r.pool, null);
  assert.equal(r.credits, 1);
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo']);
});

test('per-IP limit: one IPv6 /64 is one client, and IPv4-mapped IPv6 is its IPv4 address', async () => {
  const { checker } = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z') });
  for (let i = 1; i <= 20; i++) assert.equal((await checker.check(WALLET_FMY, `2001:db8:1:2::${i.toString(16)}`)).status, 'wallet');
  assert.deepEqual(await checker.check(WALLET_FMY, '2001:0db8:0001:0002:ffff:ffff:ffff:fffe'), { error: 'rate_limited', message: LINES.tooMany });
  assert.equal((await checker.check(WALLET_FMY, '2001:db8:1:3::1')).status, 'wallet');
  for (let i = 0; i < 20; i++) assert.equal((await checker.check(WALLET_FMY, '203.0.113.7')).status, 'wallet');
  assert.equal((await checker.check(WALLET_FMY, '::ffff:203.0.113.7')).error, 'rate_limited');
  assert.equal((await checker.check(WALLET_FMY, '203.0.113.7:51234')).error, 'rate_limited'); // with a port
});

test('credit cap: a check begun before midnight does not reset the new day\'s count', async () => {
  const { checker, clock } = setup({
    rpc: ['BG_mint_info', 'BG_pool_info', 'BG_lp_vault', 'BG_creator_lp', 'FLY_pool_info', 'FLY_lp_vault'],
    cg: ['BG_token_pools', 'BG_pool_multi', 'FLY_pool_multi'],
    now: T('2026-12-06T23:59:59Z'),
    creditsPerDay: 1,
  });
  let open;
  const gate = new Promise((r) => { open = r; });
  const rpc = checker.rpc;
  checker.rpc = async (method, params, o) => { if (params[0] === MINT_BG) await gate; return rpc(method, params, o); };
  const late = checker.check(MINT_BG, 'a'); // begun on 6 Dec; its Coingecko call comes after midnight
  clock.t = T('2026-12-07T00:00:01Z');
  assert.equal(keep(await checker.check(POOL_FLY, 'b')).credits, 1); // 7 Dec's one credit
  open();
  assert.equal(keep(await late).credits, 0);
  const next = keep(await checker.check(POOL_BG, 'c'));
  assert.equal(next.credits, 0);
  assert.deepEqual(next.notes, [LINES.budget]);
  assert.deepEqual(checker.creditsToday(), { day: '2026-12-07', credits: 1, cap: 1 });
});

test('pulled: SOL sent into a withdrawn pool does not turn it into "LP burned" (built: 2.5 SOL in the vault)', async () => {
  const { checker } = setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault_refilled'], cg: ['FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') });
  const r = keep(await checker.check(POOL_FLY, 'a'));
  // The pool account's lp_supply is the locked 100 units: the liquidity was withdrawn.
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, 'The liquidity was withdrawn: no LP tokens are left and the pool holds 2.50 SOL.');
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('lp_burned: a wallet-made pool with its LP burned gets no pull lines in the box (built: LP supply 0)', async () => {
  const { checker } = setup({ rpc: ['BG_lp_vault_burned'], pools: record(POOL_BG), now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.sentence, 'The LP tokens are burned, so no one can withdraw the liquidity. Trading can still empty the pool.');
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('lp_burned: a pump.fun pool with LP tokens in supply does not say no one can withdraw (built: 1 LP token)', async () => {
  const { checker } = setup({ rpc: ['QXM_mint_info', 'QXM_pool_info', 'QXM_lp_vault_deposit'], cg: ['QXM_token_pools'], now: T('2026-12-06T14:31:35Z') });
  const r = keep(await checker.check(MINT_QXM, 'a'));
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.pool.lpSupply, 1_000_000_000);
  assert.ok(texts(r).includes('Some LP tokens are in supply. Holders not read.'));
  assert.equal(r.sentence, 'pump.fun burned its LP tokens, but some LP tokens are in supply: their holders can withdraw their share. Trading can still empty the pool.');
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('names: HTML in a token name stays plain data and never enters the sentence or the facts', async () => {
  const html = '<img src=x onerror=alert(1)>';
  const entry = structuredClone(CG.find((c) => c.name === 'BG_token_pools'));
  entry.name = 'BG_token_pools_html';
  entry.reply.included.find((i) => i.id === `solana_${MINT_BG}`).attributes.name = html;
  CG.push(entry);
  const { checker } = setup({ rpc: ['BG_mint_info', 'BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_token_pools_html'], now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(MINT_BG, 'a'));
  assert.equal(r.token.name, html);
  assert.ok(![r.sentence, r.flagRule.text, ...texts(r), ...r.box.lines].some((t) => t.includes('<')));
});

test('cache: two addresses checked at once keep their own answers', async () => {
  const { checker } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp', 'FLY_pool_info', 'FLY_lp_vault'], cg: ['BG_pool_multi', 'FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') });
  const [bg, fly] = await Promise.all([checker.check(POOL_BG, 'x'), checker.check(POOL_FLY, 'x')]);
  assert.deepEqual([bg.address, bg.pool.address, bg.status], [POOL_BG, POOL_BG, 'one_wallet']);
  assert.deepEqual([fly.address, fly.pool.address, fly.status], [POOL_FLY, POOL_FLY, 'pulled']);
  assert.equal(await checker.check(` ${POOL_FLY}\n`, 'x'), fly);
});

test('wording: no answer says safe, buy, sell, avoid, scam, rug or profit', () => {
  assert.ok(seen.length >= 30);
  const banned = /safe|buy|sell|avoid|scam|rug|profit/i;
  const words = [...Object.values(LINES), ...Object.values(STATUS_TEXT)];
  for (const r of seen) {
    if (r.error) continue;
    words.push(r.statusText, r.sentence, ...r.facts.map((f) => f.text), ...r.box.lines, ...r.notes);
    if (r.flagRule) words.push(r.flagRule.text, ...r.flagRule.reasons);
  }
  for (const w of words.filter(Boolean)) assert.doesNotMatch(w, banned, w);
});
