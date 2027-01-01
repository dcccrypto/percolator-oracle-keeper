/** The way to a price key (signer.ts), against a stand-in for KMS: the key signs or nothing is signed; nothing of a key or of a request is in an error. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createPublicKey, sign, createPrivateKey, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { awsKms, kms, local, signedBy, signerOf, SignerError, type Kms } from "./signer.ts";

const pem = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), k.secretKey.subarray(0, 32)]), format: "der", type: "pkcs8" }), spki = (k: Keypair) => createPublicKey(pem(k)).export({ format: "der", type: "spki" }) as Buffer;
/** `turns`: what the next calls of Sign do; then it signs */
function fake(k: Keypair, o: { pub?: object; turns?: (Error | "false" | "none" | "never")[] } = {}) { const turns = [...(o.turns ?? [])], seen: any[] = []; const api: Kms = { getPublicKey: async () => ({ PublicKey: spki(k), KeySpec: "ECC_NIST_EDWARDS25519", KeyUsage: "SIGN_VERIFY", ...o.pub }), sign: async (a) => { seen.push(a); const t = turns.shift(); if (t instanceof Error) throw t; if (t === "never") return new Promise(() => {}); return t === "none" ? {} : { Signature: t === "false" ? randomBytes(64) : sign(null, a.Message, pem(k)) }; } }; return { api, seen, then: (...t: typeof turns) => turns.push(...t) }; }
const named = (name: string, text = "arn:aws:kms:eu-west-1:111122223333:key/abc") => Object.assign(new Error(text), { name }), no = (re: RegExp) => (e: unknown) => e instanceof SignerError && re.test(e.message) && !/arn:|1111/.test(e.message);

