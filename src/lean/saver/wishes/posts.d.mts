export interface Fill { sig: string; raw: string; by: string[]; order: string; seat: string; close: boolean; second: boolean; born: number; sentAt?: number; came: number; slot: number; wanted: number; sent: number; last: number; over: boolean; lost: boolean; known: boolean }
export class Posts {
  constructor(o: { cap?: number; burst?: number; now: () => number });
  readonly fills: Map<string, Fill>; readonly owed: Set<{ at: number }>; readonly n: Record<string, number>; room: number; readonly cap: number; slot: number;
  hand(raw: string): string | false | null | undefined;
  read(most?: number, first?: number | boolean): Promise<void>;
  confirmed(sig: string, err: unknown): void;
  status(sig: string, s: { confirmationStatus?: string; err?: unknown } | null, at?: number): void;
  failed(raw: string): void;
  alive(x: Fill, t: number): boolean;
  question(): string[];
  out(): () => void;
  next(): { fill: Fill; why: string } | { read: true; fill?: undefined } | undefined;
  clean(): void;
}
