/** Audit trail: digest = sha256(JCS of the raw observations behind a Post); the observations are appended as one JSON line to `<dir>/<digest prefix>.jsonl`. */
import * as fs from "node:fs";
import * as path from "node:path";
import { jcs } from "./policy.ts";
import { sha256 } from "./batch.ts";
import type { MarketObs } from "./pusher-types.ts";

export interface BatchDoc { v: 1; pusher: string; tickSec: number; markets: MarketObs[] }
export const digestOf = (doc: BatchDoc): Buffer => sha256(jcs(doc));
export const archiveFile = (dir: string, digest: Buffer): string => path.join(dir, `${digest.toString("hex").slice(0, 8)}.jsonl`);
export function appendArchive(dir: string, digest: Buffer, doc: BatchDoc): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = archiveFile(dir, digest);
  fs.appendFileSync(f, JSON.stringify({ digest: digest.toString("hex"), doc }) + "\n");
  return f;
}
