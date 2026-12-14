import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Checker, ago, botListText, inRecordText, recordLine, riskLine, statusOf, kindOf, pickPool, flagRule, percent, perWallet, plainReason, pullFrom, under, sol, sentence, volumeText, replayLine, replayOpen, LINES, STATUS_TEXT, OTHER_HOLDERS, NOT_READ, REPLAY_EXAMPLE } from '../src/check.js';
import { poolRow, walletPattern } from '../src/signals.js';
import { b58encode } from '../src/solana.js';
import { kaplanMeier, rowsFor } from '../src/record.js';
import { migrateV1, firstScanAt } from '../src/migrate.js';

// Replies saved on 6 Dec 2026; each entry's _source says where it came from. Two are built
// from a real reply with one field changed, and say so: Jesus_lp_vault_low and BG_creator_lp_part.
const load = (f) => JSON.parse(fs.readFileSync(new URL(`./fixtures/check/${f}`, import.meta.url), 'utf8'));
const RPC = load('rpc.json').replies;
const CG = load('cg.json').replies;
const RECORD = load('record.json').pools;
const STATS = load('stats.json').summary;
const CREATORS = new Map(load('creators.json').wallets.map((w) => [w.wallet, w.history]));
// Kaplan-Meier over the 94 pools of the 11:46 UTC copy of the record (test/fixtures/record): km_check.py
// printed 'next30 t30:39%/34' for it.
const COPY_1146 = JSON.parse(fs.readFileSync(new URL('./fixtures/record/copy-1146.json', import.meta.url), 'utf8'));
const KM_1146 = (() => {
  const ctx = { firstScanAt: firstScanAt(COPY_1146.pools) };
  return kaplanMeier(rowsFor(COPY_1146.pools.map((p) => migrateV1(p, ctx)), Date.parse(COPY_1146.now)));
})();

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
const CREATOR_FLY = '6aMnSkHLSZoSY3XbFaPJDro9NjeZTo1mTHLuLK8s5cAi';
const CREATOR_VAULT = '8m2qGsXqUE9QC6MqfXUGjA4GASTqniWyKHTBR9SzjNit';
const SIG_FLY = '3mZZ1bniPX9bmJEMzUah8bC31wnZuHRYeDJ5cy35nRX3HocVG8WKPnbQoLSHUeSYBNTZpxLKuQpbngUv3hxZGGUF';
const PULL_READ = (name) => [`${name}_lp_sigs`, `${name}_tx1`, `${name}_tx2`];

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

const RECORD_LINE = 'Since 6 Dec 04:52 UTC, half of the 90 spotted pools were pulled within 32 min of being spotted.';

