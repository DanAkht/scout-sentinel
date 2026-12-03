# Scout Sentinel v3 — аналитик: два списка, ручной скан, журнал 24/72ч

Реализация ТЗ 1.2. Только чтение публичных рыночных данных BingX и Binance Futures.
Торговых ключей, эндпоинтов ордеров и связи с ботом (Liquidity Scout Desk) нет.

- **Список A · Ракеты до разгона** — вне топ-30 BingX: база 5–20 дн ≤22%, пробуждение объёма, ΔOI 4ч > 0, funding в норме. Карточка ждёт закрытия 1H выше хая базы.
- **Список B · Ликвидные свинг-сетапы** — топ-30 BingX (≥$50M, спред ≤0.05%): снятие 1D/4H-свинга или EQH/EQL с возвратом, тренд 1D/4H, ATR 4H ≥ медианы, BTC-veto.
- Все пороги — в `.env` (см. `.env.example`). Это стартовые гипотезы, проверяются журналом.

## Структура

```text
cli.ts              точка входа: scan | check | loop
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

`loop`: скан каждые `SCAN_INTERVAL_SEC`, оценка журнала раз в `CHECK_INTERVAL_SEC`, circuit breaker после `CIRCUIT_BREAKER_FAILURES` сбоев подряд, heartbeat в Telegram.

## Ограничения

- Нет CVD и Event Shield: в карточке стоит «события проверить вручную».
- Пара без истории OI на Binance в ручном скане не проходит в A («нет данных OI»). В loop история OI BingX набирается трекером, и через 4ч такие пары начинают оцениваться.
- Если свечи взяты с Binance и цена расходится с BingX больше 0.5%, ставится флаг «уровни сверить на BingX».