test("a local key signs as web3.js does", async () => {
  const k = Keypair.generate(), t = new Transaction({ feePayer: k.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: k.publicKey, lamports: 1 })), s = await local(k).sign(t.serializeMessage()); t.sign(k);
  assert.deepEqual(Buffer.from(s), t.signature);
  const one = t.serialize(), bare = new Transaction({ feePayer: k.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(...t.instructions); assert.deepEqual(await signedBy(local(k), bare), one);
});
test("KMS: the same signature as the key itself; asked raw, for this key id", async () => {
  const k = Keypair.generate(), f = fake(k), s = await kms(f.api, "alias/p", k.publicKey.toBase58()), m = randomBytes(1100); assert.ok(s.publicKey.equals(k.publicKey)); assert.equal(s.label, "kms");
  assert.deepEqual(await s.sign(m), await local(k).sign(m)); assert.deepEqual({ ...f.seen.at(-1), Message: 0 }, { KeyId: "alias/p", Message: 0, MessageType: "RAW", SigningAlgorithm: "ED25519_SHA_512" });
  await assert.rejects(s.sign(new Uint8Array(4097)), no(/4096/));
});
test("KMS: another key, another kind of key, no key: it does not start", async () => {
  const k = Keypair.generate(), a = k.publicKey.toBase58(); await assert.rejects(kms(fake(Keypair.generate()).api, "p", a), no(/the key's address is/)); await assert.rejects(kms(fake(k).api, "p", "arn:aws:kms:eu-west-1:111122223333:key/abc"), no(/which is no address$/));
  for (const pub of [{ KeySpec: "ECC_NIST_P256" }, { KeyUsage: "KEY_AGREEMENT" }, { PublicKey: undefined }, { PublicKey: spki(k).subarray(0, 43) }, { PublicKey: Buffer.concat([randomBytes(12), spki(k).subarray(12)]) }]) await assert.rejects(kms(fake(k, { pub }).api, "p", a), no(/not an Ed25519 key/));
  await assert.rejects(kms(fake(k, { turns: ["false"] }).api, "p", a), no(/not a signature of this key/));
});
test("KMS: held up once, it signs; refused, silent or false, nothing is signed", async () => {
  const k = Keypair.generate(), f = fake(k), s = await kms(f.api, "p", k.publicKey.toBase58(), { ms: 40 }), m = randomBytes(9), good = await local(k).sign(m), n = () => f.seen.length;
  for (const e of [named("ThrottlingException"), named("KeyUnavailableException"), named("KMSInternalException"), "never" as const]) { f.then(e); assert.deepEqual(await s.sign(m), good); }
  f.then(named("arn:aws:kms:eu-west-1:111122223333:key/abc")); await assert.rejects(s.sign(m), no(/^signer: KMS Sign: error$/)); let was = n(); f.then(named("AccessDeniedException")); await assert.rejects(s.sign(m), no(/AccessDenied/)); assert.equal(n() - was, 1); was = n(); f.then("false"); await assert.rejects(s.sign(m), no(/not a signature/)); assert.equal(n() - was, 1);
  f.then("none"); await assert.rejects(s.sign(m), no(/not a signature/)); f.then("never", "never"); await assert.rejects(s.sign(m), no(/no answer in 40 ms/)); assert.deepEqual(await s.sign(m), good);
});
test("KMS: slow at the start it may be; afterwards a signature that is as slow is not waited for", async () => {
  const k = Keypair.generate(), f = fake(k), slow = <T>(x: Promise<T>) => new Promise<T>((r) => setTimeout(() => r(x), 150)), api: Kms = { getPublicKey: (a) => slow(f.api.getPublicKey(a)), sign: (a) => slow(f.api.sign(a)) }, a = k.publicKey.toBase58();
  await assert.rejects(kms(api, "p", a, { ms: 40 }), no(/GetPublicKey: no answer in 40 ms/)); const s = await kms(api, "p", a, { ms: 40, startMs: 5_000 }); await assert.rejects(s.sign(randomBytes(9)), no(/Sign: no answer in 40 ms/));
});
test("one place for a key, never two and never none", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signer-")), k = Keypair.generate(), keyFile = path.join(dir, "k"), at = { keyId: "p", region: "eu-west-1", address: "x" }; fs.writeFileSync(keyFile, JSON.stringify([...k.secretKey]), { mode: 0o600 });
  assert.ok((await signerOf({ keyFile })).publicKey.equals(k.publicKey)); await assert.rejects(signerOf({}), no(/one of the two/)); await assert.rejects(signerOf({ keyFile, kms: at }), no(/one of the two/)); await assert.rejects(signerOf({ kms: { ...at, address: "" } }), no(/keyId, region/));
  fs.writeFileSync(keyFile, "[1,2,SECRET]"); await assert.rejects(signerOf({ keyFile }), (e: Error) => e instanceof SignerError && !/SECRET/.test(e.message));
});
test("a stand-in is on this machine or it is not asked", async () => {
  for (const u of ["https://kms.example.com", "http://127.0.0.1.example.com:80", "http://127.0.0.1:80/x", "http://10.0.0.1:80"]) await assert.rejects(awsKms("r", u), no(/on this machine/));
  const k = Keypair.generate(), said: string[] = [], srv = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { const x = JSON.parse(b), what = String(q.headers["x-amz-target"]); said.push(what); if (said.length === 2) { r.statusCode = 400; r.end('{"__type":"ThrottlingException"}'); return; } r.end(JSON.stringify(what.endsWith("GetPublicKey") ? { PublicKey: spki(k).toString("base64"), KeySpec: "ECC_NIST_EDWARDS25519", KeyUsage: "SIGN_VERIFY" } : { Signature: sign(null, Buffer.from(x.Message, "base64"), pem(k)).toString("base64") })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); try { const s = await signerOf({ kms: { keyId: "p", region: "r", address: k.publicKey.toBase58(), endpoint: `http://127.0.0.1:${(srv.address() as any).port}` } }), m = randomBytes(20); assert.deepEqual(await s.sign(m), await local(k).sign(m)); assert.deepEqual(said, ["TrentService.GetPublicKey", "TrentService.Sign", "TrentService.Sign", "TrentService.Sign"]); } finally { srv.close(); }
});
test("the real client (@aws-sdk/client-kms) asks as KMS wants it and gets the signature", async () => {
  const k = Keypair.generate(), asked: any[] = [], srv = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { const x = JSON.parse(b), what = String(q.headers["x-amz-target"]); asked.push([what, x.KeyId, x.MessageType, x.SigningAlgorithm]); r.setHeader("content-type", "application/x-amz-json-1.1"); r.end(JSON.stringify(what.endsWith("GetPublicKey") ? { PublicKey: spki(k).toString("base64"), KeySpec: "ECC_NIST_EDWARDS25519", KeyUsage: "SIGN_VERIFY" } : { Signature: sign(null, Buffer.from(x.Message, "base64"), pem(k)).toString("base64") })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); const set = { AWS_ENDPOINT_URL_KMS: `http://127.0.0.1:${(srv.address() as any).port}`, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" }, was = Object.keys(set).map((n) => [n, process.env[n]] as const); Object.assign(process.env, set);
  try { const s = await signerOf({ kms: { keyId: "alias/p", region: "eu-west-1", address: k.publicKey.toBase58() } }), m = randomBytes(1172); assert.deepEqual(await s.sign(m), await local(k).sign(m)); assert.deepEqual(asked[0].slice(0, 2), ["TrentService.GetPublicKey", "alias/p"]); assert.deepEqual(asked.at(-1), ["TrentService.Sign", "alias/p", "RAW", "ED25519_SHA_512"]); }
  finally { srv.close(); for (const [n, v] of was) if (v === undefined) delete process.env[n]; else process.env[n] = v; }
});
test("the real client: a request that nobody waits for any more is ended, and a refusal for the rate is asked again by us only", async () => {
  const k = Keypair.generate(); let how = "sign", asked = 0, ended = 0; const srv = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { const x = JSON.parse(b); asked++; r.setHeader("content-type", "application/x-amz-json-1.1"); if (how === "silent") { r.on("close", () => ended++); return; } if (how === "busy") { r.statusCode = 400; r.end('{"__type":"ThrottlingException"}'); return; } r.end(JSON.stringify(x.Message ? { Signature: sign(null, Buffer.from(x.Message, "base64"), pem(k)).toString("base64") } : { PublicKey: spki(k).toString("base64"), KeySpec: "ECC_NIST_EDWARDS25519", KeyUsage: "SIGN_VERIFY" })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); const set = { AWS_ENDPOINT_URL_KMS: `http://127.0.0.1:${(srv.address() as any).port}`, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" }, was = Object.keys(set).map((n) => [n, process.env[n]] as const); Object.assign(process.env, set);
  try {
    const s = await kms(await awsKms("eu-west-1"), "alias/p", k.publicKey.toBase58(), { ms: 1_000, startMs: 10_000 }), m = randomBytes(20);
    how = "silent"; asked = 0; await assert.rejects(s.sign(m), no(/no answer in 1000 ms/)); for (let i = 0; ended < 2 && i < 100; i++) await new Promise((r) => setTimeout(r, 20)); assert.deepEqual([asked, ended], [2, 2]);
    how = "busy"; asked = 0; await assert.rejects(s.sign(m), no(/ThrottlingException/)); assert.equal(asked, 2); how = "sign"; assert.deepEqual(await s.sign(m), await local(k).sign(m));
  } finally { srv.closeAllConnections(); srv.close(); for (const [n, v] of was) if (v === undefined) delete process.env[n]; else process.env[n] = v; }
});
