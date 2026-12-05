/**
 * doctor.ts — самопроверка установки: `node dist/cli.js doctor [--online]`.
 *
 * Только чтение. Проверяет .env и нужные переменные, версию Node, журнал, процесс PM2
 * и расписание брифа. Секреты (токен бота, ключи) никогда не выводятся: только «задан»,
 * длина и соответствие формату. Последний рубеж — redact(): любая строка вывода
 * прогоняется через замену значений секретов на «***».
 * --online дополнительно: Telegram getMe (имя бота) и доступность BingX — без отправки сообщений.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SentinelConfig } from "./config.js";
import { H1_MS } from "./indicators.js";
import { loadJournal } from "./journal.js";
import { mskParts } from "./sentinel-runner.js";

export type Level = "ok" | "warn" | "fail";
export interface DoctorItem { level: Level; title: string; detail: string }

export interface Pm2Proc { name: string; status: string; pid?: number; restarts?: number; uptimeSince?: number; cwd?: string }

export interface DoctorDeps {
  env: NodeJS.ProcessEnv;
  cfg: SentinelConfig;
  nodeVersion: string;
  cwd: string;
  now: number;
  /** null — pm2 не установлен/не отвечает. */
  pm2List: () => Promise<Pm2Proc[] | null>;
  /** "active" | "inactive" | null (нет systemd). */
  systemdState: () => Promise<string | null>;
  fetchFn?: typeof fetch;
  online?: boolean;
}

const SECRET_KEYS = ["TELEGRAM_BOT_TOKEN", "LOVABLE_API_KEY", "TELEGRAM_API_KEY"];
const PLACEHOLDER = /^<.*>$/;
export const MIN_NODE: [number, number] = [20, 12];

export function redact(text: string, env: NodeJS.ProcessEnv): string {
  let out = text;
  for (const k of SECRET_KEYS) {
    const v = env[k];
    if (v && v.length >= 6) out = out.split(v).join("***");
  }
  return out;
}

export function checkNode(version: string): DoctorItem {
  const m = /^v?(\d+)\.(\d+)/.exec(version);
  const major = m ? Number(m[1]) : 0, minor = m ? Number(m[2]) : 0;
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return { level: ok ? "ok" : "fail", title: "Node", detail: ok ? `${version}` : `${version}, нужно v${MIN_NODE.join(".")}+ (лучше v22)` };
}

/** Описание секрета без значения: «задан, 46 символов, формат OK». */
export function describeSecret(value: string | undefined, format?: RegExp): { set: boolean; formatOk: boolean; text: string } {
  if (!value || PLACEHOLDER.test(value.trim())) return { set: false, formatOk: false, text: value ? "заглушка из .env.example" : "не задан" };
  const formatOk = format ? format.test(value) : true;
  return { set: true, formatOk, text: `задан, ${value.length} симв.${format ? (formatOk ? ", формат OK" : ", формат НЕ похож на токен") : ""}` };
}

export function checkEnvFile(cwd: string): DoctorItem[] {
  const p = resolve(cwd, ".env");
  if (!existsSync(p)) return [{ level: "warn", title: ".env", detail: `нет файла ${p} (ок, если переменные заданы через systemd)` }];
  const items: DoctorItem[] = [{ level: "ok", title: ".env", detail: p }];
  try {
    const mode = statSync(p).mode & 0o777;
    if (mode & 0o077) items.push({ level: "warn", title: ".env права", detail: `${mode.toString(8)} — доступен другим пользователям, выполни chmod 600 .env` });
    else items.push({ level: "ok", title: ".env права", detail: mode.toString(8) });
  } catch { /* платформа без прав */ }
  return items;
}

