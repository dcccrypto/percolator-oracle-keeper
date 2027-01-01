/**
 * The one way to a price key, for the price robots and the order servers (the same file in percolator-oracle-keeper `src/lean/signer.ts`). A process asks for a signature and never sees where the key lies:
 *   { keyFile }                                  a key file (devnet; a host that keeps the key as a secret of its own writes it to one)
 *   { kms: { keyId, region, address } }          AWS KMS, key spec ECC_NIST_EDWARDS25519. The key can not leave it; `address` is the key's address in the set and is checked at the start
 * Every signature is checked here before it is used. What fails, fails: there is no second key to fall back to.
 */
import fs from "node:fs";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { Keypair, PublicKey, type Transaction } from "@solana/web3.js";

export interface Signer { readonly publicKey: PublicKey; /** where the key lies, for logs */ readonly label: string; sign(message: Uint8Array): Promise<Uint8Array> }
export class SignerError extends Error { constructor(why: string, /** trying again may help */ public again = false) { super(`signer: ${why}`); } }

const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const good = (sig: Uint8Array, msg: Uint8Array, key: PublicKey) => sig.length === 64 && verify(null, msg, createPublicKey({ key: Buffer.concat([SPKI, key.toBuffer()]), format: "der", type: "spki" }), sig);

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
export const local = (k: Keypair, label = "file"): Signer => { const key = createPrivateKey({ key: Buffer.concat([PKCS8, k.secretKey.subarray(0, 32)]), format: "der", type: "pkcs8" }); return { publicKey: k.publicKey, label, sign: async (m) => new Uint8Array(sign(null, m, key)) }; };

/** `tx` as it goes to a node, signed by its only signer */
export async function signedBy(by: Signer, tx: Transaction): Promise<Buffer> { tx.addSignature(by.publicKey, Buffer.from(await by.sign(tx.serializeMessage()))); return tx.serialize(); }

