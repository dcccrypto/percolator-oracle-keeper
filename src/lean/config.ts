/**
 * lean/config.ts — Lean keeper configuration: the deployment manifest (Toly's `lean-v2-deploy` manifest shape) plus env.
 *
 * Pure: no RPC, no file reads (callers pass the parsed manifest and `process.env`). Every error is a config mistake that
 * must be loud at boot, never a runtime surprise.
 *
 *   LEAN_MANIFEST            path of the deployment manifest (read by the entry point)
 *   LEAN_CLUSTER             local | devnet | mainnet (alias mainnet-beta)  (default: the manifest's `cluster` / `network`, except mainnet: explicit only; "local" = a loopback simnet)
 *   LEAN_SYMBOLS             comma list restricting the manifest's markets
 *   LEAN_PRICE_SOURCE        pyth | mock              (default pyth; mock = test/devnet feed writer, refused on mainnet)
 *   LEAN_LIQ_MODE            takeover | bankrupt-only (default takeover when the manifest names a takeover portfolio)
 *   LEAN_ROLE                all | price | crank | relay | rc (rc = the RiskController permissionless cranks only, needs manifest.riskController or LEAN_RC_FILE; relay = the FeedRelay markets only: their crank + liquidation; default all; price = oracle pushes only, crank = refresh/liquidate only: two
 *                            independent processes, as the v2.2 keeper's KEEPER_ROLE=pusher)
 *   LEAN_POLL_MS             liquidation/refresh tick interval (default 2000)
 *   LEAN_PRICE_POLL_MS       price tick interval per market (default 1000)
 *   LIQ_PORTFOLIO / LIQ_PORTFOLIOS (comma list, at most 64) takeover portfolios (8 leg slots each, slices are not unloaded); LIQ_PORTFOLIO_LONG / LIQ_PORTFOLIOS_LONG: portfolios that take over
 *   LONG legs only, LIQ_PORTFOLIO_SHORT / LIQ_PORTFOLIOS_SHORT: SHORT legs only (a side-locked pool: the opposite side is never starved by what a portfolio already holds)
 *   LEAN_DISCOVER_MS         portfolio re-discovery interval (default 10000 on mainnet, else 30000); LEAN_DISCOVERY=legs|dex (dex = one scan of the dex; default on mainnet, else legs)
 */
import { PublicKey } from "@solana/web3.js";
import type { CoreRules } from "./vendor/percolator-cli/lean/liquidator.js";

/** upper bound of LIQ_PORTFOLIOS */
export const MAX_TAKEOVER_PORTFOLIOS = 64;

export type LeanCluster = "local" | "devnet" | "mainnet";
export type LeanPriceSource = "pyth" | "mock";
export type LeanRole = "all" | "price" | "crank" | "relay" | "rc" | "user";

export interface LeanMarketCfg {
  symbol: string;
  market: PublicKey;
  /** oracle_adapter config account + the price account it reads (manifest.pythOracle.markets[SYM]) */
  adapterCfg: PublicKey | null;
  feedAccount: PublicKey | null;
  /** hex Pyth feed id */
  feedId: string | null;
  /** Pyth push-oracle shard of feedAccount (manifest pythOracle.markets.SYM.shardId); null = derive (0 for sponsored feeds, else our shard 7) */
  shardId: number | null;
}

/** FeedRelay mode-1 markets (manifest `feedRelay` or the file named by LEAN_RELAY_FILE): { program, markets: [{ name, symbol, cfg, market }] } */
export interface LeanRelayCfg { program: PublicKey; markets: { name: string; symbol: string; cfg: PublicKey; market: PublicKey }[] }

/** user-token markets (manifest `userMarkets` or the file named by LEAN_ADAPTER_FILE; role `user` only): { program (oracle adapter), pushfeed, set, markets: [{ name, cfg, market, feed }] } */
export interface LeanUserCfg { program: PublicKey; pushfeed: PublicKey; set: PublicKey; markets: { name: string; cfg: PublicKey; market: PublicKey; feed: PublicKey }[] }

