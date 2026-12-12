// Is a PumpSwap pool's liquidity withdrawn? One pure rule for every site: creator history, the check,
// the record at the flag and the skip list.
//
// Why "lp_supply <= 100" alone is wrong. lp_supply (u64 at offset 203 of the pool account) counts the LP
// the pool has minted, less what PumpSwap's Withdraw took back, plus 100 units locked at creation that were
// never minted. A Withdraw lowers lp_supply and the LP mint's supply together. An SPL burn of LP tokens
// lowers only the mint's supply. So at all times lp_supply - 100 = LP mint supply + LP burnt, and:
// - a creator who burns a sliver of LP and then withdraws the rest leaves lp_supply at 100 + the burnt
//   units: by the old test the pool reads as open (60 of 984 pools on 8 Dec, all pulled within 8 min);
// - a pool whose LP was all burnt (a lock) has no LP tokens in supply, just like a withdrawn pool.
// The two cases differ only in how much LP was withdrawn, which the LP history or an earlier lp_supply read
// shows. When neither is at hand the answer is 'unclear', never 'withdrawn' and never 'burned'.

export const LOCKED_LP = 100; // LP units counted in lp_supply at creation and never minted
// Withdrawn once 95% of the LP was withdrawn: the record's pull rule (src/chain.js EMPTY), under 5% of the
// liquidity left. With no LP in supply the rest is burnt, and its share of the SOL stays in the pool, locked.
export const PULLED_SHARE = 0.95;

// The LP mint supply that a wallet pool's lp_supply alone shows: 0 at the 100 locked units. Above them it is
// not known, null: lp_supply - 100 is the LP in supply plus the LP burnt. For a fallback when the LP mint
// was not read (src/tracker.js chainFields, src/migrate.js v1 records); the history from creation gives it.
export const mintSupplyFromPool = (lpSupply) => (Number.isFinite(lpSupply) && lpSupply <= LOCKED_LP ? 0 : null);

const num = (x) => (Number.isFinite(x) ? x : null);
const NONE = Object.freeze({ state: null, burnt: null, withdrawnShare: null, from: null, whole: false });

// A remove entry (src/chain.js classifyLiquidityTx, or a stored liq entry) that is a PumpSwap Withdraw, not
// an SPL burn. Entries read with their instructions carry `withdraw`; older entries and trimmed replies fall
// back to the SOL vault: a Withdraw always takes SOL out, a burn never does.
export const isWithdraw = (e) => e?.kind === 'remove' && (typeof e.withdraw === 'boolean' ? e.withdraw : e.solOut > 0);

// The LP an entry's Withdraws took back, and the LP it burnt. A burn and a Withdraw (or the creation and a
// burn) can share one transaction: entry.lpBurnt is the LP burnt beside them (src/chain.js
// classifyLiquidityTx, from the Withdraw's lp_token_amount_in and the LP minted).
export const withdrawnLp = (e) => (isWithdraw(e) ? Math.max(0, -(e.lpDelta ?? 0) - (e.lpBurnt ?? 0)) : 0);
export function burntLp(e) {
  if (e?.kind === 'remove' && !isWithdraw(e)) return -(e.lpDelta ?? 0);
  return (e?.kind === 'remove' || e?.kind === 'add') && e.lpBurnt > 0 ? e.lpBurnt : 0;
}

// The LP withdrawn for good: the creator's Withdraws less what the creator deposited after the creation, plus
// other wallets' Withdraws less what they deposited. A wallet that deposits and takes its deposit back has
// taken out none of the LP made at the creation.
export const netWithdrawn = (h) => Math.max(0, (h?.creatorWithdrawn ?? 0) - (h?.creatorAdded ?? 0)) + Math.max(0, (h?.otherWithdrawn ?? 0) - (h?.otherAdded ?? 0));
const creatorNet = (h) => Math.max(0, (h?.creatorWithdrawn ?? 0) - (h?.creatorAdded ?? 0));

// The pool's creation: an add with PumpSwap's create_pool instruction for this LP mint (entries read with
// their instructions carry `create`), else, for entries without it, an add the pool's creator signed.
const isCreation = (e) => e?.kind === 'add' && (typeof e.create === 'boolean' ? e.create : e.byCreator === true);