/** the two calls of KMS that we use, as the SDK has them. `cut`: nobody waits for the answer any more, so the request ends and its connection is free */
export interface Kms {
  getPublicKey(a: { KeyId: string }, cut?: AbortSignal): Promise<{ PublicKey?: Uint8Array; KeySpec?: string; KeyUsage?: string }>;
  sign(a: { KeyId: string; Message: Uint8Array; MessageType: "RAW"; SigningAlgorithm: "ED25519_SHA_512" }, cut?: AbortSignal): Promise<{ Signature?: Uint8Array }>;
}
const AGAIN = new Set(["ThrottlingException", "KMSInternalException", "DependencyTimeoutException", "KeyUnavailableException", "TimeoutError", "ServiceUnavailable", "InternalFailure", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED"]);
/** only the name of an error goes on: its text can quote the request */
const named = (e: any, what: string) => { if (e instanceof SignerError) return e; const x = String(e?.name && e.name !== "Error" && e.name !== "TypeError" ? e.name : e?.code ?? e?.cause?.code ?? "error"), n = /^[A-Za-z_]{1,60}$/.test(x) ? x : "error"; return new SignerError(`KMS ${what}: ${n}`, AGAIN.has(n)); };

/** A key in KMS. `tries`: how often a call that was held up is made; a signature that takes longer than `ms` comes too late for a fill anyway. `startMs`: as long a call may take at the start, when the client has no connection and no credentials yet */
export async function kms(api: Kms, keyId: string, address: string, o: { ms?: number; tries?: number; startMs?: number } = {}): Promise<Signer> {
  const usual = o.ms ?? 1_000, tries = o.tries ?? 2; let ms = o.startMs ?? usual;
  const call = async <T>(what: string, f: (cut: AbortSignal) => Promise<T>): Promise<T> => { for (let i = 1; ; i++) { let t: any; const cut = new AbortController(); try { return await Promise.race([f(cut.signal), new Promise<never>((_, no) => { t = setTimeout(() => { no(new SignerError(`KMS ${what}: no answer in ${ms} ms`, true)); cut.abort(); }, ms); })]); } catch (e) { const x = named(e, what); if (!x.again || i >= tries) throw x; } finally { clearTimeout(t); } } };
  const k = await call("GetPublicKey", (cut) => api.getPublicKey({ KeyId: keyId }, cut)), der = Buffer.from(k.PublicKey ?? []);
  if (k.KeySpec !== "ECC_NIST_EDWARDS25519" || k.KeyUsage !== "SIGN_VERIFY" || der.length !== 44 || !der.subarray(0, 12).equals(SPKI)) throw new SignerError("KMS: not an Ed25519 key for signing");
  const publicKey = new PublicKey(der.subarray(12)); if (publicKey.toBase58() !== address) throw new SignerError(`KMS: the key's address is ${publicKey.toBase58()}, not ${/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) ? address : "what the settings say, which is no address"}`);
  const signs = async (m: Uint8Array) => { if (m.length > 4096) throw new SignerError("KMS: over 4096 bytes"); const { Signature: s } = await call("Sign", (cut) => api.sign({ KeyId: keyId, Message: m, MessageType: "RAW", SigningAlgorithm: "ED25519_SHA_512" }, cut)); if (!s || !good(s, m, publicKey)) throw new SignerError("KMS: not a signature of this key"); return Uint8Array.from(s); };
  await signs(Buffer.from("PLSIGNER1/self-test")); ms = usual; return { publicKey, label: "kms", sign: signs };
}

/** The real one. Its credentials are the role of the machine; none is read here. `endpoint`: a stand-in on this machine (tests), asked in KMS' own JSON without credentials */
export async function awsKms(region: string, endpoint?: string): Promise<Kms> {
  if (endpoint) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) throw new SignerError("a stand-in for KMS must be on this machine"); // no message ever goes to a stranger's address
    const ask = async (what: string, body: any, signal?: AbortSignal) => { const r = await fetch(endpoint, { method: "POST", ...(signal ? { signal } : {}), headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `TrentService.${what}` }, body: JSON.stringify(body) }), x: any = await r.json(); if (!r.ok) throw Object.assign(new Error(), { name: String(x.__type ?? "error") }); return x; };
    return { getPublicKey: async (a, cut) => { const x = await ask("GetPublicKey", a, cut); return { ...x, PublicKey: Buffer.from(x.PublicKey, "base64") }; }, sign: async (a, cut) => { const x = await ask("Sign", { ...a, Message: Buffer.from(a.Message).toString("base64") }, cut); return { Signature: Buffer.from(x.Signature, "base64") }; } };
  }
  const name = "@aws-sdk/client-kms", sdk: any = await import(name).catch(() => { throw new SignerError(`${name} is not installed`); }), c = new sdk.KMSClient({ region, maxAttempts: 1 });
  return { getPublicKey: (a, abortSignal) => c.send(new sdk.GetPublicKeyCommand(a), { abortSignal }), sign: (a, abortSignal) => c.send(new sdk.SignCommand(a), { abortSignal }) };
}

/** for a caller that has the key itself */ export const signerFrom = (k: Keypair | Signer): Signer => ("secretKey" in k ? local(k) : k);

export type KeyPlace = { keyFile?: string; kms?: { keyId: string; region: string; address: string; endpoint?: string } };
/** exactly one place */
export async function signerOf(p: KeyPlace): Promise<Signer> {
  if (!p.keyFile === !p.kms) throw new SignerError("say `keyFile` or `kms`, one of the two");
  if (p.kms) { const { keyId, region, address, endpoint } = p.kms; if (!keyId || !address || (!region && !endpoint)) throw new SignerError("kms: keyId, region and address"); return kms(await awsKms(region, endpoint), keyId, address); }
  let k: Keypair; try { k = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p.keyFile!, "utf8")))); } catch { throw new SignerError("the key file does not read as one"); } return local(k);
}