/** RiskController v8 markets (manifest `riskController` or the file named by LEAN_RC_FILE): { program, markets: [{ name, cfg }] }; the rest is read from the RiskCfg */
export interface LeanRcCfg { program: PublicKey; markets: { name: string; cfg: PublicKey }[] }

export interface LeanKeeperConfig {
  cluster: LeanCluster;
  percolator: PublicKey;
  dex: PublicKey;
  oracleAdapter: PublicKey | null;
  markets: LeanMarketCfg[];
  /** takeover portfolios (mode 1) named by the manifest or LIQ_PORTFOLIO* env */
  takeoverPortfolios: PublicKey[];
  /** takeover portfolio (base58) -> the side it takes over (LIQ_PORTFOLIO[S]_LONG / _SHORT); a portfolio not listed has no role (it serves either side where the program accepts it, after the tagged ones) */
  takeoverSides: Map<string, "long" | "short">;
  /** our own portfolios whose winning legs are refreshed (prize / LP portfolios) */
  ownPortfolios: string[];
  priceSource: LeanPriceSource;
  role: LeanRole;
  liqMode: "takeover" | "bankrupt-only";
  /** the liquidation health test of the deployed Core (manifest `coreRules`) */
  coreRules: CoreRules;
  pollMs: number;
  pricePollMs: number;
  discoverMs: number;
  discovery: "legs" | "dex";
  /** LEAN_SNAPSHOT=active|full (default: active with dex discovery) */
  snapshot: "active" | "full" | null;
  /** keeper identity in logs / health */
  name: string;
  relay: LeanRelayCfg | null;
  rc: LeanRcCfg | null;
  /** the markets of role `user`; absent in every other role */
  user?: LeanUserCfg | null;
}