export function checkTelegram(env: NodeJS.ProcessEnv, cfg: SentinelConfig): DoctorItem[] {
  if (!cfg.telegramEnabled) return [{ level: "warn", title: "Telegram", detail: "TELEGRAM_ENABLED=false — бриф уйдёт только в лог" }];
  const items: DoctorItem[] = [];
  const token = describeSecret(env.TELEGRAM_BOT_TOKEN, /^\d{5,}:[A-Za-z0-9_-]{30,}$/);
  const gw = describeSecret(env.LOVABLE_API_KEY).set && describeSecret(env.TELEGRAM_API_KEY).set;
  if (token.set) items.push({ level: token.formatOk ? "ok" : "warn", title: "TELEGRAM_BOT_TOKEN", detail: token.text });
  else if (gw) items.push({ level: "ok", title: "Telegram", detail: "токена нет, используется gateway (LOVABLE_API_KEY + TELEGRAM_API_KEY заданы)" });
  else items.push({ level: "fail", title: "TELEGRAM_BOT_TOKEN", detail: `${token.text} — бриф не уйдёт в бота` });
  const chat = (env.TELEGRAM_CHAT_ID ?? "").trim();
  if (!chat || PLACEHOLDER.test(chat)) items.push({ level: "fail", title: "TELEGRAM_CHAT_ID", detail: chat ? "заглушка из .env.example" : "не задан" });
  else if (/^-?\d+$/.test(chat) || /^@\w{4,}$/.test(chat)) items.push({ level: "ok", title: "TELEGRAM_CHAT_ID", detail: `задан (…${chat.slice(-3)})` });
  else items.push({ level: "warn", title: "TELEGRAM_CHAT_ID", detail: "задан, но не похож на число или @канал" });
  return items;
}

export function checkSettings(cfg: SentinelConfig): DoctorItem[] {
  const items: DoctorItem[] = [];
  const b = cfg.brief;
  const bad = (n: number, lo: number, hi: number) => !Number.isFinite(n) || n < lo || n > hi;
  items.push(bad(b.hourMsk, 0, 23)
    ? { level: "fail", title: "BRIEF_HOUR_MSK", detail: `${b.hourMsk} — нужно 0..23` }
    : { level: "ok", title: "Бриф", detail: `${String(b.hourMsk).padStart(2, "0")}:00 МСК, 🟡 до ${b.watchPerList} на список` });
  const nums: [string, number][] = [
    ["A_MIN_VOLUME_USD", cfg.listA.minVolumeUsd], ["B_MIN_VOLUME_USD", cfg.listB.minVolumeUsd],
    ["A_MAX_STOP_PCT", cfg.listA.maxStopPct], ["B_MAX_STOP_PCT", cfg.listB.maxStopPct],
    ["CHECK_INTERVAL_SEC", cfg.checkIntervalSec], ["OI_WINDOW_HOURS", cfg.oiWindowHours],
  ];
  const broken = nums.filter(([, v]) => !Number.isFinite(v) || v <= 0).map(([k]) => k);
  items.push(broken.length
    ? { level: "fail", title: "Пороги", detail: `не числа или ≤0: ${broken.join(", ")}` }
    : { level: "ok", title: "Пороги", detail: `оборот A ≥$${fmtM(cfg.listA.minVolumeUsd)}, B ≥$${fmtM(cfg.listB.minVolumeUsd)}, стоп ≤${cfg.listA.maxStopPct}%/${cfg.listB.maxStopPct}%` });
  return items;
}

