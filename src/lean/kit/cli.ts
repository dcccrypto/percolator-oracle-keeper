/**
 * lean/kit/cli.ts — thin CLI entry point for the one-command devnet keeper kit.
 */
import { KitRefusalError, classifyCliError, formatUsage, parseKitArgs, runKeeperKit } from "./kit.ts";

process.title = "percolator-keeper";

async function main(): Promise<void> {
  const opts = parseKitArgs(process.argv.slice(2), process.env);
  if (opts.helpOnly) {
    console.log(formatUsage());
    return;
  }
  await runKeeperKit(opts);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    const msg = classifyCliError(err);
    console.error(`keeper-kit: ${msg}`);
    process.exit(err instanceof KitRefusalError ? 2 : 1);
  });
