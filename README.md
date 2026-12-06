# Scout Sentinel v4 — аналитик: утренний бриф, два списка, журнал 24/72ч

Реализация ТЗ 1.2 + ТЗ v2.1 (утренний бриф).

## Самопроверка

`npm run doctor` (после `npm run build`) — только чтение: версия Node (нужно 20.12+), `.env` и его права, Telegram-токен и chat id (выводится только «задан, N симв., формат OK», значение — никогда), пороги, журнал, следующий бриф по МСК, процесс PM2 (статус, аптайм, перезапуски, дубли) и конфликт с systemd. `npm run doctor:online` дополнительно проверяет токен через Telegram getMe (сообщение не отправляется) и доступность BingX. Код выхода 1, если есть ❌.

## Утренний бриф (ТЗ v2.1)

- `npm run brief` — скан + бриф в консоль + запись в журнал; `npm run brief:telegram` — то же в Telegram. Бриф приходит **всегда**, даже пустой.
- Каждая монета проверяется по **всем** фильтрам своего списка: строка «✅/❌ факт (нужно порог)». ⛔ — veto.
- 🟢 Готов — все фильтры пройдены (включая R:R и стоп ≤ 8%). 🟡 Наблюдать — не пройдено 1–2 фильтра, veto нет. До 3 🟡 на список.
- Повторы: «повтор, день N» и что изменилось с прошлого раза. Пока запись активна (TTL), новой записи в журнале нет; если 🟡 стал 🟢 — новая запись с новыми уровнями.
- Журнал оценивает 🟢 и 🟡 одинаково (виртуально). `npm run report` — ожидание в R по 🟢 / 🟡 и по каждому непройденному фильтру.
- `loop` (VPS): бриф в `BRIEF_HOUR_MSK` (07:00 МСК), `check` каждые `CHECK_INTERVAL_SEC`, тихий прогрев OI за `OI_WINDOW_HOURS+1` ч до брифа.
- v4.1: список A смотрит все пары с оборотом ≥ `A_MIN_VOLUME_USD`, включая топ-30 (`A_INCLUDE_TOP=true`). Если монета подходит и в A, и в B, в бриф идёт лучший вариант (🟢 > 🟡 > меньше провалов; при равенстве B). Повтор считается по календарным дням МСК.
- Отличия от ТЗ 1.2: R:R ниже минимума больше не veto, а обычный фильтр (такие монеты могут быть 🟡); добавлен фильтр стопа ≤ 8% для обоих списков. Только чтение публичных рыночных данных BingX и Binance Futures.
Торговых ключей, эндпоинтов ордеров и связи с ботом (Liquidity Scout Desk) нет.

- **Список A · Ракеты до разгона** — все пары с оборотом от $2M (с v4.1, раньше только вне топ-30) BingX: база 5–20 дн ≤22%, пробуждение объёма, ΔOI 4ч > 0, funding в норме. Карточка ждёт закрытия 1H выше хая базы.
- **Список B · Ликвидные свинг-сетапы** — топ-30 BingX (≥$10M с v4, спред ≤0.05%): снятие 1D/4H-свинга или EQH/EQL с возвратом, тренд 1D/4H, ATR 4H ≥ медианы, BTC-veto.
- Все пороги — в `.env` (см. `.env.example`). Это стартовые гипотезы, проверяются журналом.

## Структура

```text
cli.ts              точка входа: brief | doctor | scan | check | report | loop
doctor.ts           самопроверка установки без вывода секретов
assess.ts           полная проверка по фильтрам, статусы 🟢/🟡
brief.ts            отбор, повторы, текст брифа, разбиение на сообщения
sentinel-runner.ts  команды scan/check, цикл loop для VPS, Telegram
config.ts           все пороги из env (значения по умолчанию = ТЗ 1.2)
universe.ts         граница A/B: топ-N по правилам скринера бота, объём, спред
rockets.ts          список A: база, объём, ΔOI, funding, veto, уровни, measured move
swing.ts            список B: уровни, снятие ликвидности, тренд, ATR, BTC-veto, цели
market-data.ts      публичные данные BingX/Binance, история OI, троттлинг
journal.ts          JSON-журнал, дедупликация 4ч, оценка 24/72ч по 5m, итоги
card.ts             формат карточки (консоль / Telegram HTML), R:R
indicators.ts       закрытые свечи, ATR (Wilder 14), SMA, тренд, тени
accumulation-radar.ts, sentinel-levels.ts, binance-adapter.ts, oi-tracker.ts — прежние модули (переиспользуются)
*.test.ts           тесты (node:test), test-fixtures.ts — синтетические свечи
```

## Запуск

```bash
npm ci
cp .env.example .env        # заполнить TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID (нужно только для --telegram и loop)
npm test                    # сборка + все тесты
npm run scan                # один проход: карточки в консоль и в data/journal.json
npm run scan:telegram       # то же + новые карточки в Telegram
npm run check               # оценка карточек через 24ч и 72ч, итог по спискам
```

## VPS (позже)

```bash
git clone git@github.com:DanAkht/scout-sentinel.git /opt/scout-sentinel
cd /opt/scout-sentinel && npm ci && npm run build && cp .env.example .env && nano .env

# PM2
pm2 start ecosystem.config.cjs && pm2 save && pm2 logs scout-sentinel

# или systemd
sudo cp scout-sentinel.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now scout-sentinel
journalctl -u scout-sentinel -f
```

`loop`: бриф раз в сутки в `BRIEF_HOUR_MSK`, оценка журнала раз в `CHECK_INTERVAL_SEC`, circuit breaker после `CIRCUIT_BREAKER_FAILURES` сбоев подряд. Повторная отправка брифа после перезапуска исключена (`lastBriefAt` в журнале).

## Ограничения

- Нет CVD и Event Shield: в карточке стоит «события проверить вручную».
- Пара без истории OI на Binance в ручном скане не проходит в A («нет данных OI»). В loop история OI BingX набирается трекером, и через 4ч такие пары начинают оцениваться.
- Если свечи взяты с Binance и цена расходится с BingX больше 0.5%, ставится флаг «уровни сверить на BingX».