test('one_wallet: a mint outside the record costs 1 credit and is read on Solana', async () => {
  const { checker, calls } = setup({ rpc: ['BG_mint_info', 'BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_token_pools'], now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(MINT_BG, '203.0.113.7'));
  assert.deepEqual(r.attribution, { text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
  assert.equal(r.mode, 'live');
  assert.equal(r.kind, 'mint');
  assert.equal(r.status, 'one_wallet');
  assert.equal(r.statusText, 'Its creator holds the pool shares');
  assert.equal(r.sentence, 'The wallet that made this pool holds 100% of its pool shares and can withdraw all the money in it at any time.');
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
  assert.equal(r.flagRule.text, 'Busy now: 25 times the money in the pool traded in 40 minutes; 1,955 wallets bought, 15 sold.');
  assert.deepEqual(texts(r), [
    'Made by the wallet 9rce…oHbi.',
    'The wallet that made the pool holds 100% of the pool shares.',
    'SOL in the pool: 941.1 SOL.',
    'Made 13:50 UTC, 40 minutes ago.',
    'Volume so far: $2.81M.',
    '1,955 wallets bought and 15 sold so far.',
    'Its creator made 1 pool on PumpSwap, the exchange. It is not pulled.',
    "Its creator made none of the board's 90 pools.",
  ]);
  assert.deepEqual(r.facts.map((f) => f.source), ['Solana', 'Solana', 'Solana', 'Coingecko API', 'Coingecko API', 'Coingecko API', 'Solana', 'Record']);
  assert.ok(r.facts.every((f) => Number.isFinite(f.at)));
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE, LINES.study] });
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
  const { checker, calls } = setup({ rpc: ['BG_lp_vault', 'BG_creator_lp'], pools: record(POOL_BG), now: T('2026-12-06T14:31:08Z'), recordKm: () => KM_1146 });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.equal(r.kind, 'pool');
  assert.equal(r.status, 'one_wallet');
  assert.equal(r.credits, 0);
  assert.equal(r.flagRule.text, "Busy by the API's figures at the app's last look (14:14 UTC): 15 times the money in the pool traded in 23 minutes; 1,147 wallets bought, 14 sold.");
  assert.deepEqual(r.inRecord, { flaggedAt: T('2026-12-06T13:59:04.953Z'), status: 'trading', pull: null, counted: true });
  assert.ok(texts(r).includes("Its creator made 1 of the board's 90 pools. It is not pulled."));
  assert.ok(texts(r).includes('Spotted 13:59 UTC, 32 minutes ago: 5.4 times the money in the pool traded in 8 minutes; 414 wallets bought, 14 sold.'));
  // 32 min after its flag: the rate at its own minutes, not at the 30-minute row.
  assert.deepEqual(r.box, {
    kind: 'flagged',
    lines: [RECORD_LINE, 'Of the 32 spotted pools still trading 32 min after being spotted, 35% were pulled in the next 30 min. An average, not a forecast.', LINES.study],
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
  assert.equal(r.statusText, 'Its creator holds some pool shares');
  assert.equal(r.sentence, 'The wallet that made this pool holds 40% of its pool shares. Who holds the rest was not read.');
  assert.equal(r.pool.creatorLpShare, 0.4);
  assert.equal(r.credits, 1);
  assert.deepEqual(calls.cg, [['pools', [POOL_BG]]]);
  assert.deepEqual(calls.rpc.map((c) => [c.method, c.params.at(-1).encoding]), [
    ['getAccountInfo', 'jsonParsed'], ['getMultipleAccounts', 'jsonParsed'], ['getTokenAccountsByOwner', 'jsonParsed'],
  ]);
});

test('pulled: a pool outside the record, its creator made only this pool, with the pull read on Solana', async () => {
  const { checker, calls } = setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault', ...PULL_READ('FLY')], cg: ['FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') });
  const r = keep(await checker.check(POOL_FLY, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.statusText, 'Pulled');
  assert.equal(r.sentence, 'Pulled at 14:06:57 UTC by the wallet that made the pool: 852 SOL out in one transaction.');
  assert.deepEqual(r.pull, { at: T('2026-12-06T14:06:57Z'), sig: SIG_FLY, signers: [CREATOR_FLY], byCreator: true, solOut: 851.95046365, shape: 'withdraw', source: 'Solana' });
  assert.ok(texts(r).includes('Pull transaction 3mZZ…GGUF, signed by 6aMn…5cAi.'));
  assert.equal(r.pool.lpSupply, 0);
  assert.equal(r.flagRule.met, false);
  assert.equal(r.flagRule.text, 'Not busy now: the money in the pool is $0, under $20k.');
  assert.ok(texts(r).includes('Volume so far: $3.29M.'));
  assert.ok(texts(r).includes('Its creator made 1 pool on PumpSwap, the exchange. It was pulled.'));
  // The one withdrawn pool is this one, so there is no repeat-creator line.
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
  // lp_supply of 100 in the pool account: no LP holder read. The LP mint has 2 transactions, both read: the
  // one before the pull is the creation add, so the pull took the LP in one transaction.
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo', 'getMultipleAccounts', 'getSignaturesForAddress', 'getTransaction', 'getTransaction']);
  assert.deepEqual(calls.rpc[2].params[1], { limit: 20, commitment: 'confirmed' });
  assert.deepEqual(calls.rpc[3].params[1], { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' });
  assert.ok(calls.rpc.every((c) => c.lane === 'check'));
});

test('pulled: the pull read fails or finds no remove, and the answer says so', async () => {
  const down = keep(await setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault', 'FLY_lp_sigs'], cg: ['FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') }).checker.check(POOL_FLY, 'a'));
  assert.equal(down.status, 'pulled');
  assert.equal(down.sentence, 'The money in the pool was withdrawn: no pool shares are left and the pool holds under 0.01 SOL.');
  assert.equal(down.pull, null);
  assert.ok(texts(down).includes('Pull transaction: not available.'));
  // Only the pool's creation among the transactions read (the pull left out of the signatures).
  const sigs = structuredClone(RPC.find((x) => x.name === 'FLY_lp_sigs'));
  sigs.name = 'FLY_lp_sigs_creation_only';
  sigs.result = sigs.result.slice(1);
  RPC.push(sigs);
  const none = keep(await setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault', 'FLY_lp_sigs_creation_only', 'FLY_tx2'], cg: ['FLY_pool_multi'], now: T('2026-12-06T14:31:55Z') }).checker.check(POOL_FLY, 'a'));
  assert.equal(none.pull, null);
  assert.ok(texts(none).includes('No money taken out in the 3 latest pool share transactions.'));
});

test('pulled: a pool outside the record whose creator withdrew pools before', async () => {
  const { checker } = setup({ rpc: ['G20_pool_info', 'G20_lp_vault'], cg: ['G20_pool_multi'], now: T('2026-12-06T14:33:11Z') });
  const r = keep(await checker.check(POOL_G20, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.flagRule.text, 'Not busy now: the money in the pool is $0, under $20k; no bot-like pattern: 2,110 wallets bought and 107 sold, 2 trades per wallet.');
  assert.ok(texts(r).includes('Its creator made 27 pools on PumpSwap, the exchange. All 27 were pulled.'));
  assert.deepEqual(r.box, { kind: 'creator_history', lines: [LINES.repeatCreators] });
  assert.deepEqual(r.token, { mint: 'CAZqLKTnc3hfDoAqDCS98ZiS5yhUjxs9o9G1hMYZ9jBS', symbol: 'G20USA', name: 'Miami G20 / Trump Doral Summit' });
});

test('pulled: a pool in the record, with the signer read on Solana', async () => {
  const { checker, calls } = setup({ rpc: ['QAURA_lp_vault'], pools: RECORD, now: T('2026-12-06T14:31:57Z') });
  const r = keep(await checker.check(POOL_QAURA, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, 'Pulled at 11:02:02 UTC by the wallet that made the pool: 1,129 SOL out in one transaction, 24 min after it was spotted.');
  assert.equal(r.inRecord.pull.byCreator, true);
  assert.equal(r.credits, 0);
  // Already pulled: the box keeps the record line and drops the next-30 rate and the holder line.
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE] });
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts']);
});

test('pulled: a v1 pull in the record, not read on Solana, gives its time as the API\'s and claims no signer', async () => {
  const { checker } = setup({ rpc: ['G20_lp_vault'], pools: RECORD, now: T('2026-12-06T14:33:11Z') });
  const r = keep(await checker.check(POOL_G20, 'a'));
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, "The money in the pool was withdrawn: no pool shares are left. The Coingecko API's list of money put in and taken out shows a withdrawal at 14:09:36 UTC, 11 min after it was spotted (found before the app's 10 s watch started, not read on Solana).");
  assert.deepEqual([r.pull.byCreator, r.pull.source], [null, 'Coingecko API']);
  assert.ok(texts(r).includes("Its creator made 8 of the board's 90 pools. All 8 were pulled."));
});

test('pulled: Solana shows the pull before the record does, and the check reads it', async () => {
  // No LP tokens in supply and the record has no pull: the pool account's lp_supply (100) says withdrawn.
  const { checker, calls } = setup({ rpc: ['VAULT_lp_vault', 'VAULT_creator_lp', 'VAULT_pool_info', ...PULL_READ('VAULT')], pools: RECORD, now: T('2026-12-06T14:32:47Z') });
  const r = keep(await checker.check(POOL_VAULT, 'a'));
  assert.equal(r.inRecord.status, 'trading');
  assert.equal(r.status, 'pulled');
  assert.equal(r.sentence, `Pulled at 14:22:43 UTC by the wallet that made the pool: ${r.pull.solOut.toFixed(1).replace(/\.0$/, '')} SOL out in one transaction, 64 min after it was spotted.`);
  assert.deepEqual([r.pull.signers, r.pull.byCreator, r.pull.source], [[CREATOR_VAULT], true, 'Solana']);
  assert.deepEqual(r.box, { kind: 'flagged', lines: [RECORD_LINE] });
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts', 'getTokenAccountsByOwner', 'getAccountInfo', 'getSignaturesForAddress', 'getTransaction', 'getTransaction']);
  // Without the pool account it cannot tell a withdrawal from a burn: no LP tokens, nothing more.
  const blind = setup({ rpc: ['VAULT_lp_vault', 'VAULT_creator_lp'], pools: RECORD, now: T('2026-12-06T14:32:47Z') });
  const b = keep(await blind.checker.check(POOL_VAULT, 'a'));
  assert.deepEqual([b.status, b.statusText, b.pull], ['no_lp', 'No pool shares left', null]);
  assert.equal(b.sentence, 'No pool shares are left. The pool account could not be read just now, so a withdrawal cannot be told from a burn of the pool shares.');
  assert.deepEqual(b.box, { kind: 'flagged', lines: [RECORD_LINE] });
});

test('pulled: a v1 pull in the record gets its signer read on Solana, with the record\'s time as the fallback', async () => {
  const { checker, calls } = setup({ rpc: ['G20_lp_vault', ...PULL_READ('G20')], pools: RECORD, now: T('2026-12-06T14:33:11Z') });
  const r = keep(await checker.check(POOL_G20, 'a'));
  assert.equal(r.sentence, 'Pulled at 14:09:36 UTC by the wallet that made the pool: 269.4 SOL out in one transaction, 11 min after it was spotted.');
  assert.deepEqual([r.pull.at, r.pull.byCreator, r.pull.source], [T('2026-12-06T14:09:36Z'), true, 'Solana']);
  assert.equal(r.inRecord.pull.source, 'v1');
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts', 'getSignaturesForAddress', 'getTransaction', 'getTransaction']);
});

test('pulled: a record pool already withdrawn when flagged gets its pull read, removes before the flag included (FLY)', async () => {
  // FLY as the record keeps a pool seen empty at its flag (14:31), with v1's pull time and no signer.
  const fly = {
    pool: POOL_FLY, symbol: 'FLY', baseMint: null, flaggedAt: T('2026-12-06T14:31:00Z'), status: 'pulled', walletMade: true, lpBurned: false, coldStart: false, seenEmpty: true,
    reasons: ['test'], chain: { creator: CREATOR_FLY, canonical: false, lpMint: RPC.find((x) => x.name === 'FLY_lp_sigs').params[0], solVault: '2T1N3EWhmsuHpDCMozhB1VdKbJFmfgdU8xfvja7wGUkc' },
    pull: { at: T('2026-12-06T14:06:57Z'), seenAt: null, sig: SIG_FLY, signers: null, feePayer: null, byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1' },
    liq: [], emptiedAt: null, stoppedAt: null,
  };
  const { checker } = setup({ rpc: ['FLY_lp_vault', ...PULL_READ('FLY')], pools: [...RECORD, fly], now: T('2026-12-06T14:31:55Z') });
  const r = keep(await checker.check(POOL_FLY, 'a'));
  assert.equal(r.sentence, 'Pulled at 14:06:57 UTC by the wallet that made the pool: 852 SOL out in one transaction, 24 min before it was spotted.');
  assert.deepEqual([r.pull.sig, r.pull.byCreator, r.pull.source], [SIG_FLY, true, 'Solana']);
});

test('the check\'s pull read follows the record\'s rule: Quantum AI\'s pull is the 90% withdraw + sell, not the follow-up after it', () => {
  // The LP mint's 3 transactions, newest first, as the check reads them; the LP supply is 0 now.
  const QA = JSON.parse(fs.readFileSync(new URL('./fixtures/chain/quantum-ai.json', import.meta.url), 'utf8'));
  const newestFirst = QA.signatures.map((s) => QA.txs.find((t) => t.transaction.signatures[0] === s.signature));
  const pull = pullFrom(newestFirst, QA.pool, 0);
  assert.deepEqual([pull.sig.slice(0, 8), pull.at, pull.shape, pull.solOut.toFixed(2)], ['4nypN5gP', T('2026-12-06T08:30:34Z'), 'withdraw + sell', '233.27']);
  assert.deepEqual(pull.followUps.map((f) => f.sig.slice(0, 8)), ['3xVn93dw']);
  // With only the two newest read, the pull is still found; a plain withdraw would have no shape then.
  assert.equal(pullFrom(newestFirst.slice(0, 2), QA.pool, 0).sig.slice(0, 8), '4nypN5gP');
  // Anchored on the flag at 07:36:32: the same pull.
  assert.equal(pullFrom(newestFirst, QA.pool, 0, { flaggedAt: QA.pool.flaggedAt }).sig.slice(0, 8), '4nypN5gP');
});

test('lp_burned: a pump.fun token picks its PumpSwap pool, not the curve or Meteora', async () => {
  const { checker, calls } = setup({ rpc: ['QXM_mint_info', 'QXM_pool_info', 'QXM_lp_vault'], cg: ['QXM_token_pools'], now: T('2026-12-06T14:31:35Z') });
  const r = keep(await checker.check(MINT_QXM, 'a'));
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.statusText, 'Pool shares burned');
  assert.equal(r.sentence, 'Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.');
  assert.equal(r.pool.address, POOL_QXM);
  assert.equal(r.pool.walletMade, false);
  assert.deepEqual(r.token, { mint: MINT_QXM, symbol: 'QXM', name: 'Quantum X Money' });
  assert.equal(r.creator, null);
  assert.equal(texts(r)[0], 'Made by pump.fun when the token left its launch page, not by a wallet.');
  assert.ok(texts(r).includes('SOL in the pool: 354 SOL.'));
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
  // No LP holder read and no creator history for a pump.fun pool.
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo', 'getAccountInfo', 'getMultipleAccounts']);
  assert.deepEqual(calls.history, []);
});

test('emptied: a pump.fun pool the record has as emptied, at 1.21 SOL (under 5% of its 174 SOL peak) and (built) at 0.21 SOL', async () => {
  // The record's rule: under 5% of the peak since the flag is empty. The check says what the record says.
  const low = keep(await setup({ rpc: ['Jesus_lp_vault'], pools: RECORD, now: T('2026-12-06T14:28:00Z') }).checker.check(POOL_JESUS, 'a'));
  assert.equal(low.status, 'emptied');
  assert.equal(low.statusText, 'Emptied');
  assert.match(low.sentence, /^Its pool shares are burned and only 1\.2\d SOL is left in the pool: trading took its SOL out\.$/);
  assert.deepEqual(low.inRecord, { flaggedAt: T('2026-12-06T06:05:54.867Z'), status: 'emptied', pull: null, counted: false });
  assert.ok(texts(low).includes('The board leaves this pool out: pump.fun made it and burned its pool shares.'));
  // Flagged on trades per wallet, which the stored API values cannot show again: the liquidity floor alone decides.
  assert.equal(low.flagRule.met, false);
  assert.equal(low.flagRule.text, "Not busy by the API's figures at the app's last look (06:10 UTC): the money in the pool is $1.3k, under $20k; 391 wallets bought and 1,351 sold; the record keeps no trade counts to test for bots.");
  assert.deepEqual(low.box, { kind: 'none', lines: [LINES.noBaseRate] });

  const emptied = keep(await setup({ rpc: ['Jesus_lp_vault_low'], pools: RECORD, now: T('2026-12-06T14:28:00Z') }).checker.check(POOL_JESUS, 'a'));
  assert.equal(emptied.status, 'emptied');
  assert.equal(emptied.statusText, 'Emptied');
  assert.equal(emptied.sentence, 'Its pool shares are burned and only 0.21 SOL is left in the pool: trading took its SOL out.');
  assert.equal(emptied.pool.sol, 0.209003298);

  // With no peak read and the record still trading, 1.21 SOL is over the 0.5 SOL floor: LP burned.
  const jesus = structuredClone(RECORD.find((p) => p.pool === POOL_JESUS));
  Object.assign(jesus, { status: 'trading', emptiedAt: null, chain: { ...jesus.chain, peakSol: null } });
  const pools = [...RECORD.filter((p) => p.pool !== POOL_JESUS), jesus];
  const burned = keep(await setup({ rpc: ['Jesus_lp_vault'], pools, now: T('2026-12-06T14:28:00Z') }).checker.check(POOL_JESUS, 'a'));
  assert.equal(burned.status, 'lp_burned');
  assert.equal(burned.sentence, 'Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.');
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
  // A wallet check leads with its pools on the board, then all its PumpSwap pools.
  assert.equal(fmy.sentence, "This wallet made none of the board's 90 pools.");
  assert.deepEqual(fmy.wallet, { address: WALLET_FMY, made: 559, withdrawn: 558, open: 1, burned: null, unclear: null, readAt: T('2026-12-06T14:32:20.627Z'), pools: [] });
  assert.deepEqual(texts(fmy), ["This wallet made none of the board's 90 pools.", 'In all, it made 559 pools on PumpSwap, the exchange. 558 were pulled.']);
  assert.deepEqual(fmy.facts.map((f) => f.source), ['Record', 'Solana']);
  assert.deepEqual(live.calls.history, [[WALLET_FMY, 'check']]);

  const rec = setup({ pools: RECORD, now: T('2026-12-06T14:32:16Z') });
  const dxx = keep(await rec.checker.check(WALLET_DXX, 'a'));
  assert.equal(dxx.status, 'wallet');
  assert.equal(dxx.wallet.pools.length, 8);
  assert.ok(dxx.wallet.pools.every((p) => p.status === 'pulled' && Number.isFinite(p.pulledAt)));
  // All its pools ended: none is on /api/flags, so no line sends the reader there.
  assert.deepEqual(texts(dxx), ["This wallet made 8 of the board's 90 pools. All 8 were pulled.", 'In all, it made 27 pools on PumpSwap, the exchange. All 27 were pulled.']);
  assert.equal(dxx.sentence, texts(dxx)[0]);
  assert.equal(rec.calls.rpc.length, 0);

  // No account on Solana: no getProgramAccounts for an address that never held anything.
  const none = setup({ rpc: ['fresh_wallet_info'], now: T('2026-12-06T14:32:54Z') });
  const fresh = keep(await none.checker.check(FRESH, 'a'));
  assert.equal(fresh.kind, 'wallet');
  assert.equal(fresh.status, 'wallet');
  assert.equal(fresh.sentence, LINES.noAccount);
  assert.deepEqual(texts(fresh), ['No account on Solana.']);
  // The same keys as a wallet read: burned and unclear null here too.
  assert.deepEqual(fresh.wallet, { address: FRESH, made: null, withdrawn: null, open: null, burned: null, unclear: null, readAt: null, pools: [] });
  assert.deepEqual(none.calls.history, []);
  assert.deepEqual(none.calls.rpc.map((c) => c.method), ['getAccountInfo']);
});

// The 12 Dec replay's busiest wallet: 32 spotted pools here, 31 on the board, which counts only counted() pools.
test('wallet: its pools left out of the board\'s counts are named with the reason, so the two counts agree (built: DXX with 1 to 8 pools spotted late)', async () => {
  const late = (n, why = { coldStart: true }) => RECORD.map((p) => (p.chain?.creator === WALLET_DXX && n-- > 0 ? { ...structuredClone(p), ...why } : p));
  const one = keep(await setup({ pools: late(1), now: T('2026-12-06T14:32:16Z') }).checker.check(WALLET_DXX, 'a'));
  assert.equal(texts(one)[0], "This wallet made 7 of the board's 90 pools. All 7 were pulled. 1 more was spotted late, so the board leaves it out.");
  const three = keep(await setup({ pools: late(3), now: T('2026-12-06T14:32:16Z') }).checker.check(WALLET_DXX, 'a'));
  assert.equal(texts(three)[0], "This wallet made 5 of the board's 90 pools. All 5 were pulled. 3 more were spotted late, so the board leaves them out.");
  const all = keep(await setup({ pools: late(8), now: T('2026-12-06T14:32:16Z') }).checker.check(WALLET_DXX, 'a'));
  assert.equal(texts(all)[0], "This wallet made none of the board's 90 pools. The app spotted 8 pools from it. All 8 were pulled. All 8 were spotted late, so the board leaves them out.");
  // Two reasons: each with its own count.
  const mixed = late(2).map((p, i, a) => (p.coldStart && a.findIndex((x) => x.coldStart) === i ? { ...p, coldStart: false, seenEmpty: true } : p));
  const two = keep(await setup({ pools: mixed, now: T('2026-12-06T14:32:16Z') }).checker.check(WALLET_DXX, 'a'));
  assert.equal(texts(two)[0], "This wallet made 6 of the board's 90 pools. All 6 were pulled. 2 more are left out of the board: 1 was already empty when first seen and 1 was spotted late.");
  // A pool check names the same pools as its creator's.
  const pool = late(1).find((p) => p.chain?.creator === WALLET_DXX && p.coldStart).pool;
  const r = keep(await setup({ pools: late(1), now: T('2026-12-06T14:32:16Z') }).checker.check(pool, 'a'));
  assert.ok(texts(r).includes("Its creator made 7 of the board's 90 pools. All 7 were pulled. 1 more was spotted late, so the board leaves it out."), texts(r).join(' | '));
  assert.ok(texts(r).includes('The board leaves this pool out: it was spotted late.'), texts(r).join(' | '));
  // A pool that is its creator's only one: its own 'The board leaves this pool out' fact says why, once.
  const lone = { pool: 'A', status: 'pulled', walletMade: true, coldStart: true, chain: {} };
  assert.equal(inRecordText([lone], false, 'A'), "Its creator made none of the board's pools.");
  assert.equal(inRecordText([lone], true), "This wallet made none of the board's pools. The app spotted 1 pool from it. It was pulled. It was spotted late, so the board leaves it out.");
  assert.equal(inRecordText([{ ...lone, coldStart: false, status: 'trading', chain: { lpUnsettled: { tries: 1 } } }], true, null, 1905),
    "This wallet made none of the board's 1,905 pools. The app spotted 1 pool from it. It is not pulled. It waits for a read of its pool share history, so the board leaves it out.");
  assert.equal(inRecordText([{ ...lone, coldStart: false, lpBurned: true, status: 'emptied' }, { ...lone, pool: 'B', coldStart: false }], true, null, 1905),
    "This wallet made 1 of the board's 1,905 pools. It was pulled. 1 more has burned pool shares, so the board leaves it out.");
  // The 12 Dec replay's busiest wallet (built: 31 pools on the board and 1 spotted late, all pulled): the
  // number the board shows comes first.
  const busiest = [...Array.from({ length: 31 }, (_, i) => ({ ...lone, pool: `P${i}`, coldStart: false })), lone];
  assert.equal(inRecordText(busiest, true, null, 1905), "This wallet made 31 of the board's 1,905 pools. All 31 were pulled. 1 more was spotted late, so the board leaves it out.");
  assert.equal(inRecordText([{ ...lone, coldStart: false, status: 'trading' }, { ...lone, pool: 'B', coldStart: false, status: 'trading' }], false, 'A', 1905),
    "Its creator made 2 of the board's 1,905 pools. None are pulled.");
});

// /api/flags lists only pools still trading or quiet (src/flags.js): the wallet's line names those, and a
// wallet whose pools all ended gets none.
test('wallet: the list for bots is named only for its pools still trading (built: DXX with 1 and 2 pools trading or quiet)', async () => {
  const open = (n, status = 'trading') => RECORD.map((p) => (p.chain?.creator === WALLET_DXX && n-- > 0 ? { ...structuredClone(p), status, pull: null } : p));
  const one = keep(await setup({ pools: open(1), now: T('2026-12-06T14:32:16Z') }).checker.check(WALLET_DXX, 'a'));
  assert.equal(texts(one).at(-1), 'Its pool still trading is on the list for bots: /api/flags.');
  assert.equal(botListText([{ status: 'trading' }, { status: 'quiet' }, { status: 'pulled' }]), 'Its 2 pools still trading are on the list for bots: /api/flags.');
  assert.equal(botListText([{ status: 'quiet' }], true), 'Its pool still trading when the recording ended is on the list for bots: /api/flags.');
  assert.equal(botListText([{ status: 'pulled' }, { status: 'emptied' }, { status: 'stopped' }]), null);
  assert.equal(botListText([]), null);
});

test('creator history: no "none are pulled" while some pools are unclear (built)', async () => {
  const at = T('2026-12-06T14:32:16Z');
  const history = (h) => () => ({ open: 0, burned: 0, unclearPools: [], readAt: at - 5000, ...h });
  const read = async (h) => texts(keep(await setup({ rpc: ['FmY_wallet_info'], history: history(h), now: at }).checker.check(WALLET_FMY, 'a')))[1];
  assert.equal(await read({ made: 1, withdrawn: 0, unclear: 1 }), 'In all, it made 1 pool on PumpSwap, the exchange. 1 has no pool shares left and some were burned; whether it was pulled is not known yet.');
  assert.equal(await read({ made: 3, withdrawn: 0, open: 1, unclear: 2 }), 'In all, it made 3 pools on PumpSwap, the exchange. 2 have no pool shares left and some were burned; whether they were pulled is not known yet.');
  assert.equal(await read({ made: 3, withdrawn: 0, open: 3, unclear: 0 }), 'In all, it made 3 pools on PumpSwap, the exchange. None are pulled.');
  assert.equal(await read({ made: 1, withdrawn: 0, open: 1, unclear: 0 }), 'In all, it made 1 pool on PumpSwap, the exchange. It is not pulled.');
  assert.equal(await read({ made: 0, withdrawn: 0, open: 0, unclear: 0 }), 'In all, it made no pools on PumpSwap, the exchange.');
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
  assert.equal(fly.flagRule.text, 'Not known now: no Coingecko API figures.');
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
  // retry-after: the oldest of the 20 checks (20 s ago) leaves the 10-minute window in 580 s.
  assert.deepEqual(await checker.check(WALLET_FMY, '203.0.113.7'), { error: 'rate_limited', message: LINES.tooMany, retryAfter: 580 });
  assert.equal((await checker.check(WALLET_FMY, '198.51.100.2')).status, 'wallet');
  clock.t = T('2026-12-06T14:42:12Z'); // the first two checks are now older than 10 minutes
  assert.equal((await checker.check(WALLET_FMY, '203.0.113.7')).status, 'wallet');
});

test('cache: one answer per address for 60 s, shared by checks running at once', async () => {
  const { checker, calls, clock } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') });
  const [a, b] = await Promise.all([checker.check(POOL_BG, 'x'), checker.check(POOL_BG, 'y')]);
  // The second shares the first one's reads, in its own copy, and costs nothing.
  assert.equal(a.credits, 1);
  assert.equal(b.credits, 0);
  assert.notEqual(a, b);
  assert.deepEqual({ ...b, credits: 1 }, a);
  b.facts.push({ text: 'changed by a caller' });
  clock.t += 59_000;
  const hit = await checker.check(POOL_BG, 'x');
  assert.deepEqual({ ...hit, credits: 1 }, a);
  assert.equal(hit.credits, 0);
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
  // The clock stopped at the end of the recording, not on the reader's day: every time has its day.
  assert.equal(pulled.sentence, 'Pulled at 6 Dec 11:02:02 UTC by the wallet that made the pool: 1,129 SOL out in one transaction, 24 min after it was spotted.');
  const burned = keep(await checker.check(MINT_QXM, 'r'));
  assert.equal(burned.kind, 'mint');
  assert.equal(burned.status, 'lp_burned');
  const trading = keep(await checker.check(POOL_BG, 'r'));
  // Still trading at the end of the recording: no status (nothing is read on Solana), but not 'Not available'.
  assert.equal(trading.status, null);
  assert.equal(trading.statusText, 'Trading when the recording ended');
  assert.equal(trading.sentence, 'Still trading at 6 Dec 14:21 UTC, when the recording ends. Who holds its pool shares is not in the recording.');
  assert.equal(trading.flagRule.met, true);
  // No 'minutes ago' counted from a clock that stopped: a reader days later would take it for live.
  assert.equal(trading.flagRule.text, "Busy by the API's figures at the app's last look (6 Dec 14:14 UTC): 15 times the money in the pool traded in 23 minutes; 1,147 wallets bought, 14 sold.");
  assert.ok(texts(trading).includes('Made 6 Dec 13:50 UTC.'));
  assert.ok(texts(trading).includes('Spotted 6 Dec 13:59 UTC: 5.4 times the money in the pool traded in 8 minutes; 414 wallets bought, 14 sold.'));
  assert.ok(!texts(trading).some((t) => /\bago\b/.test(t)), texts(trading).join(' | '));
  const wallet = keep(await checker.check(WALLET_DXX, 'r'));
  assert.equal(wallet.status, 'wallet');
  const unknown = keep(await checker.check(WALLET_FMY, 'r'));
  assert.equal(unknown.status, 'not_supported');
  assert.equal(unknown.kind, null);
  // This record has no example pool to offer, so the line names none.
  assert.equal(unknown.sentence, `Not in this replay. It checks only the ${RECORD.length} pools in the recording, their tokens and their creators. A live check of any address needs your own Coingecko API key: see Run it in the README.`);
  assert.deepEqual(unknown.notes, [unknown.sentence]);
  assert.equal(unknown.example, null);
  for (const r of [pulled, burned, trading, wallet, unknown]) {
    assert.equal(r.mode, 'replay');
    assert.equal(r.credits, 0);
  }
  assert.equal(calls.rpc.length, 0);
  assert.equal(calls.cg.length, 0);
});

test('replay: a fact that needs a read now says "Not read in replay", with no read time (built: BG with a watch read 4 s before the end)', async () => {
  const bg = structuredClone(record(POOL_BG)[0]);
  bg.chain.lpSupplyNow = 26457513110545;
  bg.chain.solNow = 941.088923447;
  bg.chain.solAt = T('2026-12-06T14:21:30Z');
  const { checker, calls } = setup({ pools: [bg], now: T('2026-12-06T14:21:34Z'), mode: 'replay' });
  const r = keep(await checker.check(POOL_BG, 'r'));
  assert.equal(r.status, null);
  assert.equal(r.statusText, 'Trading when the recording ended');
  assert.equal(r.sentence, replayOpen('trading', T('2026-12-06T14:21:34Z')).sentence);
  const fact = (text) => r.facts.find((f) => f.text === text);
  // The creator's LP balance is not in the record, and a replay reads nothing on Solana.
  assert.deepEqual(fact('Who holds the pool shares: not available.'), { text: 'Who holds the pool shares: not available.', source: NOT_READ, at: null });
  assert.deepEqual(fact('SOL in the pool: 941.1 SOL.'), { text: 'SOL in the pool: 941.1 SOL.', source: 'Record', at: T('2026-12-06T14:21:30Z') });
  const rest = r.facts.filter((f) => f.source !== NOT_READ);
  assert.equal(rest.length, r.facts.length - 1);
  assert.ok(rest.every((f) => ['Solana', 'Coingecko API', 'Record'].includes(f.source) && Number.isFinite(f.at)));
  assert.equal(calls.rpc.length, 0);
  // Live, the same failed read keeps its Solana tag and time.
  const live = keep(await setup({ rpc: ['BG_pool_info', 'BG_lp_vault'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') }).checker.check(POOL_BG, 'e'));
  const held = live.facts.find((f) => f.text === 'Who holds the pool shares: not available.');
  assert.equal(held.source, 'Solana');
  assert.ok(Number.isFinite(held.at));
});

test('replay: an address outside the recording gets the scope, a pulled pool to try and what a live check needs (built: QAURA under the example pool\'s address and symbol)', async () => {
  const example = { ...structuredClone(record(POOL_QAURA)[0]), pool: REPLAY_EXAMPLE, symbol: 'Adamtoshi' };
  const { checker, calls } = setup({ pools: [...RECORD, example], now: T('2026-12-06T14:21:34Z'), mode: 'replay' });
  const r = keep(await checker.check(WALLET_FMY, 'r'));
  assert.equal(r.status, 'not_supported');
  assert.equal(r.sentence, `Not in this replay. It checks only the ${RECORD.length + 1} pools in the recording, their tokens and their creators. Try a pulled one: Adamtoshi. A live check of any address needs your own Coingecko API key: see Run it in the README.`);
  assert.deepEqual(r.example, { address: REPLAY_EXAMPLE, symbol: 'Adamtoshi' });
  assert.equal(calls.rpc.length + calls.cg.length, 0);
  // The example itself is checked like any recorded pool.
  assert.equal(keep(await checker.check(REPLAY_EXAMPLE, 'r')).status, 'pulled');
  // Thousands grouped; a pool with no symbol goes by its short address.
  assert.equal(replayLine(2034, { address: REPLAY_EXAMPLE, symbol: null }),
    'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their creators. Try a pulled one: gccD…S8aS. A live check of any address needs your own Coingecko API key: see Run it in the README.');
});

test('replay: a pool the record still followed at the end says so, with the end time; other pools get no such text', () => {
  const end = T('2026-12-12T14:36:40.947Z');
  assert.deepEqual(replayOpen('trading', end), {
    statusText: 'Trading when the recording ended',
    sentence: 'Still trading at 12 Dec 14:36 UTC, when the recording ends. Who holds its pool shares is not in the recording.',
  });
  assert.deepEqual(replayOpen('quiet', end), {
    statusText: 'Quiet when the recording ended',
    sentence: 'Still followed at 12 Dec 14:36 UTC, when the recording ends, with no trade for an hour. Who holds its pool shares is not in the recording.',
  });
  for (const s of ['pulled', 'emptied', 'stopped', undefined]) assert.equal(replayOpen(s, end), null, s);
});

test('volume line: no rate a day for a pool under 1 h old at the read, where the rule counts it as 1 h old (built: Adamtoshi\'s API read of 7 Dec 03:05 UTC, rounded)', () => {
  const made = T('2026-12-07T02:33:38Z');
  const row = { vol: { h24: 1_810_000, h1: 1_810_000 }, reserveUsd: 157_000, createdAt: made };
  // 32 min old: the flag line gives 'traded 12 times its liquidity in 32 minutes'; 12 x 24 would not be its rate a day.
  assert.equal(volumeText(row, made + 32 * 60_000), 'Volume so far: $1.81M.');
  // From 1 h on the rate scales the volume to a day: 11.53 x 24 / 2 = 138.
  assert.equal(volumeText(row, made + 2 * 3_600_000), 'Volume so far: $1.81M, 138 times the money in the pool a day.');
  assert.equal(volumeText(row, made + 30 * 3_600_000), 'Volume in 24 hours: $1.81M, 12 times the money in the pool a day.');
  // No creation time: the 24 h volume over the liquidity, as before.
  assert.equal(volumeText({ ...row, createdAt: null }, made), 'Volume in 24 hours: $1.81M, 12 times the money in the pool a day.');
});

test('per-IP limit: none in replay (perIp Infinity), and no window is kept', async () => {
  const { checker } = setup({ pools: RECORD, now: T('2026-12-06T14:21:34Z'), mode: 'replay', perIp: Infinity });
  for (let i = 0; i < 25; i++) {
    const r = await checker.check(i % 2 ? POOL_QAURA : WALLET_DXX, '203.0.113.7');
    assert.equal(r.error, undefined, `check ${i + 1}`);
    assert.equal(r.status, i % 2 ? 'pulled' : 'wallet');
  }
  assert.equal(checker.hits.size, 0);
});

test('errors: failed reads become "not available", never a thrown error', async () => {
  // Every RPC call fails, and so does the creator lookup.
  const down = keep(await setup({ pools: record(POOL_BG), now: T('2026-12-06T14:31:08Z'), history: () => null }).checker.check(POOL_BG, 'e'));
  assert.equal(down.status, null);
  assert.equal(down.statusText, 'Not available');
  assert.equal(down.sentence, LINES.solanaDown);
  assert.ok(texts(down).includes('Pool shares left: not available.'));
  assert.ok(texts(down).includes('SOL in the pool: not available.'));
  assert.ok(texts(down).includes('Pools made by its creator: not available.'));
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
  assert.ok(texts(holders).includes('Who holds the pool shares: not available.'));
  // The API fails: the chain part still answers.
  const api = keep(await setup({ rpc: ['FLY_pool_info', 'FLY_lp_vault'], now: T('2026-12-06T14:31:55Z') }).checker.check(POOL_FLY, 'e'));
  assert.equal(api.status, 'pulled');
  assert.equal(api.flagRule.text, 'Not known now: no Coingecko API figures.');
  assert.ok(texts(api).includes('Coingecko API figures: not available.'));
  const mint = keep(await setup({ rpc: ['BG_mint_info'], now: T('2026-12-06T14:31:08Z') }).checker.check(MINT_BG, 'e'));
  assert.equal(mint.status, null);
  assert.equal(mint.sentence, LINES.apiDown);
  // The creator history throws.
  const boom = () => { throw new Error('getProgramAccounts 429'); };
  const hist = keep(await setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z'), history: boom }).checker.check(WALLET_FMY, 'e'));
  assert.deepEqual([hist.sentence, ...texts(hist)], ["This wallet made none of the board's 90 pools.", "This wallet made none of the board's 90 pools.", 'Pools made by this wallet: not available.']);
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
    // A wallet pool with no LP tokens: withdrawn or burnt (src/lpstate.js) decides, never the SOL alone.
    [{ ...W, lpSupply: 0, sol: 0.000000001 }, 'no_lp'],
    [{ ...W, lpSupply: 0, sol: null }, 'no_lp'],
    [{ ...W, lpSupply: 0, sol: 941.088923447 }, 'no_lp'],
    [{ ...W, lpSupply: 0, sol: 0.000000001, withdrawn: true }, 'pulled'],
    [{ ...W, lpSupply: 0, sol: 2.5, withdrawn: true }, 'pulled'], // pool lp_supply at the locked 100: withdrawn, whatever came in since
    [{ ...W, lpSupply: 0, sol: 941.088923447, withdrawn: false }, 'lp_burned'], // LP burned by a wallet, SOL still in
    [{ ...W, lpSupply: 0, sol: 0.1, withdrawn: false }, 'lp_burned'], // LP burned; nothing read shows it held more SOL
    [{ ...W, lpSupply: 0, sol: 0.1, withdrawn: false, heldSol: 12 }, 'emptied'], // LP burned, then the SOL left
    [{ ...W, lpSupply: 0, sol: null, withdrawn: false }, 'lp_burned'],
    [{ ...W, lpSupply: 0, sol: null, recorded: 'pulled' }, 'pulled'],
    [{ ...W, lpSupply: 0, sol: 5, recorded: 'pulled' }, 'no_lp'],
    [{ ...P, lpSupply: 0, sol: 354.02951699 }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: null }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: 0.209003298 }, 'emptied'],
    [{ ...W, lpSupply: 26457513110545, sol: 0.209003298, creatorShare: 1 }, 'emptied'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 1 }, 'one_wallet'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 0.9 }, 'one_wallet'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: 0.4 }, 'creator_part'],
    [{ ...W, lpSupply: 26457513110545, sol: 941.088923447, creatorShare: null }, null],
    [{ ...W, lpSupply: null, sol: null, creatorShare: null }, null],
    // A record pool is empty under 5% of its peak since the flag, as the record counts it. GTAVI on 7 Dec:
    // pump.fun, LP supply 0, 2.37 SOL left of a 184.12 SOL peak.
    [{ ...P, lpSupply: 0, sol: 2.37, peakSol: 184.12 }, 'emptied'],
    [{ ...P, lpSupply: 0, sol: 9.3, peakSol: 184.12 }, 'lp_burned'], // over 5% of the peak
    [{ ...W, lpSupply: 0, sol: 2.5, peakSol: 184.12, withdrawn: true }, 'pulled'],
    [{ ...W, lpSupply: 0, sol: 2.5, peakSol: 184.12, withdrawn: false }, 'emptied'],
    [{ ...W, lpSupply: 0, sol: 9.3, peakSol: 184.12, withdrawn: false }, 'lp_burned'],
    [{ ...W, lpSupply: 26457513110545, sol: 30, creatorShare: 1, peakSol: 941.088923447 }, 'emptied'],
    // SOL not read now (a replay): the record's ended status stands; a read that contradicts it wins.
    [{ ...P, lpSupply: null, sol: null, recorded: 'emptied' }, 'emptied'],
    [{ ...P, lpSupply: 0, sol: null, recorded: 'emptied' }, 'emptied'],
    [{ ...W, lpSupply: null, sol: null, recorded: 'pulled' }, 'pulled'],
    [{ ...P, lpSupply: 0, sol: 100, peakSol: 174.16, recorded: 'emptied' }, 'lp_burned'],
    [{ ...P, lpSupply: 0, sol: null, recorded: 'lp_burned' }, 'lp_burned'],
  ];
  for (const [input, want] of rows) assert.equal(statusOf(input), want, JSON.stringify(input));
});

test('wording: a value just under a floor, SOL amounts, times from the flag and the emptied sentence under 0.01 SOL', () => {
  // The short forms of $19,962 and $20,000 are both '$20k': the reason gives whole dollars instead.
  assert.equal(under(19962.41, 20000), '$19,962 is under $20,000');
  assert.equal(under(19999.99, 20000), '$19,999 is under $20,000');
  assert.equal(under(1300, 20000), '$1.3k is under $20k');
  assert.equal(under(149_600, 150_000), '$149,600 is under $150,000');
  assert.equal(under(0, 20000), '$0 is under $20k');
  // Rounded at the precision shown: no '1000 SOL' or '10.00 SOL'.
  assert.deepEqual([999.94, 999.97, 1000, 9.994, 9.996, 0.004, 0].map(sol), ['999.9 SOL', '1,000 SOL', '1,000 SOL', '9.99 SOL', '10 SOL', 'under 0.01 SOL', '0 SOL']);
  const s = { now: T('2026-12-06T14:28:00Z'), record: null };
  // A v1 pull 579 min before the flag: in hours from 90 min on, and no signer or SOL claimed.
  const v1 = { ...s, supply: null, record: { flaggedAt: T('2026-12-06T04:52:31Z') }, pull: { at: T('2026-12-05T19:13:07Z'), source: 'Coingecko API', byCreator: null, solOut: 12 } };
  assert.equal(sentence('pulled', v1), "The record has this pool as pulled. The Coingecko API's list of money put in and taken out shows a withdrawal at 5 Dec 19:13:07 UTC, 9.7 hours before it was spotted (found before the app's 10 s watch started, not read on Solana).");
  assert.equal(sentence('emptied', { ...s, sol: 0.004, canonical: false, supply: 1e12 }), 'Under 0.01 SOL is left in the pool, and not all its pool shares were withdrawn.');
  assert.equal(sentence('emptied', { ...s, sol: 0.21, canonical: false, supply: 1e12 }), 'Only 0.21 SOL is left in the pool, and not all its pool shares were withdrawn.');
  assert.equal(sentence('emptied', { ...s, sol: 0.004, canonical: true, supply: 0 }), 'Its pool shares are burned and under 0.01 SOL is left in the pool: trading took its SOL out.');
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
  assert.deepEqual(met.reasons, ['25 times the money in the pool traded in 40 minutes', '1,955 wallets bought, 15 sold']);
  // Five hours later the same row is past the young-pool floor of $30k but still over $150k: still met.
  assert.equal(flagRule(row, at + 5 * 3_600_000, at).met, true);
  // Over 72 hours old: not met.
  assert.equal(flagRule(row, T('2026-12-10T14:00:00Z'), at).text, 'Not busy now: made 96 hours ago, over the 72 hours the app looks at.');
  assert.equal(flagRule(null, at, at).text, 'Not known now: no Coingecko API figures.');
  // Stored values name the app's last look; a record pool with none says so (built).
  assert.equal(flagRule(row, at, at + 3_600_000, true).text, "Busy by the API's figures at the app's last look (14:31 UTC): 25 times the money in the pool traded in 40 minutes; 1,955 wallets bought, 15 sold.");
  assert.equal(flagRule(null, at, at, true).text, "Not known at the app's last look: the record has no Coingecko API figures for it.");
  // Too little traded (built: the volume cut): 'so far' under a day old, 'in 24 hours' after.
  const thin = { ...row, vol: { ...row.vol, h24: 20_000 } };
  assert.match(flagRule(thin, at, at).text, /^Not busy now: \$20k traded so far, under \$30k; /);
  assert.match(flagRule(thin, at + 30 * 3_600_000, at).text, /^Not busy now: \$20k traded in 24 hours, under \$150k; /);
  // The API's and the record's reasons in plain words; others unchanged.
  assert.deepEqual(['traded 4.5 times its liquidity in 12 minutes', 'traded 12 times its liquidity in the last day', 'traded 6.8 times its size in 16 minutes', '716 wallets bought, 28 sold', '51 trades per wallet'].map(plainReason), [
    '4.5 times the money in the pool traded in 12 minutes', '12 times the money in the pool traded in the last day', '6.8 times the money in the pool traded in 16 minutes', '716 wallets bought, 28 sold', '51 trades per wallet',
  ]);
});

test('trades per wallet: rounded first, then "trade" or "trades" (1.33 on MONERO\'s saved row, 1.54 on G20USA\'s)', () => {
  const rowOf = (name, prefix) => {
    const res = CG.find((c) => c.name === name).reply;
    return poolRow(res.data.find((d) => d.attributes.address.startsWith(prefix)), new Map(res.included.map((i) => [i.id, i.attributes])));
  };
  const monero = walletPattern(rowOf('WSOL_token_pools', 'HWwd82pM')).tradesPerWallet;
  assert.ok(monero > 1.3 && monero < 1.35);
  assert.equal(perWallet(monero), '1 trade per wallet');
  assert.equal(perWallet(walletPattern(rowOf('G20_pool_multi', '25ASAveC')).tradesPerWallet), '2 trades per wallet');
});

test('flag rule: stored values without trade counts give "not known", not "not met", for a pool flagged on trades per wallet', async () => {
  const { checker } = setup({ rpc: ['Orion_lp_vault', 'Orion_creator_lp'], pools: record(POOL_ORION), now: T('2026-12-06T15:06:12Z') });
  const r = keep(await checker.check(POOL_ORION, 'a'));
  assert.equal(r.status, 'one_wallet');
  assert.ok(texts(r).includes('Spotted 14:49 UTC, 17 minutes ago: 9.9 times the money in the pool traded in 16 minutes; 51 trades per wallet.'));
  // The live API row read at 15:07 UTC had 107 trades per wallet, so the rule was met then.
  assert.equal(r.flagRule.met, null);
  assert.equal(r.flagRule.text, "Not known at the app's last look (14:54 UTC): 159 wallets bought and 155 sold; the record keeps no trade counts to test for bots.");
  assert.equal(r.box.kind, 'flagged');
});

test('WSOL: the wrapped SOL mint is not answered with another token\'s pool', async () => {
  const reply = CG.find((c) => c.name === 'WSOL_token_pools').reply;
  assert.equal(pickPool(reply, WSOL), null);
  const { checker, calls } = setup({ rpc: ['WSOL_mint_info'], cg: ['WSOL_token_pools'], now: T('2026-12-06T15:08:20Z') });
  const r = keep(await checker.check(WSOL, 'a'));
  assert.equal(r.kind, 'mint');
  assert.equal(r.status, 'no_pool');
  // No pool, but the reply names the token.
  assert.deepEqual(r.token, { mint: WSOL, symbol: 'SOL', name: 'Wrapped SOL' });
  assert.equal(r.pool, null);
  assert.equal(r.credits, 1);
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo']);
});

test('per-IP limit: one IPv6 /64 is one client, and IPv4-mapped IPv6 is its IPv4 address', async () => {
  const { checker } = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z') });
  for (let i = 1; i <= 20; i++) assert.equal((await checker.check(WALLET_FMY, `2001:db8:1:2::${i.toString(16)}`)).status, 'wallet');
  assert.deepEqual(await checker.check(WALLET_FMY, '2001:0db8:0001:0002:ffff:ffff:ffff:fffe'), { error: 'rate_limited', message: LINES.tooMany, retryAfter: 600 });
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
  assert.equal(r.sentence, 'The money in the pool was withdrawn: no pool shares are left and the pool holds 2.50 SOL.');
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('lp_burned: a wallet-made pool with its LP burned gets no pull lines in the box (built: LP supply 0)', async () => {
  // The record has the burn (the tracker read the LP history from creation at adoption): no further read.
  const burnt = record(POOL_BG).map((p) => ({ ...p, lpBurned: true, chain: { ...p.chain, historyFrom: 'creation' } }));
  const { checker, calls } = setup({ rpc: ['BG_lp_vault_burned'], pools: burnt, now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getMultipleAccounts', 'getTokenAccountsByOwner']);
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.sentence, 'Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.');
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('lp_burned: a wallet record marked LP burned without its history from creation (the rule before lpstate.js) is read again (built)', async () => {
  const burnt = record(POOL_BG).map((p) => ({ ...p, lpBurned: true }));
  const { checker, calls } = setup({ rpc: ['BG_lp_vault_burned'], pools: burnt, now: T('2026-12-06T14:31:08Z') });
  await checker.check(POOL_BG, 'a');
  // The record's burn is not taken: the pool account is read for its lp_supply.
  assert.ok(calls.rpc.some((c) => c.method === 'getAccountInfo'), calls.rpc.map((c) => c.method).join());
});

test('lp_burned: a pump.fun pool with LP tokens in supply does not say no one can withdraw (built: 1 LP token)', async () => {
  const { checker } = setup({ rpc: ['QXM_mint_info', 'QXM_pool_info', 'QXM_lp_vault_deposit'], cg: ['QXM_token_pools'], now: T('2026-12-06T14:31:35Z') });
  const r = keep(await checker.check(MINT_QXM, 'a'));
  assert.equal(r.status, 'lp_burned');
  assert.equal(r.pool.lpSupply, 1_000_000_000);
  assert.ok(texts(r).includes('Pool shares left: some. Who holds them was not read.'));
  assert.equal(r.sentence, 'pump.fun burned its pool shares, but money was put in since and some new pool shares are held: their holders can withdraw their part. Trading can still empty the pool.');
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
  assert.deepEqual({ ...(await checker.check(` ${POOL_FLY}\n`, 'x')), credits: fly.credits }, fly);
});

test('next 30 min: the rate at the pool\'s own minutes on the record\'s Kaplan-Meier, blank under 10 at risk', async () => {
  const at30 = T('2026-12-06T13:59:04.953Z') + 30 * 60_000; // Bill Gates, 30 min after its flag
  const r = keep(await setup({ rpc: ['BG_lp_vault', 'BG_creator_lp'], pools: record(POOL_BG), now: at30, recordKm: () => KM_1146 }).checker.check(POOL_BG, 'a'));
  // km_check.py on the same copy printed 't30:39%/34'.
  assert.equal(r.box.lines[1], 'Of the 34 spotted pools still trading 30 min after being spotted, 39% were pulled in the next 30 min. An average, not a forecast.');
  // Without recordKm the checker builds it from its store: one pool here, so no rate.
  const own = keep(await setup({ rpc: ['BG_lp_vault', 'BG_creator_lp'], pools: record(POOL_BG), now: at30 }).checker.check(POOL_BG, 'a'));
  assert.equal(own.box.lines[1], 'Fewer than 10 spotted pools were still trading 30 min after being spotted, so no rate is shown.');
});

test('busy: 4 checks run and 16 wait; the next one is refused and does not count against its IP', async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const { checker } = setup({ now: T('2026-12-06T14:32:11Z') });
  let started = 0;
  checker.rpc = async () => {
    started++;
    await gate;
    return { context: { slot: 1 }, value: null };
  };
  const key = (i) => b58encode(Buffer.alloc(32, i + 1));
  const running = Array.from({ length: 20 }, (_, i) => checker.check(key(i), `198.51.100.${i}`));
  await new Promise((r) => setImmediate(r));
  assert.equal(started, 4);
  assert.deepEqual(await checker.check(key(20), '203.0.113.9'), { error: 'busy', message: LINES.busy });
  assert.deepEqual(checker.hits.get('203.0.113.9'), []);
  // A cached address needs no slot.
  assert.equal((await Promise.race([checker.check(key(0), '203.0.113.10'), new Promise((r) => setTimeout(r, 50, 'waited'))])), 'waited');
  open();
  const done = await Promise.all(running);
  assert.ok(done.every((r) => r.status === 'wallet' && r.sentence === LINES.noAccount));
  assert.equal(started, 20);
  assert.equal(checker.running, 0);
  assert.equal((await checker.check(key(20), '203.0.113.9')).status, 'wallet');
});

test('creator history: on the check lane with no retries, at most historyMs, then left to the background queue', async () => {
  const { checker } = setup({ rpc: ['FmY_wallet_info'], now: T('2026-12-06T14:32:11Z'), historyMs: 30 });
  const asked = [];
  const queued = [];
  checker.creatorHistory = (w, o) => (asked.push([w, o]), new Promise(() => {}));
  checker.enqueueCreator = (w) => queued.push(w);
  const r = keep(await checker.check(WALLET_FMY, 'a'));
  assert.equal(r.status, 'wallet');
  assert.equal(texts(r)[1], 'Pools made by this wallet: not available.');
  assert.deepEqual(asked, [[WALLET_FMY, { lane: 'check', retries: 0 }]]);
  assert.deepEqual(queued, [WALLET_FMY]);
});

test('creator_part at 0%: the label says the LP is held by other wallets (built: the creator LP balance set to 0)', async () => {
  const entry = structuredClone(RPC.find((x) => x.name === 'BG_creator_lp'));
  entry.name = 'BG_creator_lp_none';
  for (const a of entry.result.value) a.account.data.parsed.info.tokenAmount.amount = '0';
  RPC.push(entry);
  const { checker } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp_none'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') });
  const r = keep(await checker.check(POOL_BG, 'a'));
  assert.equal(r.status, 'creator_part');
  assert.equal(r.statusText, OTHER_HOLDERS);
  assert.equal(r.sentence, 'The wallet that made this pool holds none of its pool shares. Who holds the rest was not read.');
  assert.equal(r.pool.creatorLpShare, 0);
});

test('credits: the count lives in the ledger it is given, and a call stopped by the daily cap costs none', async () => {
  const saved = { day: '2026-12-06', credits: 499 };
  const ledger = { get: () => ({ ...saved }), set: (x) => Object.assign(saved, x) };
  const { checker } = setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp', 'FLY_pool_info', 'FLY_lp_vault'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z'), ledger });
  assert.equal(keep(await checker.check(POOL_BG, 'a')).credits, 1);
  assert.deepEqual(saved, { day: '2026-12-06', credits: 500 });
  assert.deepEqual(checker.creditsToday(), { day: '2026-12-06', credits: 500, cap: 500 });
  saved.credits = 10;
  checker.cg = { pools: async () => { throw Object.assign(new Error('daily Coingecko call budget used up'), { name: 'BudgetError' }); } };
  const fly = keep(await checker.check(POOL_FLY, 'a'));
  assert.equal(fly.credits, 0);
  assert.deepEqual(fly.notes, [LINES.budget]);
  assert.equal(saved.credits, 10);
});

test('record values without a read time give no fact (built: solAt removed, Solana down)', async () => {
  const bg = structuredClone(record(POOL_BG)[0]);
  bg.chain.lpSupplyNow = 26457513110545;
  bg.chain.solNow = 941.088923447;
  delete bg.chain.solAt;
  const r = keep(await setup({ pools: [bg], now: T('2026-12-06T14:31:08Z') }).checker.check(POOL_BG, 'a'));
  assert.ok(texts(r).includes('Pool shares left: not available.'));
  assert.ok(r.facts.every((f) => Number.isFinite(f.at)));
});

// The LP-burn cases (test/fixtures/lp/cases.json, read 12 Dec): each pool's account, LP mint, SOL vault and,
// for BKxP and 8JVS, every LP-mint transaction, as the check would read them.
const LP = JSON.parse(fs.readFileSync(new URL('./fixtures/lp/cases.json', import.meta.url), 'utf8'));
const LP_CASE = Object.fromEntries(Object.entries(LP.pools).map(([pool, x]) => [x.case, pool]));
const LP_NOW = T('2026-12-12T00:40:00Z');
function lpReplies(name) {
  const pool = LP_CASE[name];
  const x = LP.pools[pool];
  const creator = b58encode(Buffer.from(x.account.data[0], 'base64').subarray(11, 43));
  const ctx = { slot: x.slot };
  const reply = (suffix, method, params, result) => RPC.push({ name: `LP_${name}_${suffix}`, method, params, result }) && `LP_${name}_${suffix}`;
  const names = [
    reply('pool_info', 'getAccountInfo', [pool], { context: ctx, value: x.account }),
    reply('lp_vault', 'getMultipleAccounts', [[x.lpMint, x.solVault]], { context: ctx, value: [x.lpMintAccount, x.solVaultAccount] }),
    reply('creator_lp', 'getTokenAccountsByOwner', [creator], { context: ctx, value: [] }),
  ];
  const h = LP.history[pool];
  if (h) {
    names.push(reply('lp_sigs', 'getSignaturesForAddress', [x.lpMint], h.signatures));
    for (const t of h.txs) names.push(reply(`tx_${t.transaction.signatures[0].slice(0, 6)}`, 'getTransaction', [t.transaction.signatures[0]], t));
  }
  return { pool, creator, names };
}

test('pulled: a sliver of LP burnt, then the rest withdrawn (BKxP): read as pulled, not open or burned', async () => {
  const { pool, creator, names } = lpReplies('withdrawnAfterSliverBurn');
  // The creator's pools as a check-lane read left them: this pool among the unclear ones.
  const history = (w) => (w === creator ? { made: 3, withdrawn: 1, open: 0, burned: 0, unclear: 2, unclearPools: [pool, POOL_G20], readAt: LP_NOW - 5000 } : null);
  const { checker, calls } = setup({ rpc: names, history, now: LP_NOW });
  const r = keep(await checker.check(pool, 'a'));
  assert.deepEqual([r.status, r.statusText], ['pulled', 'Pulled']);
  assert.equal(r.sentence, 'Pulled at 11 Dec 06:25:01 UTC by the wallet that made the pool: 637.2 SOL out in one transaction. Under 1% of the pool shares were burned and the rest withdrawn.');
  assert.deepEqual([r.pull.sig.slice(0, 6), r.pull.byCreator, r.pull.shape, r.pull.source], ['3TKNJb', true, 'withdraw', 'Solana']);
  // The pool account came with the address read; the LP mint's newest 3 transactions serve the burn and the pull alike.
  assert.deepEqual(calls.rpc.map((c) => c.method), ['getAccountInfo', 'getMultipleAccounts', 'getTokenAccountsByOwner', 'getSignaturesForAddress', 'getTransaction', 'getTransaction', 'getTransaction']);
  assert.ok(texts(r).includes('Its creator made 3 pools on PumpSwap, the exchange. 2 were pulled. 1 has no pool shares left and some were burned; whether it was pulled is not known yet.'));
  assert.deepEqual(r.creator, { wallet: creator, made: 3, withdrawn: 2, readAt: LP_NOW - 5000 });
  assert.deepEqual(r.box, { kind: 'creator_history', lines: [LINES.repeatCreators] });
});

test('lp_burned: all the LP burnt by the wallet that made the pool (8JVS), read from its whole history', async () => {
  const { pool, names } = lpReplies('allBurntWallet');
  const { checker } = setup({ rpc: names, now: LP_NOW });
  const r = keep(await checker.check(pool, 'a'));
  // It was made with 0.1 SOL and never held more: LP burned, not emptied, though under 0.5 SOL.
  assert.deepEqual([r.status, r.statusText], ['lp_burned', 'Pool shares burned']);
  assert.equal(r.sentence, 'Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.');
  assert.ok(texts(r).includes('SOL in the pool: 0.10 SOL.'));
  // The same pool made with 5 SOL (built: the create transaction's vault balance changed): emptied, and with no
  // peak on record no word on how the SOL left.
  const c = RPC.find((x) => x.name === 'LP_allBurntWallet_tx_3XMR5b');
  const seeded = structuredClone(c.result);
  const keys = seeded.transaction.message.accountKeys.map((k) => k.pubkey ?? k);
  const vaultBal = seeded.meta.postTokenBalances.find((b) => keys[b.accountIndex] === LP.pools[pool].solVault);
  vaultBal.uiTokenAmount = { ...vaultBal.uiTokenAmount, amount: '5000000000', uiAmount: 5, uiAmountString: '5' };
  RPC.push({ ...c, name: 'LP_allBurntWallet_tx_3XMR5b_5', result: seeded });
  const five = setup({ rpc: [...names.filter((n) => n !== c.name), 'LP_allBurntWallet_tx_3XMR5b_5'], now: LP_NOW });
  const e5 = keep(await five.checker.check(pool, 'a'));
  assert.deepEqual([e5.status, e5.statusText], ['emptied', 'Emptied']);
  assert.equal(e5.sentence, 'Its pool shares are burned and only 0.10 SOL is left in the pool.');
  // The same pool with 5 SOL in it (built: the vault amount changed): burned, and trading can still empty it.
  const e = RPC.find((x) => x.name === 'LP_allBurntWallet_lp_vault');
  const more = structuredClone(e.result.value[1]);
  more.data.parsed.info.tokenAmount = { ...more.data.parsed.info.tokenAmount, amount: '5000000000', uiAmount: 5, uiAmountString: '5' };
  RPC.push({ ...e, name: 'LP_allBurntWallet_lp_vault_5', result: { ...e.result, value: [e.result.value[0], more] } });
  const full = setup({ rpc: [...names.filter((n) => n !== e.name), 'LP_allBurntWallet_lp_vault_5'], now: LP_NOW });
  const b = keep(await full.checker.check(pool, 'a'));
  assert.equal(b.status, 'lp_burned');
  assert.equal(b.sentence, 'Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.');
  assert.deepEqual(b.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('no_lp: a pool whose LP was all burnt with no LP history to read (HpUf) is neither pulled nor burned', async () => {
  const { pool, names } = lpReplies('dustAllBurnt');
  const { checker, calls } = setup({ rpc: names, now: LP_NOW });
  const r = keep(await checker.check(pool, 'a'));
  assert.deepEqual([r.status, r.statusText, r.pull], ['no_lp', 'No pool shares left', null]);
  // Its signatures were not saved: the read fails, the pool stays unclear, and the sentence says no LP
  // transaction was read (not "the LP transactions read do not show").
  assert.equal(r.sentence, 'No pool shares are left. Its pool share transactions could not be read just now, so a withdrawal cannot be told from a burn of the pool shares.');
  assert.ok(r.facts.some((f) => f.text === 'Pool share transactions: not available.' && f.source === 'Solana'));
  assert.ok(calls.rpc.some((c) => c.method === 'getSignaturesForAddress'));
  assert.deepEqual(r.box, { kind: 'none', lines: [LINES.noBaseRate] });
});

test('open: LP tokens in supply after a burn of some of them (ELxX) are no pull and no burn', async () => {
  const { pool, names } = lpReplies('openAfterBurn');
  const { checker, calls } = setup({ rpc: names, now: LP_NOW });
  const r = keep(await checker.check(pool, 'a'));
  assert.ok(!['pulled', 'lp_burned', 'no_lp'].includes(r.status), r.status);
  assert.ok(!calls.rpc.some((c) => c.method === 'getSignaturesForAddress'));
});

test('percent: rounded, never shown as 100% or 0% unless it is', () => {
  assert.deepEqual([0.29, 0.57, 0.4, 0.985, 0.995, 0.9999, 1, 0.004, 0].map(percent), ['29%', '57%', '40%', '99%', '99.5%', '99.9%', '100%', 'under 1%', '0%']);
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

// The check's plain words: pool shares, the money in the pool, the pool's SOL account; no 'spotting rule',
// 'in supply' or 'block'; 'flag' only in the /api/flags link.
test('wording: no answer uses LP, liquidity, vault, protocol or other words a newcomer would not know', () => {
  const jargon = /\bLP\b|liquidity|vault|protocol|spotting rule|in supply|\bblock\b|\bflag|median|turnover|kaplan|counted/i;
  const words = [...Object.values(LINES), ...Object.values(STATUS_TEXT), OTHER_HOLDERS];
  for (const r of seen) {
    if (r.error) continue;
    words.push(r.statusText, r.sentence, ...r.facts.map((f) => f.text), ...r.box.lines, ...r.notes);
    if (r.flagRule) words.push(r.flagRule.text, ...r.flagRule.reasons);
  }
  for (const w of words.filter(Boolean)) assert.doesNotMatch(w.replaceAll('/api/flags', ''), jargon, w);
});

// A pool a day old or more at the API read: its 24 h counts are 24 hours of trades; younger, all of them so
// far (built: the Bill Gates replies read a day later).
test('buyers and sellers: "so far" under a day old, "in 24 hours" after', async () => {
  const young = keep(await setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_pool_multi'], now: T('2026-12-06T14:31:08Z') }).checker.check(POOL_BG, 'a'));
  assert.ok(texts(young).includes('1,955 wallets bought and 15 sold so far.'), texts(young).join(' | '));
  const day = keep(await setup({ rpc: ['BG_pool_info', 'BG_lp_vault', 'BG_creator_lp'], cg: ['BG_pool_multi'], now: T('2026-12-07T14:31:08Z') }).checker.check(POOL_BG, 'a'));
  assert.ok(texts(day).includes('1,955 wallets bought and 15 sold in 24 hours.'), texts(day).join(' | '));
  assert.ok(texts(day).some((t) => t.startsWith('Volume in 24 hours: ')), texts(day).join(' | '));
});

test('ages count whole days, and the record line groups thousands as the board does', () => {
  const now = T('2026-12-12T14:36:40Z');
  // The replay of 12 Dec: a pool made 12 min before its flag, both about 5.5 days before the end.
  assert.equal(ago(T('2026-12-07T02:33:38Z'), now), '5 days ago');
  assert.equal(ago(T('2026-12-07T02:45:14Z'), now), '5 days ago');
  assert.equal(ago(T('2026-12-10T14:36:40Z'), now), '2 days ago');
  assert.equal(ago(T('2026-12-12T13:06:40Z'), now), '1.5 hours ago');
  const from = T('2026-12-06T04:52:31Z');
  assert.equal(recordLine({ from, km: { n: 1905, medianMin: 39.158 } }), 'Since 6 Dec 04:52 UTC, half of the 1,905 spotted pools were pulled within 40 min of being spotted.');
  assert.equal(recordLine({ from, km: { n: 12, medianMin: null } }), 'Since 6 Dec 04:52 UTC, fewer than half of the 12 spotted pools have been pulled so far.');
  // No start time; under a minute, in the board's words.
  assert.equal(recordLine({ km: { n: 40, medianMin: 0.3 } }), 'In this record, half of the 40 spotted pools were pulled within a minute of being spotted.');
});

test('the next-30 line groups thousands in its at-risk count and minutes, as the board does (built)', () => {
  // 2,000 pools pulled one a minute from minute 1, so 1,993 are still at risk 8 min after the flag.
  const km = kaplanMeier(Array.from({ length: 2000 }, (_, i) => ({ minutes: i + 1, event: true })));
  assert.equal(riskLine(km, 8), 'Of the 1,993 spotted pools still trading 8 min after being spotted, 2% were pulled in the next 30 min. An average, not a forecast.');
  assert.equal(riskLine(km, 1995), 'Fewer than 10 spotted pools were still trading 1,995 min after being spotted, so no rate is shown.');
});
