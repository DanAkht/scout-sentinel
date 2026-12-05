import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkNode, checkPm2, describeSecret, nextBriefAt, parsePm2Jlist, redact, runDoctor, type Pm2Proc } from "./doctor.js";
import { loadConfig } from "./config.js";
import { H1_MS } from "./indicators.js";

const TOKEN = "123456789:AAH-secretSecretSecretSecretSecret_xyz";
const mskTs = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 3, m);

function setup(envOver: Record<string, string> = {}, opts: { pm2?: Pm2Proc[] | null; systemd?: string | null; now?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-"));
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, ".env"), "x=1\n");
  chmodSync(join(dir, ".env"), 0o600);
  const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "987654321", JOURNAL_PATH: join(dir, "data", "journal.json"), ...envOver };
  const pm2 = opts.pm2 === undefined ? [{ name: "scout-sentinel", status: "online", pid: 42, restarts: 0, uptimeSince: (opts.now ?? mskTs(5, 15)) - 2 * H1_MS, cwd: dir }] : opts.pm2;
  return runDoctor({
    env, cfg: loadConfig(env), nodeVersion: "v22.23.5", cwd: dir, now: opts.now ?? mskTs(5, 15),
    pm2List: async () => pm2, systemdState: async () => opts.systemd ?? null,
  });
}

describe("doctor: секреты не выводятся", () => {
  it("токен в выводе отсутствует, есть только длина и формат", async () => {
    const r = await setup();
    assert.ok(!r.text.includes(TOKEN));
    assert.ok(!r.text.includes("AAH-secret"));
    assert.match(r.text, /✅ TELEGRAM_BOT_TOKEN: задан, 48 симв\., формат OK/);
    assert.match(r.text, /TELEGRAM_CHAT_ID: задан \(…321\)/);
    assert.equal(r.failed, 0);
  });

  it("redact заменяет секрет даже если он попал в текст ошибки", () => {
    assert.equal(redact(`GET https://api.telegram.org/bot${TOKEN}/getMe failed`, { TELEGRAM_BOT_TOKEN: TOKEN }), "GET https://api.telegram.org/bot***/getMe failed");
  });

  it("заглушка из .env.example и пустой токен — ошибка", async () => {
    assert.equal(describeSecret("<ТОКЕН_БОТА>").set, false);
    const r = await setup({ TELEGRAM_BOT_TOKEN: "<ТОКЕН_БОТА>", TELEGRAM_CHAT_ID: "" });
    assert.match(r.text, /❌ TELEGRAM_BOT_TOKEN: заглушка из \.env\.example/);
    assert.match(r.text, /❌ TELEGRAM_CHAT_ID: не задан/);
    assert.equal(r.failed, 2);
  });

  it("pm2 jlist: окружение процесса с токеном не попадает в разбор", () => {
    const raw = `[PM2] warn\n` + JSON.stringify([{ name: "scout-sentinel", pid: 7, pm2_env: { status: "online", restart_time: 1, pm_uptime: 5, pm_cwd: "/opt/s", TELEGRAM_BOT_TOKEN: TOKEN, env: { TELEGRAM_BOT_TOKEN: TOKEN } } }]);
    const list = parsePm2Jlist(raw)!;
    assert.deepEqual(list, [{ name: "scout-sentinel", status: "online", pid: 7, restarts: 1, uptimeSince: 5, cwd: "/opt/s" }]);
    assert.ok(!JSON.stringify(list).includes(TOKEN));
  });
});

describe("doctor: Node, PM2, systemd", () => {
  it("Node ≥20.12", () => {
    assert.equal(checkNode("v22.1.0").level, "ok");
    assert.equal(checkNode("v20.12.0").level, "ok");
    assert.equal(checkNode("v20.11.1").level, "fail");
    assert.equal(checkNode("v18.19.0").level, "fail");
  });

  it("PM2: нет процесса, остановлен, две копии, pm2 не установлен", () => {
    assert.equal(checkPm2([], "/x", 0)[0]!.level, "fail");
    assert.equal(checkPm2([{ name: "scout-sentinel", status: "stopped" }], "/x", 0)[0]!.level, "fail");
    assert.match(checkPm2([{ name: "scout-sentinel", status: "online" }, { name: "scout-sentinel", status: "online" }], "/x", 0)[0]!.detail, /2 копий/);
    assert.equal(checkPm2(null, "/x", 0)[0]!.level, "warn");
  });

  it("одновременно PM2 и systemd — ошибка (бриф придёт дважды)", async () => {
    const r = await setup({}, { systemd: "active" });
    assert.match(r.text, /❌ systemd: scout-sentinel активен и в systemd, и в PM2/);
  });

  it("права .env шире 600 — предупреждение", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-"));
    writeFileSync(join(dir, ".env"), "x=1\n");
    chmodSync(join(dir, ".env"), 0o644);
    const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "1", JOURNAL_PATH: join(dir, "j.json") };
    const r = await runDoctor({ env, cfg: loadConfig(env), nodeVersion: "v22.0.0", cwd: dir, now: 0, pm2List: async () => null, systemdState: async () => null });
    assert.match(r.text, /⚠️ \.env права: 644/);
  });
});

describe("doctor: расписание брифа", () => {
  it("до 07:00 — сегодня, после — завтра, уже отправлен сегодня — завтра", () => {
    assert.equal(nextBriefAt(mskTs(5, 5), 7), mskTs(5, 7));
    assert.equal(nextBriefAt(mskTs(5, 7, 20), 7), mskTs(5, 7), "в течение часа брифа ещё может уйти");
    assert.equal(nextBriefAt(mskTs(5, 7, 20), 7, mskTs(5, 7, 1)), mskTs(6, 7));
    assert.equal(nextBriefAt(mskTs(5, 15), 7), mskTs(6, 7));
  });

  it("вывод: следующий бриф и предупреждение о пропуске", async () => {
    const r = await setup({}, { now: mskTs(5, 15) });
    assert.match(r.text, /✅ Следующий бриф: 06\.12 07:00 МСК \(через 16 ч/);
    assert.match(r.text, /Бриф: 07:00 МСК/);
  });

  it("нет папки журнала — ошибка с подсказкой mkdir", async () => {
    const r = await setup({ JOURNAL_PATH: "/nonexistent-dir-xyz/journal.json" });
    assert.match(r.text, /❌ Журнал: нет записи .*mkdir -p \/nonexistent-dir-xyz/);
  });
});
