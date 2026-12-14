import test from 'node:test';
import assert from 'node:assert/strict';
import { flagsPayload, flagsText, listTitle, lpDownPercent, updatedAt, RULE, ruleText } from '../src/flags.js';
import { lpDownPct } from '../src/chain.js';
import { turnover } from '../src/signals.js';

const MIN = 60_000;
const H = 60 * MIN;
const NOW = Date.parse('2026-12-06T14:20:00Z');
const WSOL = 'So11111111111111111111111111111111111111112';

// Addresses, flag times, LP supplies and SOL from the 6 Dec record (runs/tollbooth-live/data2, 14:21 UTC copy),
// in the v2 record shape. Statuses and LP changes are set per test.
const VIDA = {
  pool: 'D4qArucUHR41qQQssNp3LM9QNQSyVQDhLzDnffJxxWMJ', baseMint: '9tVhm6rNzScvax3Y1xzXZVgrKBkwXkBqtRYFafNk3H4L', symbol: 'VIDA',
  flaggedAt: 1796560713289, status: 'trading', walletMade: true, lpBurned: false, pull: null, liq: [],
  chain: { creator: '2h9pBXMtzBj7F5D56kBxLL1x2M6LUWm6udfejEKnPaiP', canonical: false, lpSupplyAtFlag: 26457513110545, lpSupplyNow: 26457513110545, solNow: 870.879313657 },
};
const ACR = {
  pool: '4qep2w5SvkuQ5kZZ5U5H6EahzDbQQ5PRyEYqsxv93SGP', baseMint: 'GZp7zxbQXwJKnEa3rXndFHVJzp91BjZFY3MFLfNyEwR1', symbol: 'ACR',
  flaggedAt: 1796564940161, status: 'quiet', walletMade: true, lpBurned: false, pull: null,
  chain: { creator: 'AHe46iobjd3sJ5s7ew1FtvUEh7Nq3PW35gThGHSYJWaY', canonical: false, lpSupplyAtFlag: 22360679774897, lpSupplyNow: 13416407864938, solNow: 404.828 },
  liq: [{ sig: 'partial', at: NOW - 20 * MIN, seenAt: NOW - 20 * MIN + 7000, kind: 'remove', lpShare: 0.4 }],
};
const QAURA = {
  pool: '4p7B29rZvjvCVbzjUSZDJJiMdWe6ywu8JhoduXgygn7m', baseMint: 'DCgFwoVGQjDLHYvbwUSNar1t31RJMLk6RLzuHFW9pump', symbol: 'QAURA',
  flaggedAt: 1796543799192, status: 'trading', walletMade: false, lpBurned: true, pull: null, liq: [],
  chain: { creator: 'FY4165VibtrcbHJ8riCArx6PamfdrHQoJXdEtkuwnC82', canonical: true, lpSupplyAtFlag: 0, lpSupplyNow: 0, solNow: 252.176758281 },
};
const G20 = {
  pool: '5ou4ZLRDvnY5XyY6Hj8eD46DZbQbi3ToB9miA2tvFUyh', baseMint: 'F7aZRJHDhexcnbYUZFYxh7ZF695tTZczZds4S3RAEMHy', symbol: 'G20USA',
  flaggedAt: 1796554069623, status: 'pulled', walletMade: true, lpBurned: false, liq: [],
  chain: { creator: 'DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS', canonical: false, lpSupplyAtFlag: 12884098726625, lpSupplyNow: 0, solNow: 0 },
  pull: { at: 1796556733000, seenAt: 1796556740000, sig: 'pull', followUps: [] },
};
const MOTES = {
  pool: 'F4VwAx9TpXPnmMLSi9Ktf9wmwQHK7dtkptKqjR3Z3UAo', baseMint: 'QKUy2Qky6Zt4mX4SpiRrkUUwvoWe1BAMJr84Fgb1ZDP', symbol: 'MOTES',
  flaggedAt: 1796532751327, status: 'pulled', walletMade: true, lpBurned: false, seenEmpty: true, coldStart: true, liq: [],
  chain: { creator: 'GYtYtYTa76kAbNrEEYKdwLxawvkhR7o52xYh1rfU5fXk', canonical: false, lpSupplyAtFlag: 0, lpSupplyNow: null, solNow: null },
  pull: { at: 1796517809000, seenAt: null, sig: null, followUps: [], source: 'v1' },
};
const WARREN = {
  pool: 'DVyacAydLEJvsDpmhr9tVWoTdSaWuFhHySkZhDBR64RB', baseMint: 'Anjn6HGZhqQZqX9x8kSxhLwUeYZhvUGxQmFbWpBtpump', symbol: 'Warren',
  flaggedAt: 1796549840965, status: 'emptied', emptiedAt: 1796553918266, walletMade: false, lpBurned: true, pull: null, liq: [],
  chain: { creator: 'AFaqxMqrNsZt9824qGKHkWh1x9v4roCFBF4m6QfaeMDS', canonical: true, lpSupplyAtFlag: 0, lpSupplyNow: 0, solNow: 2.572824072 },
};
const STOPPED = { ...VIDA, pool: '6g4UzhCA4LHgfXL9TMwcSssZUav4MywYs9ex2bDzEAfh', baseMint: '9p4TGZ9ba3YGG9vDLUCYHPJTucNvVtjoKGRrTXU4zNcR', symbol: 'ACR', status: 'stopped', stoppedAt: NOW - H };