const fmtM = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : String(n));
const fmtMsk = (ts: number) => {
  const d = new Date(ts + 3 * H1_MS);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} МСК`;
};

/** Ближайший момент брифа: сегодня в hour:00 МСК, если ещё не был, иначе завтра. */
export function nextBriefAt(now: number, hourMsk: number, lastBriefAt?: number): number {
  const msk = new Date(now + 3 * H1_MS);
  let t = Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), hourMsk) - 3 * H1_MS;
  const sentToday = lastBriefAt !== undefined && mskParts(lastBriefAt).day === mskParts(now).day && lastBriefAt >= t;
  if (now >= t + H1_MS || sentToday) t += 24 * H1_MS;
  return t;
}

export function checkJournal(cfg: SentinelConfig, now: number): DoctorItem[] {
  const items: DoctorItem[] = [];
  const dir = dirname(resolve(cfg.journalPath));
  try {
    accessSync(existsSync(cfg.journalPath) ? cfg.journalPath : dir, constants.W_OK);
  } catch {
    return [{ level: "fail", title: "Журнал", detail: `нет записи в ${existsSync(dir) ? cfg.journalPath : dir} — создай папку (mkdir -p ${dir})` }];
  }
  let last: number | undefined;
  try {
    const j = loadJournal(cfg.journalPath);
    last = j.lastBriefAt;
    items.push({ level: "ok", title: "Журнал", detail: `${cfg.journalPath}: записей ${j.entries.length}${last ? `, последний бриф ${fmtMsk(last)}` : ", брифов ещё не было"}` });
  } catch (e) {
    return [{ level: "fail", title: "Журнал", detail: `не читается: ${(e as Error).message}` }];
  }
  const next = nextBriefAt(now, cfg.brief.hourMsk, last);
  const inH = Math.round(((next - now) / H1_MS) * 10) / 10;
  items.push({ level: "ok", title: "Следующий бриф", detail: `${fmtMsk(next)} (через ${inH} ч, если loop запущен)` });
  if (last !== undefined && now - last > 26 * H1_MS) {
    items.push({ level: "warn", title: "Пропуск", detail: `последний бриф больше 26 ч назад — loop не работал в ${String(cfg.brief.hourMsk).padStart(2, "0")}:00?` });
  }
  return items;
}

export function checkPm2(list: Pm2Proc[] | null, cwd: string, now: number): DoctorItem[] {
  if (list === null) return [{ level: "warn", title: "PM2", detail: "pm2 не найден или не отвечает (ок, если запуск через systemd)" }];
  const procs = list.filter((p) => p.name === "scout-sentinel");
  if (procs.length === 0) return [{ level: "fail", title: "PM2", detail: "процесса scout-sentinel нет — pm2 start ecosystem.config.cjs && pm2 save" }];
  const items: DoctorItem[] = [];
  if (procs.length > 1) items.push({ level: "fail", title: "PM2", detail: `запущено ${procs.length} копий scout-sentinel — бриф может прийти дважды` });
  const p = procs[0]!;
  const up = p.uptimeSince ? `${Math.round(((now - p.uptimeSince) / H1_MS) * 10) / 10} ч` : "?";
  items.push({
    level: p.status === "online" ? "ok" : "fail",
    title: "PM2 scout-sentinel",
    detail: `${p.status}, pid ${p.pid ?? "—"}, аптайм ${up}, перезапусков ${p.restarts ?? 0}`,
  });
  if ((p.restarts ?? 0) >= 5) items.push({ level: "warn", title: "PM2 перезапуски", detail: "много перезапусков — смотри pm2 logs scout-sentinel --err" });
  if (p.cwd && resolve(p.cwd) !== resolve(cwd)) items.push({ level: "warn", title: "PM2 папка", detail: `процесс работает из ${p.cwd}, а проверка — из ${cwd}` });
  return items;
}

async function checkOnline(env: NodeJS.ProcessEnv, cfg: SentinelConfig, fetchFn: typeof fetch): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const token = env.TELEGRAM_BOT_TOKEN;
  if (cfg.telegramEnabled && token && !PLACEHOLDER.test(token)) {
    try {
      const res = await fetchFn(`https://api.telegram.org/bot${token}/getMe`);
      const body = (await res.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
      items.push(body.ok
        ? { level: "ok", title: "Telegram getMe", detail: `бот @${body.result?.username ?? "?"}` }
        : { level: "fail", title: "Telegram getMe", detail: `HTTP ${res.status}: ${body.description ?? "ошибка"} — токен неверный?` });
    } catch (e) {
      items.push({ level: "fail", title: "Telegram getMe", detail: `нет связи: ${(e as Error).message}` });
    }
  }
  try {
    const res = await fetchFn(`${cfg.bingxBaseUrl}/openApi/swap/v2/quote/ticker?symbol=BTC-USDT`);
    items.push({ level: res.ok ? "ok" : "fail", title: "BingX API", detail: res.ok ? "доступен" : `HTTP ${res.status}` });
  } catch (e) {
    items.push({ level: "fail", title: "BingX API", detail: `нет связи: ${(e as Error).message}` });
  }
  return items;
}

