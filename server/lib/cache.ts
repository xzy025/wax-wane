import { withCollector } from './collectionMeter'
// Shared in-memory cache for market-data fetchers.
//
// Replaces the cachedData/cacheTime/CACHE_TTL/clearCache template that was
// duplicated across ashare.ts / hk.ts / us.ts / hotlist.ts / macro.ts.
//
// Adds three things the per-module copies lacked:
//   1. Market-aware TTL  — short TTL during the A-share session, long TTL when
//      the market is closed. This app is mostly used for after-close review,
//      when the data is static, so the long TTL slashes upstream calls and
//      keeps us under free-API rate limits.
//   2. In-flight de-duplication — concurrent callers (e.g. 5 banners mounting
//      at once) share a single upstream fetch instead of each hitting the API.
//   3. Serve-stale-on-error — if a refresh throws (e.g. provider rate-limited
//      us), we return the last good value instead of failing the request.

import { isTradingDayAt, shanghaiClockAt } from '../services/tradingCalendar'
import { marketCaptureKey } from '../services/settlementClock'

export interface ShanghaiClock { day: number; minutes: number }

/** Minutes since midnight in the Asia/Shanghai timezone, plus weekday (0=Sun). */
export function shanghaiClock(): ShanghaiClock {
  const { day, minutes } = shanghaiClockAt()
  return { day, minutes }
}

/** True during the A-share trading window (Mon–Fri, 09:30–15:00 CST). */
export function isAShareSession(): boolean {
  const { minutes } = shanghaiClock()
  if (!isTradingDayAt()) return false
  return minutes >= 9 * 60 + 30 && minutes <= 15 * 60
}

/**
 * 当日档案(asof=todayShanghai 的 <date>.json/DB 行)可落盘的窗口:交易日开盘(09:30)起。
 * 周末与工作日盘前,上游返回的仍是上一交易日的定盘数据,以 today 为 asof 落盘会错标日期
 * (实例:周五 01:53 刷新把周四数据存成 review-2026-07-10.json;周日扫描把周五名单存成
 * 2026-07-05.json 幻影快照进磁盘+PG,污染 appearStreak/forward)。盘中/盘后照常落盘。
 * 无参数调用使用统一交易日历;clock 参数仅供测试注入,此时按传入 weekday 判定。
 */
export function isArchiveWindow(clock?: ShanghaiClock): boolean {
  const current = clock ?? shanghaiClock()
  if (current.day === 0 || current.day === 6) return false
  if (!clock && !isTradingDayAt()) return false
  return current.minutes >= 9 * 60 + 30
}

/**
 * Build a TTL function that returns `open` ms during the A-share session and
 * `closed` ms otherwise. Pass this as the `ttl` option to createCache.
 */
export function sessionTtl(open: number, closed: number): () => number {
  return () => (isAShareSession() ? open : closed)
}

export interface CacheOptions<T> {
  /** Loads fresh data from upstream. Called at most once per TTL window. */
  fetcher: () => Promise<T>
  /** TTL in ms, or a function returning the current TTL (e.g. sessionTtl). */
  ttl: number | (() => number)
  /** Optional label for logging. */
  name?: string
  /**
   * Annotate the previous success when a refresh throws. The timestamp is left
   * unchanged, so the next get retries instead of treating the marked copy as fresh.
   */
  onStale?: (value: T, error: unknown) => T
  /**
   * Durable cold-start value (e.g. last on-disk snapshot). Used in two places:
   *   1. Lazy seed — on the first get() when memory is empty, so a cold cache
   *      can serve without any upstream call (survives restarts).
   *   2. Error fallback — when a fetch throws and there's no in-memory value.
   * Returns null when nothing durable is available. Seeded once; clear() does
   * NOT re-arm the seed, so a forced refresh re-fetches instead of re-serving it.
   */
  fallback?: () => T | null
  /** An old snapshot can be useful on errors without suppressing a fresh request. */
  acceptSeed?: (value: T) => boolean
}

