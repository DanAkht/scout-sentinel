/**
 * cli.ts — точка входа: node dist/cli.js <brief [--telegram] | scan [--telegram] | check | report | loop>
 */
import { loadConfig } from "./config.js";
import { runBriefCommand, runCheckCommand, runReportCommand, runScanCommand, SentinelLoop } from "./sentinel-runner.js";

/** .env из рабочей папки (PM2, ручной запуск). Уже заданные переменные (systemd EnvironmentFile) не перезаписываются. */
function loadDotEnv(): void {
  try {
    process.loadEnvFile(".env");
  } catch {
    // файла нет — работаем на переменных окружения
  }
}

async function main(): Promise<void> {
  loadDotEnv();
  const [cmd, ...args] = process.argv.slice(2);
  const cfg = loadConfig();
  switch (cmd) {
    case "brief":
      await runBriefCommand(cfg, { telegram: args.includes("--telegram") });
      break;
    case "report":
      runReportCommand(cfg);
      break;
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
      console.log("Использование: node dist/cli.js <brief [--telegram] | scan [--telegram] | check | report | loop>");
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error("[fatal]", err instanceof Error ? err.message : err);
  process.exit(1);
});