export async function runDoctor(deps: DoctorDeps): Promise<{ items: DoctorItem[]; text: string; failed: number }> {
  const items: DoctorItem[] = [
    checkNode(deps.nodeVersion),
    ...checkEnvFile(deps.cwd),
    ...checkTelegram(deps.env, deps.cfg),
    ...checkSettings(deps.cfg),
    ...checkJournal(deps.cfg, deps.now),
    ...checkPm2(await deps.pm2List(), deps.cwd, deps.now),
  ];
  const sd = await deps.systemdState();
  const pm2Online = items.some((i) => i.title === "PM2 scout-sentinel" && i.level === "ok");
  if (sd === "active" && pm2Online) items.push({ level: "fail", title: "systemd", detail: "scout-sentinel активен и в systemd, и в PM2 — оставь один: sudo systemctl disable --now scout-sentinel" });
  else if (sd === "active") items.push({ level: "ok", title: "systemd", detail: "scout-sentinel active" });
  if (deps.online) items.push(...(await checkOnline(deps.env, deps.cfg, deps.fetchFn ?? fetch)));

  const icon = { ok: "✅", warn: "⚠️", fail: "❌" } as const;
  const failed = items.filter((i) => i.level === "fail").length;
  const warns = items.filter((i) => i.level === "warn").length;
  const lines = [
    "Scout Sentinel · самопроверка",
    ...items.map((i) => `${icon[i.level]} ${i.title}: ${i.detail}`),
    "",
    failed ? `Итог: ошибок ${failed}, предупреждений ${warns}` : `Итог: всё в порядке${warns ? `, предупреждений ${warns}` : ""}`,
  ];
  return { items, text: redact(lines.join("\n"), deps.env), failed };
}

// ---------- реальные источники ----------

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout: 10_000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => res(err ? (stdout || null) : stdout));
  });
}

/** Разбор `pm2 jlist`. Берём только безопасные поля — окружение процесса (с токеном) не читаем и не печатаем. */
export function parsePm2Jlist(raw: string): Pm2Proc[] | null {
  const m = /^\[\s*(?:\{|\])/m.exec(raw); // pm2 может печатать строки «[PM2] …» перед JSON
  if (!m) return null;
  const start = m.index;
  try {
    const arr = JSON.parse(raw.slice(start)) as Array<{ name?: string; pid?: number; pm2_env?: { status?: string; restart_time?: number; pm_uptime?: number; pm_cwd?: string } }>;
    return arr.map((p) => ({
      name: String(p.name ?? ""),
      status: String(p.pm2_env?.status ?? "unknown"),
      pid: p.pid,
      restarts: p.pm2_env?.restart_time,
      uptimeSince: p.pm2_env?.pm_uptime,
      cwd: p.pm2_env?.pm_cwd,
    }));
  } catch {
    return null;
  }
}

export const realPm2List = async (): Promise<Pm2Proc[] | null> => {
  const out = await run("pm2", ["jlist"]);
  return out === null ? null : parsePm2Jlist(out);
};

export const realSystemdState = async (): Promise<string | null> => {
  const out = await run("systemctl", ["is-active", "scout-sentinel"]);
  return out === null ? null : out.trim() || null;
};