// creators.json entries: DxxVv4eT read by getProgramAccounts on 6 Dec (probe/t2/summary.json); the others set per test.
const CREATORS = {
  DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS: { made: 18, withdrawn: 17, open: 1, readAt: 1796554636089, withdrewBeforeUntil: null },
  '2h9pBXMtzBj7F5D56kBxLL1x2M6LUWm6udfejEKnPaiP': { made: 1, withdrawn: 0, open: 1, readAt: NOW - H, withdrewBeforeUntil: null },
  AHe46iobjd3sJ5s7ew1FtvUEh7Nq3PW35gThGHSYJWaY: { made: 3, withdrawn: 0, open: 3, readAt: NOW - H, withdrewBeforeUntil: NOW + H },
};

const ALL = [VIDA, ACR, QAURA, G20, MOTES, WARREN, STOPPED];
const byPool = (payload) => Object.fromEntries(payload.flags.map((f) => [f.pool, f]));

test('lists flagged pools still trading or quiet, latest change first, with attribution and the rule', () => {
  const out = flagsPayload(ALL, { creators: CREATORS, now: NOW });
  assert.deepEqual(out.attribution, { text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
  assert.equal(out.mode, 'live');
  assert.equal(out.generatedAt, NOW);
  assert.equal(out.rule, RULE);
  assert.deepEqual(out.flags.map((f) => f.symbol), ['ACR', 'VIDA', 'QAURA']);
  assert.deepEqual(Object.keys(out.flags[0]), ['pool', 'mint', 'symbol', 'creator', 'reasons', 'status', 'flaggedAt', 'pulledAt', 'solNow', 'lpDownPct', 'creatorPools', 'creatorWithdrawn', 'updatedAt']);
  const vida = byPool(out)[VIDA.pool];
  assert.deepEqual(vida, {
    pool: VIDA.pool, mint: VIDA.baseMint, symbol: 'VIDA', creator: VIDA.chain.creator, reasons: ['flagged'], status: 'trading',
    flaggedAt: VIDA.flaggedAt, pulledAt: null, solNow: 870.879313657, lpDownPct: 0, creatorPools: 1, creatorWithdrawn: 0, updatedAt: VIDA.flaggedAt,
  });
  assert.equal(flagsPayload(ALL, { now: NOW, mode: 'replay' }).mode, 'replay');
});

test('reason codes come from the record and the creator history', () => {
  const out = byPool(flagsPayload(ALL, { creators: CREATORS, now: NOW, statusAll: true }));
  // LP down 40% after a partial pull. Its creator's last read found no pool withdrawn: withdrewBeforeUntil is
  // data only (D3), so no creator reason.
  assert.equal(out[ACR.pool].lpDownPct, 40);
  assert.deepEqual(out[ACR.pool].reasons, ['flagged', 'lp_down']);
  // pump.fun pools: LP burned, and no wallet as creator.
  assert.deepEqual(out[QAURA.pool].reasons, ['flagged', 'lp_burned']);
  assert.equal(out[QAURA.pool].creator, null);
  assert.equal(out[QAURA.pool].lpDownPct, null);
  assert.deepEqual(out[WARREN.pool].reasons, ['flagged', 'emptied', 'lp_burned']);
  // Pulled by a wallet that had withdrawn 17 of its 18 pools.
  assert.deepEqual(out[G20.pool].reasons, ['flagged', 'pulled', 'lp_down', 'creator_withdrew_before']);
  assert.equal(out[G20.pool].pulledAt, 1796556733000);
  assert.equal(out[G20.pool].creatorPools, 18);
  assert.equal(out[G20.pool].creatorWithdrawn, 17);
  // No creator history read yet: no counts and no creator reason.
  assert.deepEqual(out[MOTES.pool].reasons, ['flagged', 'pulled']);
  assert.equal(out[MOTES.pool].creatorPools, null);
});

test('LP down counts from 5%, in percent from the chain.js fraction; a creator counts from its latest read at any age', () => {
  const at = (now) => ({ ...VIDA, chain: { ...VIDA.chain, lpSupplyAtFlag: 1000, lpSupplyNow: now } });
  assert.equal(lpDownPercent(at(950)), 5);
  assert.equal(lpDownPercent(at(1100)), -10);
  assert.equal(lpDownPercent(at(951)), Math.round(lpDownPct(at(951)) * 1000) / 10);
  assert.equal(lpDownPercent({ chain: { lpSupplyAtFlag: 1000, lpSupplyNow: null } }), null);
  assert.equal(lpDownPercent({}), null);
  const reasons = (p, creators = {}, now = NOW) => flagsPayload([p], { creators, now }).flags[0].reasons;
  assert.deepEqual(reasons(at(950)), ['flagged', 'lp_down']);
  assert.deepEqual(reasons(at(951)), ['flagged']);
  // withdrewBeforeUntil is data only: no withdrawn pool, no reason, whatever it says.
  const none = { [VIDA.chain.creator]: { made: 2, withdrawn: 0, readAt: NOW - H, withdrewBeforeUntil: NOW + 1 } };
  assert.deepEqual(reasons(VIDA, none), ['flagged']);
  // A read with a withdrawn pool counts however old it is, and its hold time does not end it.
  const old = { [VIDA.chain.creator]: { made: 2, withdrawn: 1, readAt: NOW - 30 * 24 * H, withdrewBeforeUntil: NOW - 29 * 24 * H } };
  assert.deepEqual(reasons(VIDA, old), ['flagged', 'creator_withdrew_before']);
  // The Creators cache is a Map: the same answer.
  assert.deepEqual(reasons(VIDA, new Map(Object.entries(old))), ['flagged', 'creator_withdrew_before']);
});

test('status=all adds pulls and emptied pools of the last 24 hours, never stopped ones', () => {
  const now = flagsPayload(ALL, { now: NOW, statusAll: true });
  assert.deepEqual(now.flags.map((f) => f.symbol).sort(), ['ACR', 'G20USA', 'MOTES', 'QAURA', 'VIDA', 'Warren']);
  // 12 hours later the MOTES pull (00:43 UTC on 6 Dec) is over 24 hours old.
  const later = flagsPayload(ALL, { now: NOW + 12 * H, statusAll: true });
  assert.deepEqual(later.flags.map((f) => f.symbol).sort(), ['ACR', 'G20USA', 'QAURA', 'VIDA', 'Warren']);
  // Already empty when first seen, with no time known: it counts from the flag.
  const unknown = { ...MOTES, pull: null, status: 'emptied', emptiedAt: null };
  assert.equal(flagsPayload([unknown], { now: MOTES.flaggedAt + 23 * H, statusAll: true }).flags.length, 1);
  assert.equal(flagsPayload([unknown], { now: MOTES.flaggedAt + 25 * H, statusAll: true }).flags.length, 0);
});

test('updatedAt is the latest change seen, and since keeps changes from that millisecond on', () => {
  assert.equal(updatedAt(VIDA), VIDA.flaggedAt);
  assert.equal(updatedAt(ACR), NOW - 20 * MIN + 7000); // the partial pull, when seen
  assert.equal(updatedAt(G20), 1796556740000); // the pull, when seen
  assert.equal(updatedAt(MOTES), MOTES.flaggedAt); // a v1 pull from before the flag
  assert.equal(updatedAt(WARREN), WARREN.emptiedAt);
  assert.equal(updatedAt(STOPPED), NOW - H);
  assert.equal(updatedAt({ ...G20, pull: { ...G20.pull, followUps: [{ sig: 'later', at: 1796556800000, solOut: 0.4 }] } }), 1796556800000);
  assert.equal(updatedAt({ ...G20, pull: { at: 1796556733000, seenAt: null } }), 1796556733000);
  assert.equal(updatedAt({}), null);
  // The tracker's change time wins where the record has one (a creator re-read, trading to quiet).
  assert.equal(updatedAt({ ...ACR, changedAt: NOW - 5 * MIN }), NOW - 5 * MIN);
  assert.equal(updatedAt({ ...ACR, changedAt: null }), NOW - 20 * MIN + 7000);

  // A since poll also gets the stopped pool: it stopped at 13:20, after VIDA's flag at 12:38.
  const since = (s) => flagsPayload(ALL, { now: NOW, statusAll: true, since: s }).flags.map((f) => f.pool);
  assert.deepEqual(since(VIDA.flaggedAt - 1), [ACR.pool, STOPPED.pool, VIDA.pool]);
  assert.deepEqual(since(VIDA.flaggedAt), [ACR.pool, STOPPED.pool, VIDA.pool]);
  assert.deepEqual(since(VIDA.flaggedAt + 1), [ACR.pool, STOPPED.pool]);
  assert.deepEqual(since(String(STOPPED.stoppedAt + 1)), [ACR.pool]);
  assert.deepEqual(since(NOW), []);
  assert.equal(since(null).length, 6);
  assert.equal(since('not a time').length, 6);
});

test('since returns every change after it, whatever the status: a bot that polls without status=all hears of a pull, an emptied pool and a stop', () => {
  // VIDA trading at the last answer; then pulled (G20's pull, seen 7 s after its block), emptied or stopped.
  const first = flagsPayload([VIDA], { now: NOW });
  assert.deepEqual(first.flags.map((f) => f.status), ['trading']);
  const later = NOW + 30_000;
  const pulled = { ...VIDA, status: 'pulled', pull: { ...G20.pull, at: NOW + 10_000, seenAt: NOW + 17_000 }, changedAt: NOW + 17_000 };
  const emptied = { ...VIDA, pool: WARREN.pool, status: 'emptied', emptiedAt: NOW + 5_000, changedAt: NOW + 20_000 };
  const stopped = { ...VIDA, pool: STOPPED.pool, status: 'stopped', stoppedAt: NOW + 25_000, changedAt: NOW + 25_000 };
  const next = flagsPayload([pulled, emptied, stopped], { now: later, since: first.generatedAt });
  assert.deepEqual(next.flags.map((f) => [f.pool, f.status, f.reasons]), [
    [STOPPED.pool, 'stopped', ['flagged']],
    [WARREN.pool, 'emptied', ['flagged', 'emptied']],
    [VIDA.pool, 'pulled', ['flagged', 'pulled']],
  ]);
  assert.deepEqual(flagsText(next).split('\n').slice(2, -1), [VIDA.baseMint]);
  // Without since the list keeps pools still trading or quiet; a change from over 24 h ago never comes back.
  assert.deepEqual(flagsPayload([pulled, emptied, stopped], { now: later }).flags, []);
  assert.deepEqual(flagsPayload([pulled], { now: NOW + 25 * H, since: 0 }).flags, []);
});

test('flags.txt is the header, then one mint per line', () => {
  const dup = { ...VIDA, pool: '2N9e4VrCXvRyMXPRREEv8nNp1yMms7qLCUePzZjsjatb' };
  const junk = [{ ...VIDA, pool: 'x1', baseMint: WSOL }, { ...VIDA, pool: 'x2', baseMint: null }, { ...VIDA, pool: 'x3', baseMint: 'not a mint' }];
  const payload = flagsPayload([...ALL, dup, ...junk], { now: NOW });
  const text = flagsText(payload);
  const lines = text.split('\n');
  assert.equal(lines[0], '# Liquidity Pull: tokens of spotted pools still trading. Powered by Coingecko API (https://www.coingecko.com/en/api/). Read on Solana. Not advice.');
  assert.equal(lines[1], '# generated 2026-12-06T14:20:00.000Z');
  assert.ok(text.endsWith('\n'));
  const mints = lines.slice(2, -1);
  assert.deepEqual(mints.sort(), [ACR.baseMint, VIDA.baseMint, QAURA.baseMint].sort());
  assert.ok(mints.every((m) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)));
  assert.equal(lines.at(-1), '');
  assert.ok(!text.includes('\n\n'));

  const empty = flagsText(flagsPayload([], { now: NOW }));
  assert.equal(empty.split('\n').length, 3);
  const replay = flagsText(flagsPayload([VIDA], { now: NOW, mode: 'replay' })).split('\n');
  assert.equal(replay[0], '# Liquidity Pull: tokens of spotted pools still trading. Replay of recorded data. Not live. Powered by Coingecko API (https://www.coingecko.com/en/api/). Read on Solana. Not advice.');
  assert.equal(replay[2], VIDA.baseMint);
});

test('since does not skip a change seen in the same millisecond as the last answer', () => {
  // The answer is built at NOW without the ACR remove; the watch then records that remove as seen at NOW too.
  const first = flagsPayload([{ ...ACR, liq: [] }], { now: NOW });
  const seen = { ...ACR, liq: [{ ...ACR.liq[0], seenAt: NOW }] };
  const next = flagsPayload([seen], { now: NOW + 10_000, since: first.generatedAt });
  assert.deepEqual(next.flags.map((f) => f.pool), [ACR.pool]);
});

test('a pulled pool does not count its own withdrawal as the creator withdrawing before', () => {
  // クマ (2dQN…) is the one pool D9Vr made (probe/t2: 1 made, 0 withdrawn at 1796554645030). Its pull at 1796556230000
  // (probe/t1, tx 26GQ2h…) took the LP mint supply to 0, so a read after it finds that same pool withdrawn.
  const creator = 'D9VrdH5hA2beXEpai9yADSw6QSFB4DxpyEB6MUEVGVUJ';
  const KUMA = {
    pool: '2dQNbQj7HnjEJNCRvMcF66iyTbmr6yU6MfofXmaBVrw2', baseMint: 'HAw2FEpWLreGTZV3EZ7JvCouienZvSbo7XZPVFoce8e', symbol: 'クマ',
    flaggedAt: 1796552860440, status: 'pulled', walletMade: true, lpBurned: false, liq: [],
    chain: { creator, canonical: false, lpSupplyAtFlag: 232883747822713, lpSupplyNow: 0, solNow: 1e-9 },
    pull: { at: 1796556230000, seenAt: 1796556230866, sig: '26GQ2hPvxabhrgzGR6dc9Yc9yXcoSDCZXdnt3use5i2DVSgv5XNvxBJLggokDFNq4dZ4qjCKX2c6cPD1xoFkCLdG', followUps: [] },
  };
  const now = KUMA.pull.at + H;
  const readAt = KUMA.pull.at + MIN;
  const reasons = (creators) => flagsPayload([KUMA], { creators, now, statusAll: true }).flags[0].reasons;
  const after = { [creator]: { made: 1, withdrawn: 1, open: 0, readAt, withdrewBeforeUntil: readAt + 24 * H } };
  assert.deepEqual(reasons(after), ['flagged', 'pulled', 'lp_down']);
  assert.equal(flagsPayload([KUMA], { creators: after, now, statusAll: true }).flags[0].creatorWithdrawn, 1);
  // Another withdrawn pool still counts, and so does a read from before the pull.
  assert.deepEqual(reasons({ [creator]: { ...after[creator], made: 2, withdrawn: 2 } }), ['flagged', 'pulled', 'lp_down', 'creator_withdrew_before']);
  const before = { [creator]: { made: 2, withdrawn: 1, open: 1, readAt: 1796554645030, withdrewBeforeUntil: 1796554645030 + 24 * H } };
  assert.deepEqual(reasons(before), ['flagged', 'pulled', 'lp_down', 'creator_withdrew_before']);
});

test('flags.txt keeps a two-line header in replay, so every later line is a mint', () => {
  const lines = flagsText(flagsPayload([VIDA, ACR], { now: NOW, mode: 'replay' })).split('\n').slice(0, -1);
  assert.equal(lines.filter((l) => l.startsWith('#')).length, 2);
  assert.match(lines[0], /^# Liquidity Pull: tokens of spotted pools still trading\. Replay of recorded data\. Not live\./);
  assert.equal(lines[1], '# generated 2026-12-06T14:20:00.000Z');
  assert.deepEqual(lines.slice(2).sort(), [ACR.baseMint, VIDA.baseMint].sort());
});

// The first line says what the list holds and never what to do with it; with status=all or since it also
// names the pools that ended, so it does not call a pulled pool's token still trading.
test('flags.txt names what it lists: still trading, and with status=all the pools that ended in the last 24 h', () => {
  const first = (payload) => flagsText(payload).split('\n')[0];
  const all = flagsPayload([VIDA, G20, WARREN], { now: NOW, statusAll: true });
  assert.deepEqual(all.flags.map((f) => f.status).sort(), ['emptied', 'pulled', 'trading']);
  assert.equal(first(all), '# Liquidity Pull: tokens of spotted pools still trading, or pulled or emptied by trades in the last 24 h. Powered by Coingecko API (https://www.coingecko.com/en/api/). Read on Solana. Not advice.');
  assert.equal(listTitle(flagsPayload([G20], { now: NOW, statusAll: true }).flags), 'tokens of spotted pools still trading, or pulled in the last 24 h');
  const stopped = { ...STOPPED, stoppedAt: NOW - H, changedAt: NOW - H };
  assert.equal(listTitle(flagsPayload([G20, WARREN, stopped], { now: NOW, since: 0 }).flags), 'tokens of spotted pools still trading, or pulled, emptied by trades or no longer followed in the last 24 h');
  // Without status=all the list is the pools still trading or quiet, whatever else the record holds.
  assert.equal(listTitle(flagsPayload(ALL, { now: NOW }).flags), 'tokens of spotted pools still trading');
  // A pool that ended with no mint to list does not change the line.
  assert.equal(listTitle([{ status: 'pulled', mint: null }, { status: 'trading', mint: VIDA.baseMint }]), 'tokens of spotted pools still trading');
  for (const line of [first(all), first(flagsPayload(ALL, { now: NOW, mode: 'replay' }))]) {
    assert.doesNotMatch(line, /\b(skip|safe|buy|sell|avoid|scam|rug|profit)/i);
    assert.match(line, /Not advice\.$/);
  }
});

test('the rule is one plain sentence, built from the thresholds in use', () => {
  assert.equal(RULE.split(/[.!?](\s|$)/).filter((s) => s && s.trim()).length, 1);
  assert.ok(RULE.endsWith('.'));
  assert.ok(!/\b(safe|buy|sell|avoid|scam|rug|profit)/i.test(RULE));
  assert.equal(ruleText(), RULE);
  const other = ruleText({ maxAgeHours: 48, minReserveUsd: 25000 });
  assert.match(other, /^A PumpSwap SOL pool up to 48 h old is spotted when it holds at least \$25k, has at least \$150k of trades in 24 h/);
  // Plain words: what the pool holds and how much was traded, not the API's field names.
  assert.doesNotMatch(RULE, /\b(reserve|liquidity|volume|turnover|flag\w*)\b/i);
  assert.equal(flagsPayload([VIDA], { now: NOW, rule: other }).rule, other);
});

// src/signals.js turnover scales a young pool's 24 h volume to a day by its age, with a floor of 1 h.
test('the rule says a pool under 1 h old counts as 1 h old for the daily rate, as turnover() does', () => {
  assert.ok(RULE.includes('trades at least 20 times the money in it a day (a pool under 1 h old counts as 1 h old for this rate)'));
  const at = Date.parse('2026-12-06T12:00:00Z');
  const row = (ageMin) => ({ reserveUsd: 50_000, createdAt: at - ageMin * 60_000, vol: { h24: 100_000, h1: 100_000 } });
  assert.equal(turnover(row(20), at).day, turnover(row(60), at).day);
  assert.equal(turnover(row(60), at).day, 48);
  assert.equal(turnover(row(120), at).day, 24);
});