// What a run of classified LP-mint transactions shows, in raw LP units. complete: every transaction from the
// pool's creation is in entries; start: the LP mint supply before the oldest entry (0 at the creation).
// fromCreation also needs every entry to have a block time and the oldest to be the creation: an RPC that
// has dropped a pool's older transactions returns a short or empty list that looks complete.
// added: all LP minted; withdrawn: all LP Withdraws took back; burnt: all LP burnt. creatorAdded: what the
// creator deposited after the creation (the creation is the oldest entry when it is one).
export function lpHistory(entries, { complete = false, start = null } = {}) {
  const list = (entries || []).filter(Boolean);
  const timed = list.every((e) => Number.isFinite(e.at));
  const oldest = timed ? list.reduce((a, e) => (!a || e.at < a.at ? e : a), null) : null;
  const creation = isCreation(oldest) ? oldest : null;
  const out = {
    creatorWithdrawn: 0, otherWithdrawn: 0, creatorAdded: 0, otherAdded: 0, added: 0, withdrawn: 0, burnt: 0, removes: 0,
    fromCreation: !!complete && start === 0 && !!creation,
  };
  for (const e of list) {
    if (!Number.isFinite(e.lpDelta)) continue;
    out.burnt += burntLp(e);
    if (e.kind === 'remove') {
      out.removes++;
      const w = withdrawnLp(e);
      out.withdrawn += w;
      if (e.byCreator) out.creatorWithdrawn += w;
      else out.otherWithdrawn += w;
    } else if (e.kind === 'add') {
      const made = e.lpDelta + burntLp(e);
      out.added += made;
      if (!e.byCreator) out.otherAdded += made;
      else if (e !== creation) out.creatorAdded += made;
    }
  }
  return out;
}

// A history from the creation that adds up to the LP mint supply read: the LP made and not withdrawn by
// its own count (lp_supply - 100), else null. The pool account, the LP mint and the history are read in
// separate calls, so a transaction can land between them. The history is read last: when its LP mint
// supply matches the one read, its lp_supply stands and an older lp_supply read is set aside. When it
// does not match, a transaction landed after the mint read, or the history missed one: it decides nothing.
function wholeLeft(history, mintSupply) {
  if (!history?.fromCreation || ![history.added, history.withdrawn, history.burnt].every(Number.isFinite)) return null;
  const left = history.added - history.withdrawn;
  const m = num(mintSupply);
  return left >= 0 && (m === null || left - history.burnt === m) ? left : null;
}

// lpSupply: the pool account's lp_supply (null when only the history is at hand). mintSupply: the LP mint's
// supply. earlierLpSupply: an lp_supply read earlier (lp_supply only falls by a Withdraw), used only when no
// LP is in supply. history: lpHistory() of LP-mint transactions read with mintSupply as the supply now.
// Returns {state, burnt, withdrawnShare, from, whole}:
// - state: 'open' (LP in supply), 'withdrawn', 'burned' (no LP in supply, under 95% of it withdrawn) or
//   'unclear' (no LP in supply, and nothing read tells a pull after a small burn from a burnt pool); null
//   when the reads needed are missing;
// - burnt: LP units burnt; withdrawnShare: at least this share of all LP made was withdrawn (a lower bound
//   unless whole); from: what decided it; whole: a history from the creation that matches the reads decided.
// Anyone can deposit and withdraw again, and that must not read as a pull. So from a partial history only
// Withdraws the creator signed count, less what the creator deposited after the creation. A history from the
// creation also counts what other wallets withdrew beyond what they deposited: LP the creator passed on,
// withdrawn all the same. An earlier lp_supply read
// does not know the signer: a withdrawn state that rests on it (from 'earlier') is a lead to read, not a
// finding (src/creators.js reads the history before counting it).
export function lpState({ lpSupply, mintSupply = null, earlierLpSupply = null, history = null } = {}) {
  const m = num(mintSupply);
  const hLeft = wholeLeft(history, m);
  const L = num(lpSupply) ?? (hLeft !== null ? LOCKED_LP + hLeft : null);
  if (L === null) return NONE;
  if (L <= LOCKED_LP) return { state: 'withdrawn', burnt: 0, withdrawnShare: 1, from: 'lp_supply', whole: false };
  if (m === null) return NONE;
  const whole = hLeft !== null;
  const left = whole ? hLeft : L - LOCKED_LP; // LP made and not withdrawn: in supply or burnt
  const burnt = Math.max(0, left - m);
  const shareOf = (out) => (out > 0 ? out / (out + left) : 0);
  const res = (state, from, withdrawnShare) => ({ state, burnt, withdrawnShare, from, whole: whole && from === 'history' });
  const byCreator = history ? creatorNet(history) : 0;
  if (m > 0) {
    // LP in supply: open, unless the creator's own withdraws took 95% of it.
    const share = shareOf(byCreator);
    return share >= PULLED_SHARE ? res('withdrawn', 'history', share) : res('open', 'mint', share);
  }
  if (whole) {
    // Withdraws by other wallets, less what they deposited: LP the creator passed on before a pull.
    const share = shareOf(netWithdrawn(history));
    return res(share >= PULLED_SHARE ? 'withdrawn' : 'burned', 'history', share);
  }
  const fromEarlier = num(earlierLpSupply) !== null ? Math.max(0, earlierLpSupply - L) : 0;
  const [seen, by] = byCreator >= fromEarlier ? [byCreator, 'history'] : [fromEarlier, 'earlier'];
  const share = shareOf(seen);
  return share >= PULLED_SHARE ? res('withdrawn', by, share) : res('unclear', seen > 0 ? by : 'mint', share);
}
