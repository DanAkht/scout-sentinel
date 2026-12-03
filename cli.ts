/**
 * cli.ts — точка входа: node dist/cli.js <scan [--telegram] | check | loop>
 */
import { loadConfig } from "./config.js";
import { runCheckCommand, runScanCommand, SentinelLoop } from "./sentinel-runner.js";

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const cfg = loadConfig();
  switch (cmd) {
    case "scan":
      await runScanCommand(cfg, { telegram: args.includes("--telegram") });
      break;
    case "check":
      await runCheckCommand(cfg);
      break;
    case "loop":
      await new SentinelLoop(cfg).start();
      break;
    default:
      console.log("Использование: node dist/cli.js <scan [--telegram] | check | loop>");
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error("[fatal]", err instanceof Error ? err.message : err);
  process.exit(1);
});
