# 🛰️ SCOUT SENTINEL — Автономный радар аналитика для VPS

> **100% Read-Only сервис рыночной разведки криптовалютных деривативов (BingX & Binance).**  
> Мониторит базы накопления (Accumulation Breakout), отслеживает всплески объема (RVOL), динамику открытого интереса ($\Delta OI$) и перекосы фандинга. Фильтрует ложные пробои по 4 жестким VETO-триггерам и рассчитывает двухуровневые зоны подбора (Shallow/Deep) с доставкой алертов в Telegram.

---

## 📁 Структура чистого репозитория

```text
scout-sentinel/
├── sentinel-runner.ts          # Главный оркестратор: цикл сканирования, фандинг, ΔOI, Telegram, CB
├── accumulation-radar.ts       # Режим B: детекция баз 5–20d, RVOL, 4 VETO фильтра, зоны Shallow/Deep
├── accumulation-radar.test.ts  # 10 unit-тестов детекции базы, теней, объемов и фильтров
├── sentinel-levels.ts          # Режим A: Wilder ATR, 4H фракталы, Equal Highs/Lows, цели TP1/TP2
├── oi-tracker.ts               # In-memory учет открытого интереса (48h хранение, скользящая ΔOI)
├── binance-adapter.ts          # Свечи Binance Futures (чистые бары 1D/1H без лимитов BingX)
├── runner-integration.test.ts  # 9 интеграционных тестов полного цикла с mock-сетью
├── package.json                # Зависимости (@types/node, typescript) и скрипты
├── tsconfig.json               # Строгая типизация TypeScript (ES2022, NodeNext)
├── .env.example                # Шаблон переменных окружения
├── ecosystem.config.cjs        # Конфигурация для запуска под PM2
├── scout-sentinel.service      # Юнит-файл для systemd
└── README.md                   # Данная инструкция
```

---

## 🛠️ 1. Подготовка VPS (Ubuntu / Debian)

### Шаг 1.1. Обновление пакетов и установка утилит
```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git build-essential
```

### Шаг 1.2. Установка Node.js v22 LTS
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v # Должно показать v22.x.x
npm -v
```

### Шаг 1.3. Установка PM2 глобально
```bash
sudo npm install -g pm2
```

---

## 📦 2. Установка и сборка проекта

### Шаг 2.1. Создание рабочей директории
```bash
sudo mkdir -p /opt/scout-sentinel
sudo chown -R $USER:$USER /opt/scout-sentinel
cd /opt/scout-sentinel
```

*(Скопируйте файлы репозитория в `/opt/scout-sentinel` или склонируйте git-репозиторий).*

### Шаг 2.2. Установка зависимостей и компиляция
```bash
npm install
npm test        # Прогон всех 19 unit- и интеграционных тестов
npm run build   # Компиляция TypeScript в JavaScript (*.js)
```

---

## ⚙️ 3. Конфигурация окружения (`.env`)

Создайте рабочий файл `.env` на основе шаблона:
```bash
cp .env.example .env
nano .env
```

Отредактируйте параметры:
```ini
NODE_ENV=production
TZ=UTC

# --- Telegram Bot ---
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN="ВАШ_TELEGRAM_BOT_TOKEN"    # Получен в @BotFather
TELEGRAM_CHAT_ID="ВАШ_TELEGRAM_CHAT_ID"        # ID пользователя или канала/группы

# --- API бирж (только публичные данные, ключи НЕ ТРЕБУЮТСЯ) ---
BINGX_BASE_URL=https://open-api.bingx.com
BINANCE_BASE_URL=https://fapi.binance.com

# --- Параметры сканера ---
SCAN_INTERVAL_SEC=300                          # Интервал цикла: 5 минут (300 сек)
CORE_SYMBOLS=SUI-USDT,SEI-USDT,TIA-USDT        # Ядро отслеживания
MAX_POOL_SIZE=15                               # Максимум кандидатов в цикле
OI_WINDOW_HOURS=4                              # Окно дельты открытого интереса (4 часа)
CARD_DEDUPE_TTL_HOURS=4                        # Защита от спама (не чаще 1 раза в 4ч на пару)
```

---

## 🚀 4. Вариант А: Запуск через PM2 (Рекомендуется)

PM2 обеспечивает автоперезапуск при сбоях, ограничение памяти и автоматический подъем при перезагрузке сервера.

### Шаг 4.1. Создание папки для логов и старт сервиса
```bash
mkdir -p logs
pm2 start ecosystem.config.cjs
```

### Шаг 4.2. Настройка автозапуска при ребуте VPS
```bash
pm2 save
pm2 startup
# (Скопируйте и выполните команду sudo env PATH=..., которую выведет PM2)
```

### Шаг 4.3. Полезные команды PM2
```bash
pm2 status                      # Статус процесса
pm2 logs scout-sentinel         # Просмотр логов в реальном времени
pm2 restart scout-sentinel      # Перезапуск сервиса
pm2 stop scout-sentinel         # Остановка
pm2 monit                       # Графический монитор ресурсов (CPU/RAM)
```

---

## ⚙️ 5. Вариант Б: Запуск через systemd

Если вы предпочитаете нативный системный демон Linux:

### Шаг 5.1. Установка юнит-файла
```bash
sudo cp scout-sentinel.service /etc/systemd/system/
sudo systemctl daemon-reload
```

### Шаг 5.2. Запуск и включение автозагрузки
```bash
sudo systemctl enable --now scout-sentinel
```

### Шаг 5.3. Управление через systemctl и логи
```bash
sudo systemctl status scout-sentinel
journalctl -u scout-sentinel -f -n 100 # Просмотр логов
sudo systemctl restart scout-sentinel
```

---

## 🛡️ 6. Безопасность и архитектура отказоустойчивости

1. **Принцип нулевого торгового риска (Read-Only)**:  
   В Sentinel принципиально отсутствуют приватные ключи (`API_KEY` / `API_SECRET` с правами Trade). Модуль физически изолирован от управления средствами.
2. **Circuit Breaker (Автоматический предохранитель)**:  
   При 3 последовательных сбоях API или сетевых таймаутах сканер замедляет опрос на 60 секунд и отправляет предупреждение в Telegram.
3. **Fail-Open логика**:  
   Временная недоступность фандинга или дельты OI не роняет демон и не приводит к ложному VETO — сетапы оцениваются по доступным метрикам с отметкой в логах.
4. **Умный троттлинг**:  
   Запросы к BingX батчатся с задержкой 250 мс и параллельностью не более 3 запросов, исключая риск получения HTTP 429 от биржи.
