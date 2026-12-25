/**
 * Moving a seat of the price pushers to another key while the set keeps three live keys the whole time.
 * The program needs `2k > live keys` (k = 2: at most 3), takes one pending change per set, and a new key waits `addDelaySlots` (about a day).
 * `Propose` needs only a free index, so the new key is proposed while the three old ones work. When it is due, `RemoveKey` and `Apply` go in ONE
 * transaction: the old key counts until the slot the new one does. Removing first and proposing after would leave two keys, and two of two, for a day.
 */
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { applySet, cancelSet, KEYS_MAX, KIND, parseSet, proposeAddKey, removeKey, SET_SIZE } from "./client.ts";

export interface SetView {
  nLive: number; k: bigint;
  keys: { idx: number; key: PublicKey; live: boolean }[];
  pending?: { kind: number; idx: number; key: PublicKey; effectiveSlot: bigint };
}
export function setView(data: Buffer): SetView {
  if (data.length !== SET_SIZE) throw new Error("not a PushFeed set account");
  const s = parseSet(data);
  return {
    nLive: s.nLive, k: s.params.k,
    keys: s.keys.map((k, idx) => ({ idx, key: k.key, live: k.live })),
    ...(s.pending.kind ? { pending: { kind: s.pending.kind, idx: s.pending.idx, key: new PublicKey(s.pending.payload.subarray(0, 32)), effectiveSlot: s.pending.effectiveSlot } } : {}),
  };
}
export interface Ids { program: PublicKey; set: PublicKey; admin: PublicKey }

/** Propose `key` at the free index `idx`. Nothing about the live keys changes until it is due. */
export function planAdd(ids: Ids, data: Buffer, a: { idx: number; key: PublicKey }): TransactionInstruction[] {
  const v = setView(data);
  if (v.pending) throw new Error(`a change is pending already (index ${v.pending.idx}, due at slot ${v.pending.effectiveSlot}): swap or cancel it first`);
  if (!Number.isInteger(a.idx) || a.idx < 0 || a.idx >= KEYS_MAX || v.keys[a.idx]!.live) throw new Error(`index ${a.idx} is not free`);
  if (v.keys.some((k) => k.live && k.key.equals(a.key))) throw new Error("that key is live already");
  return [proposeAddKey(ids.program, { set: ids.set, admin: ids.admin, idx: a.idx, newKey: a.key })];
}

/** The pending key comes in and the key at `out` goes, in one transaction; `next` is proposed in the same one. `expect` = the key that must be pending. */
export function planSwap(ids: Ids, data: Buffer, nowSlot: bigint, a: { out: number; expect: PublicKey; next?: { idx: number; key: PublicKey } }): TransactionInstruction[] {
  const v = setView(data), p = v.pending;
  if (!p || p.kind !== KIND.addKey) throw new Error("no key is pending: propose it first (add)");
  if (!p.key.equals(a.expect)) throw new Error(`the pending key is ${p.key.toBase58()}, not ${a.expect.toBase58()}`);
  if (nowSlot < p.effectiveSlot) throw new Error(`due at slot ${p.effectiveSlot}, now ${nowSlot} (about ${Math.ceil(Number(p.effectiveSlot - nowSlot) * 0.4 / 3600)} h)`);
  if (!v.keys[a.out]?.live) throw new Error(`index ${a.out} has no live key to take out`);
  const ixs = [removeKey(ids.program, { set: ids.set, signer: ids.admin, idx: a.out }), applySet(ids.program, { set: ids.set })];
  if (a.next) {
    const { idx, key } = a.next;
    if (!Number.isInteger(idx) || idx < 0 || idx >= KEYS_MAX || idx === p.idx || (idx !== a.out && v.keys[idx]!.live)) throw new Error(`index ${idx} is not free after this swap`);
    if (key.equals(p.key) || v.keys.some((k) => k.live && k.idx !== a.out && k.key.equals(key))) throw new Error("that next key is live already");
    ixs.push(proposeAddKey(ids.program, { set: ids.set, admin: ids.admin, idx, newKey: key }));
  }
  return ixs;
}
export function planCancel(ids: Ids, data: Buffer): TransactionInstruction[] {
  if (!setView(data).pending) throw new Error("nothing is pending");
  return [cancelSet(ids.program, { set: ids.set, signer: ids.admin })];
}