export interface Cache<T> {
  /** Returns cached data if fresh, otherwise fetches (de-duping concurrent calls). */
  get(): Promise<T>
  /** Read the current in-memory value without triggering a fetch. */
  peek(): T | null
  /** Age of the in-memory value in milliseconds, or null when empty. */
  ageMs(): number | null
  /** Invalidate the cache so the next get() refetches. */
  clear(): void
  /**
   * Mark the value stale so the next get() refetches, but KEEP it as the
   * serve-stale-on-error copy. For feeds whose serve-stale design a forced
   * refresh must not destroy (clear() would leave nothing to fall back to
   * when upstream is down).
   */
  expire(): void
  /** Replace the cached value with a known-good result (used by explicit scan APIs). */
  set(value: T): void
}

export function createCache<T>(opts: CacheOptions<T>): Cache<T> {
  let value: T | null = null
  let timestamp = 0
  let inflight: Promise<T> | null = null
  let seeded = false

  const ttlMs = () => (typeof opts.ttl === 'function' ? opts.ttl() : opts.ttl)

  return {
    peek(): T | null {
      return value
    },

    ageMs(): number | null {
      return value === null || timestamp <= 0 ? null : Math.max(0, Date.now() - timestamp)
    },

    async get(): Promise<T> {
      // Lazy cold-start seed from the durable fallback: lets a cold cache serve
      // the last snapshot without any upstream call. Seeded as "fresh" so the
      // TTL governs the next refresh (a long closed-TTL ⇒ no auto-rescan after
      // close). Armed once — clear() won't re-seed, so a forced refresh fetches.
      if (!seeded && value === null && opts.fallback) {
        seeded = true
        const seed = opts.fallback()
        if (seed != null && (!opts.acceptSeed || opts.acceptSeed(seed))) {
          value = seed
          timestamp = Date.now()
        }
      }

      const now = Date.now()
      if (value !== null && now - timestamp < ttlMs()) {
        return value
      }
      // Coalesce concurrent refreshes into a single upstream fetch.
      if (inflight) return inflight

      inflight = (async () => {
        try {
          const fresh = await withCollector(opts.name, opts.fetcher)
          value = fresh
          timestamp = Date.now()
          return fresh
        } catch (err) {
          // Rate-limited / network error: serve last good value if we have one.
          if (value !== null) {
            if (opts.name) {
              console.warn(`[${opts.name}] refresh failed, serving stale cache:`, err)
            }
            const served = opts.onStale ? opts.onStale(value, err) : value
            value = served
            return served
          }
          // No in-memory value: fall back to the durable snapshot (e.g. on-disk)
          // so a cold cache + dead upstream (after midnight / rate-limited) still
          // serves data instead of erroring.
          const fb = opts.fallback?.()
          if (fb != null) {
            value = fb
            timestamp = Date.now()
            if (opts.name) {
              console.warn(`[${opts.name}] fetch failed, serving disk fallback:`, err)
            }
            return fb
          }
          throw err
        } finally {
          inflight = null
        }
      })()

      return inflight
    },

    clear() {
      // A forced refresh (每日扫描) must re-fetch, not re-serve the on-disk seed,
      // so disarm the lazy seed here too (covers the case where clear() lands
      // before the first get() has seeded — e.g. right after a process restart).
      // The disk fallback still applies on a fetch *error* (catch path), so a
      // dead upstream after midnight is still covered.
      value = null
      timestamp = 0
      seeded = true
    },

    expire() {
      timestamp = 0
      seeded = true
    },

    set(next: T) {
      value = next
      timestamp = Date.now()
      seeded = true
    },
  }
}


/**
 * Only opt in feeds that participate in daily settlement. The old cache (and
 * any in-flight request) remains isolated from the next Shanghai date/phase.
 * In particular, the long closed TTL cannot turn a 14:59 preview into a close.
 */
export function createMarketCache<T>(opts: CacheOptions<T> & { splitAtClose?: boolean }): Cache<T> {
  let slot: { key: string; cache: Cache<T> } | undefined
  function current() {
    const key = marketCaptureKey(Date.now(), opts.splitAtClose)
    if (slot?.key !== key) slot = { key, cache: createCache(opts) }
    return slot.cache
  }
  return {
    get: () => current().get(),
    peek: () => current().peek(),
    ageMs: () => current().ageMs(),
    clear: () => current().clear(),
    expire: () => current().expire(),
    set: (value) => current().set(value),
  }
}
