/**
 * oi-tracker.ts
 * Zero-dependency трекер открытого интереса (Open Interest) с расчетом дельты во времени.
 *
 * Хранит временные ряды OI по тикерам и вычисляет ΔOI за заданное окно (по умолчанию 4 часа).
 */

export interface OiSnapshot {
  timestamp: number;
  openInterest: number;
}

export interface OiTrackerOptions {
  /** Максимальное время хранения истории в миллисекундах (по умолчанию 48 часов) */
  maxRetentionMs?: number | undefined;
  /** Окно по умолчанию для расчета дельты в миллисекундах (по умолчанию 4 часа) */
  defaultWindowMs?: number | undefined;
}

export class OpenInterestTracker {
  private readonly history = new Map<string, OiSnapshot[]>();
  private readonly maxRetentionMs: number;
  private readonly defaultWindowMs: number;

  constructor(options: OiTrackerOptions = {}) {
    this.maxRetentionMs = options.maxRetentionMs ?? 48 * 60 * 60 * 1000;
    this.defaultWindowMs = options.defaultWindowMs ?? 4 * 60 * 60 * 1000;
  }

  /**
   * Записать замер открытого интереса для символа
   */
  record(symbol: string, openInterest: number, timestamp: number = Date.now()): void {
    if (!Number.isFinite(openInterest) || openInterest < 0) {
      return;
    }

    const key = symbol.trim().toUpperCase();
    let records = this.history.get(key);
    if (!records) {
      records = [];
      this.history.set(key, records);
    }

    // Добавляем запись
    records.push({ timestamp, openInterest });

    // Сортируем по времени на случай несинхронных записей
    records.sort((a, b) => a.timestamp - b.timestamp);

    // Удаляем устаревшие записи старше maxRetentionMs
    const cutoff = timestamp - this.maxRetentionMs;
    const firstValidIdx = records.findIndex((r) => r.timestamp >= cutoff);
    if (firstValidIdx > 0) {
      this.history.set(key, records.slice(firstValidIdx));
    }
  }

  /**
   * Получить последний замер OI
   */
  getLatest(symbol: string): OiSnapshot | undefined {
    const key = symbol.trim().toUpperCase();
    const records = this.history.get(key);
    if (!records || records.length === 0) return undefined;
    return records[records.length - 1];
  }

  /**
   * Получить всю историю замеров по символу
   */
  getHistory(symbol: string): readonly OiSnapshot[] {
    const key = symbol.trim().toUpperCase();
    return this.history.get(key) ?? [];
  }

  /**
   * Рассчитать процентное изменение открытого интереса (ΔOI %) за окно windowMs.
   *
   * Формула: ((OI_latest - OI_prior) / OI_prior) * 100
   *
   * @param symbol Тикер
   * @param windowMs Окно сравнения (по умолчанию 4 часа)
   * @param now Текущее время (для детерминизма в тестах)
   * @returns ΔOI в процентах (например, +18.5 или -4.2), либо undefined если нет достаточной истории
   */
  calculateDelta(
    symbol: string,
    windowMs: number = this.defaultWindowMs,
    now: number = Date.now()
  ): number | undefined {
    const key = symbol.trim().toUpperCase();
    const records = this.history.get(key);
    if (!records || records.length < 2) {
      // Менее двух точек — недостаточно данных для дельты
      return undefined;
    }

    const latest = records[records.length - 1];
    if (latest.openInterest <= 0) return undefined;

    const targetTime = now - windowMs;

    // Ищем запись, наиболее близкую к targetTime
    // Предпочитаем запись <= targetTime, если есть; если нет — самую раннюю доступную
    let prior: OiSnapshot | undefined;

    for (let i = records.length - 2; i >= 0; i--) {
      const rec = records[i];
      if (rec.timestamp <= targetTime) {
        prior = rec;
        break;
      }
    }

    // Если нет записи старше targetTime, берем самую раннюю из имеющихся,
    // если она отстоит от текущей хотя бы на 15 минут
    if (!prior) {
      const earliest = records[0];
      const minSpanMs = Math.min(15 * 60 * 1000, windowMs / 4);
      if (latest.timestamp - earliest.timestamp >= minSpanMs) {
        prior = earliest;
      }
    }

    if (!prior || prior.openInterest <= 0) {
      return undefined;
    }

    const deltaPercent = ((latest.openInterest - prior.openInterest) / prior.openInterest) * 100;
    return Number(deltaPercent.toFixed(2));
  }

  /**
   * Очистить историю символа или всю историю
   */
  clear(symbol?: string): void {
    if (symbol) {
      this.history.delete(symbol.trim().toUpperCase());
    } else {
      this.history.clear();
    }
  }
}