function envNum(env: Readonly<Record<string, string | undefined>>, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number in [${min}, ${max}], got "${raw}"`);
  return v;
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const pk = (v: unknown, what: string): PublicKey => {
  if (typeof v !== "string" || !B58.test(v)) throw new Error(`manifest: ${what} is not a base58 public key`);
  return new PublicKey(v);
};

export function parseLeanCluster(raw: string | undefined, manifestCluster: unknown): LeanCluster {
  const v = (raw ?? (typeof manifestCluster === "string" ? manifestCluster : "")).trim().toLowerCase();
  if (v === "local" || v === "devnet" || v === "mainnet") return v;
  if (v === "mainnet-beta") return "mainnet"; // the stack manifests' and Solana's name for the same cluster
  if (v === "") throw new Error("LEAN_CLUSTER (local | devnet | mainnet | mainnet-beta) is required: the manifest names no cluster");
  throw new Error(`LEAN_CLUSTER must be local | devnet | mainnet (alias mainnet-beta), got "${v}"`);
}

/** Manifest key `coreRules`: missing = leg-v1 (the Core of today); anything but the two known names is refused, never read as the default. */
export function parseCoreRules(raw: unknown): CoreRules {
  if (raw === undefined) return "leg-v1";
  if (raw === "leg-v1" || raw === "portfolio-v1") return raw;
  throw new Error(`manifest: coreRules must be leg-v1 | portfolio-v1, got ${JSON.stringify(raw)}`);
}

export function loadLeanConfig(manifest: any, env: Readonly<Record<string, string | undefined>>): LeanKeeperConfig {
  if (!manifest || typeof manifest !== "object") throw new Error("manifest is not an object");
  const cluster = parseLeanCluster(env.LEAN_CLUSTER, manifest.cluster ?? manifest.network);
  const percolator = pk(manifest.percolator, "percolator");
  const dex = pk(manifest.dex, "dex");
  const want = (env.LEAN_SYMBOLS ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const markets: LeanMarketCfg[] = [];
  for (const [sym, v] of Object.entries<any>(manifest.markets ?? {})) {
    if (!v?.market) continue;
    const S = sym.toUpperCase();
    if (want.length && !want.includes(S)) continue;
    const po = manifest.pythOracle?.markets?.[sym] ?? manifest.pythOracle?.markets?.[S];
    markets.push({
      symbol: S,
      market: pk(v.market, `markets.${sym}.market`),
      adapterCfg: v.adapterCfg ? pk(v.adapterCfg, `markets.${sym}.adapterCfg`) : po?.adapterCfg ? pk(po.adapterCfg, `pythOracle.markets.${sym}.adapterCfg`) : null,
      feedAccount: po?.priceFeedAccount ? pk(po.priceFeedAccount, `pythOracle.markets.${sym}.priceFeedAccount`) : null,
      feedId: typeof po?.feedId === "string" ? po.feedId.replace(/^0x/, "") : null,
      shardId: Number.isInteger(po?.shardId) && po.shardId >= 0 && po.shardId <= 0xffff ? po.shardId : null,
    });
  }
  if (!markets.length) throw new Error(`manifest has no market${want.length ? ` for LEAN_SYMBOLS=${want.join(",")}` : ""}`);

  const priceSource = (env.LEAN_PRICE_SOURCE ?? "pyth").trim().toLowerCase();
  if (priceSource !== "pyth" && priceSource !== "mock") throw new Error(`LEAN_PRICE_SOURCE must be pyth | mock, got "${priceSource}"`);
  if (priceSource === "mock" && cluster === "mainnet") throw new Error("LEAN_PRICE_SOURCE=mock is a test fixture and is refused on mainnet");
  if (priceSource === "mock" && manifest.feedRelay && cluster !== "local") throw new Error("LEAN_PRICE_SOURCE=mock with feedRelay markets is local-only: FeedRelay v3 refuses mock_pyth (979/981), use LEAN_PRICE_SOURCE=pyth on devnet");
  if (!["crank", "relay", "rc", "user"].includes((env.LEAN_ROLE ?? "all").trim().toLowerCase())) for (const m of markets) if (!m.adapterCfg || !m.feedAccount) throw new Error(`market ${m.symbol}: the manifest names no oracle adapter config / price feed account (pythOracle.markets.${m.symbol})`);

  const role = (env.LEAN_ROLE ?? "all").trim().toLowerCase();
  if (role !== "all" && role !== "price" && role !== "crank" && role !== "relay" && role !== "rc" && role !== "user") throw new Error(`LEAN_ROLE must be all | price | crank | relay | rc | user, got "${role}"`);
  if (role === "relay" && !manifest.feedRelay) throw new Error("LEAN_ROLE=relay needs manifest.feedRelay (or LEAN_RELAY_FILE)");

  // Strangers choose the token, the price and the life of a user market, so it shares nothing with the others: no tick budget, no read, no takeover capital (ROOTCAUSE in docs/lean-user-markets.md).
  if (role === "user" ? !manifest.userMarkets || !!manifest.feedRelay || !!manifest.riskController : !!manifest.userMarkets) throw new Error("user markets (LEAN_ADAPTER_FILE) are served by LEAN_ROLE=user and by nothing else, and that role serves nothing else");
  if (role === "rc" && !manifest.riskController) throw new Error("LEAN_ROLE=rc needs manifest.riskController (or LEAN_RC_FILE)");
  // LIQ_PORTFOLIOS: comma list of takeover portfolios. One takeover portfolio has 8 leg slots and a taken-over slice is never unloaded by this keeper, so after 8 takeovers it is full
  // ("takeover impossible: the takeover portfolio has no free leg slot"); a keeper that serves N markets needs enough portfolios for the takeovers it may have to hold (the liquidator picks one with a free slot).
  // SIDES (keeper-takeover-1222): Liquidate mode 1 credits the VICTIM's side to the takeover portfolio, and the program refuses a portfolio that holds the opposite side on that market
  // (TradeAndLiqOps.lean:324), so one pool shared by both sides ends up holding one side only and the other side is starved. LIQ_PORTFOLIO_LONG / LIQ_PORTFOLIOS_LONG name portfolios that only
  // take over LONG legs (they hold longs), LIQ_PORTFOLIO_SHORT / LIQ_PORTFOLIOS_SHORT only SHORT legs (manifest liquidator.portfolios.long / .short likewise, when no LIQ_PORTFOLIO* env is set).
  // A portfolio named plainly (LIQ_PORTFOLIO, LIQ_PORTFOLIOS, manifest shared) has no role: it serves either side wherever the program accepts it (not the opposite side on a market it holds), after the tagged ones.
  const csv = (x: string | undefined) => (x ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const nonEmpty = (x: string | undefined): x is string => !!x && x.trim() !== "";
  const liqList = csv(env.LIQ_PORTFOLIOS);
  const longEnv = [env.LIQ_PORTFOLIO_LONG, ...csv(env.LIQ_PORTFOLIOS_LONG)].filter(nonEmpty), shortEnv = [env.LIQ_PORTFOLIO_SHORT, ...csv(env.LIQ_PORTFOLIOS_SHORT)].filter(nonEmpty);
  const liqEnv = [env.LIQ_PORTFOLIO, ...longEnv, ...shortEnv, ...liqList].filter(nonEmpty);
  const lp = manifest.liquidator?.portfolios ?? {};
  const str = (x: unknown): x is string => typeof x === "string" && x.length > 0;
  const liqMani = [lp.shared, lp.long, lp.short].filter(str);
  const sideEntries: [string, "long" | "short"][] = liqEnv.length ? [...longEnv.map((k): [string, "long"] => [k, "long"]), ...shortEnv.map((k): [string, "short"] => [k, "short"])]
    : [...(str(lp.long) ? [[lp.long, "long"] as [string, "long"]] : []), ...(str(lp.short) ? [[lp.short, "short"] as [string, "short"]] : [])];
  const takeoverSides = new Map<string, "long" | "short">();
  for (const [k, sd] of sideEntries) {
    const key = pk(k.trim(), "takeover portfolio").toBase58(), was = takeoverSides.get(key);
    if (was && was !== sd) throw new Error(`takeover portfolio ${key} is named both long and short (LIQ_PORTFOLIO[S]_LONG / LIQ_PORTFOLIO[S]_SHORT): a portfolio takes over one side only`);
    takeoverSides.set(key, sd);
  }
  // a stranger chose the token and its pools: our capital never takes a position on a user market, whatever the environment names
  const takeoverPortfolios = role === "user" ? [] : [...new Set((liqEnv.length ? liqEnv : liqMani).map((x) => x.trim()))].map((k) => pk(k, "takeover portfolio"));
  if (takeoverPortfolios.length > MAX_TAKEOVER_PORTFOLIOS) throw new Error(`${takeoverPortfolios.length} takeover portfolios configured, at most ${MAX_TAKEOVER_PORTFOLIOS} (all are read every tick)`);
  const modeRaw = (role === "user" ? "bankrupt-only" : env.LEAN_LIQ_MODE ?? (takeoverPortfolios.length ? "takeover" : "bankrupt-only")).trim().toLowerCase();
  if (modeRaw !== "takeover" && modeRaw !== "bankrupt-only") throw new Error(`LEAN_LIQ_MODE must be takeover | bankrupt-only, got "${modeRaw}"`);
  if (modeRaw === "takeover" && !takeoverPortfolios.length) throw new Error("LEAN_LIQ_MODE=takeover needs a takeover portfolio (manifest liquidator.portfolios or LIQ_PORTFOLIO)");

  const pz = manifest.prizes ?? {};
  const own = [...Object.values(pz), pz.cross?.portfolio, manifest.ammVault?.lpPortfolio].filter((x): x is string => typeof x === "string" && B58.test(x))
    .filter((k) => !markets.some((m) => m.market.toBase58() === k));
  const ownOverride = (env.OWN_PORTFOLIOS ?? "").trim();

  let user: LeanUserCfg | null = null;
  if (manifest.userMarkets) {
    const u = manifest.userMarkets;
    if (!Array.isArray(u.markets) || !u.markets.length) throw new Error("manifest.userMarkets names no markets");
    user = { program: pk(u.program, "userMarkets.program"), pushfeed: pk(u.pushfeed, "userMarkets.pushfeed"), set: pk(u.set, "userMarkets.set"), markets: u.markets.map((x: any, i: number) => ({
      name: typeof x?.name === "string" && x.name ? x.name : `user${i}`, cfg: pk(x?.cfg, `userMarkets.markets[${i}].cfg`), market: pk(x?.market, `userMarkets.markets[${i}].market`), feed: pk(x?.feed, `userMarkets.markets[${i}].feed`) })) };
  }

  let relay: LeanRelayCfg | null = null;
  if (manifest.feedRelay) {
    const fr = manifest.feedRelay;
    const rm = Array.isArray(fr.markets) ? fr.markets : [];
    if (!rm.length) throw new Error("manifest.feedRelay names no markets");
    relay = { program: pk(fr.program, "feedRelay.program"), markets: rm.map((x: any, i: number) => ({
      name: typeof x?.name === "string" && x.name ? x.name : `relay${i}`, symbol: String(x?.symbol ?? x?.name ?? "").toUpperCase(),
      cfg: pk(x?.cfg, `feedRelay.markets[${i}].cfg`), market: pk(x?.market, `feedRelay.markets[${i}].market`) })) };
    for (const x of relay.markets) if (!x.symbol) throw new Error(`feedRelay market ${x.name}: no symbol`);
  }

  let rc: LeanRcCfg | null = null;
  if (manifest.riskController) {
    const x = manifest.riskController, rm = Array.isArray(x.markets) ? x.markets : [];
    if (!rm.length) throw new Error("manifest.riskController names no markets");
    rc = { program: pk(x.program, "riskController.program"), markets: rm.map((y: any, i: number) => ({ name: typeof y?.name === "string" && y.name ? y.name : `rc${i}`, cfg: pk(y?.cfg, `riskController.markets[${i}].cfg`) })) };
  }

  return {
    cluster, percolator, dex,
    oracleAdapter: manifest.oracleAdapter ? pk(manifest.oracleAdapter, "oracleAdapter") : null,
    markets,
    takeoverPortfolios,
    takeoverSides,
    ownPortfolios: ownOverride.toLowerCase() === "off" ? [] : ownOverride ? ownOverride.split(",").map((s) => s.trim()).filter(Boolean) : [...new Set(own)],
    priceSource: priceSource as LeanPriceSource,
    role: role as LeanRole,
    liqMode: modeRaw as "takeover" | "bankrupt-only",
    coreRules: parseCoreRules(manifest.coreRules),
    pollMs: envNum(env, "LEAN_POLL_MS", 2_000, 250, 600_000),
    pricePollMs: envNum(env, "LEAN_PRICE_POLL_MS", 1_000, 200, 600_000),
    // role user: one scan per market and leg slot would be 1,600 getProgramAccounts for 200 markets
    // a leg opened and bankrupt between two discoveries is never seen, so mainnet looks every 10 s with ONE scan of the dex; the other clusters run on shared free endpoints
    discoverMs: envNum(env, "LEAN_DISCOVER_MS", cluster === "mainnet" ? 10_000 : 30_000, 1_000, 86_400_000),
    discovery: (env.LEAN_DISCOVERY ?? (cluster === "mainnet" || role === "user" ? "dex" : "legs")).trim().toLowerCase() === "dex" ? "dex" : "legs",
    snapshot: (env.LEAN_SNAPSHOT ?? "").trim().toLowerCase() === "active" ? "active" : (env.LEAN_SNAPSHOT ?? "").trim().toLowerCase() === "full" ? "full" : null,
    name: env.LEAN_KEEPER_NAME?.trim() || "lean-keeper",
    relay,
    rc,
    ...(user ? { user } : {}),
  };
}
