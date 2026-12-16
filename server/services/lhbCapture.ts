import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface LhbMainRow {
  code: string
  name: string
  close: number
  changePct: number
  buyAmt: number
  sellAmt: number
  netAmt: number
  reason: string
}

export interface LhbSeatRow {
  code: string
  name: string
  amount: number
  reason: string
}

/** Complete validated EastMoney components, before display and factor aggregation.
 * observedAt is the local capture time, not the provider's publication timestamp.
 */
export interface LhbCapture {
  tradeDate: string
  observedAt: string
  main: LhbMainRow[]
  buy: LhbSeatRow[]
  sell: LhbSeatRow[]
}

const SCHEMA = 'lhb-capture-v3'
const SOURCE = 'eastmoney'
const REVISION = /^(\d{13})-([a-f\d]{64})\.json$/

export function isLhbTradeDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
}

/** Require an explicit time zone; Date.parse alone silently normalises Feb 30,
 * 24:00 and interprets zone-less inputs in the host's local time. */
export function parseLhbInstant(value: unknown): number {
  if (typeof value !== 'string' || !/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value)
      || !isLhbTradeDate(value.slice(0, 10)) || value.endsWith('-00:00')) return NaN
  return Date.parse(value)
}

const isRow = (row: unknown): row is Record<string, unknown> =>
  row !== null && typeof row === 'object'
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const identity = (row: Record<string, unknown>): boolean =>
  typeof row.code === 'string' && /^\d{6}$/.test(row.code) && typeof row.name === 'string' &&
  row.name.trim() !== '' && typeof row.reason === 'string'

function canonicalCapture(capture: LhbCapture, expectedDate: string): LhbCapture | null {
  if (!isRow(capture) || !isLhbTradeDate(expectedDate) || capture.tradeDate !== expectedDate ||
      typeof capture.observedAt !== 'string' || !Number.isFinite(parseLhbInstant(capture.observedAt)) ||
      !Array.isArray(capture.main) || !capture.main.length ||
      !Array.isArray(capture.buy) || !capture.buy.length ||
      !Array.isArray(capture.sell) || !capture.sell.length) return null
  const mainOk = (row: unknown) => isRow(row) && identity(row) &&
    finite(row.close) && finite(row.changePct) && finite(row.buyAmt) && row.buyAmt >= 0 &&
    finite(row.sellAmt) && row.sellAmt >= 0 && finite(row.netAmt)
  const seatOk = (row: unknown) => isRow(row) && identity(row) && finite(row.amount) && row.amount >= 0
  if (!capture.main.every(mainOk) || !capture.buy.every(seatOk) || !capture.sell.every(seatOk)) return null
  return {
    tradeDate: expectedDate,
    observedAt: new Date(capture.observedAt).toISOString(),
    main: capture.main.map(({ code, name, close, changePct, buyAmt, sellAmt, netAmt, reason }) =>
      ({ code, name, close, changePct, buyAmt, sellAmt, netAmt, reason })),
    buy: capture.buy.map(({ code, name, amount, reason }) => ({ code, name, amount, reason })),
    sell: capture.sell.map(({ code, name, amount, reason }) => ({ code, name, amount, reason })),
  }
}

function payloadHash(capture: LhbCapture): string {
  const { tradeDate, main, buy, sell } = capture
  return createHash('sha256').update(JSON.stringify({ tradeDate, main, buy, sell })).digest('hex')
}

function revisionId(capture: LhbCapture, hash: string): string {
  return String(Date.parse(capture.observedAt)).padStart(13, '0') + '-' + hash + '.json'
}

/** Identity of a revision already verified by the store (not a provider timestamp). */
export function lhbCaptureIdentity(capture: LhbCapture) {
  const hash = payloadHash(capture)
  return {
    schema: SCHEMA, source: SOURCE, observedAt: capture.observedAt, providerAt: null,
    payloadHash: hash, revision: revisionId(capture, hash).slice(0, -5),
  }
}

export function createLhbCaptureStore(root: string) {
  function load(tradeDate: string, asOf?: string): LhbCapture | null {
    const cutoff = asOf === undefined ? Infinity : parseLhbInstant(asOf)
    if (!isLhbTradeDate(tradeDate) || Number.isNaN(cutoff)) return null
    const dir = join(root, tradeDate)
    let files: string[]
    try {
      files = readdirSync(dir).filter((file) => REVISION.test(file)).sort().reverse()
    } catch {
      return null
    }
    for (const [i, file] of files.entries()) {
      const epoch = file.slice(0, 13)
      if (Number(epoch) > cutoff) continue
      // A hash tie-break is not a clock: different reports observed in the
      // same millisecond have no provable ordering for a historical decision.
      if (asOf !== undefined && files[i + 1]?.startsWith(epoch + '-')) return null
      try {
        const raw = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        const capture = raw?.schema === SCHEMA && raw.source === SOURCE
          ? canonicalCapture(raw.capture, tradeDate) : null
        if (capture) {
          const hash = payloadHash(capture)
          if (raw.payloadHash === hash && file === revisionId(capture, hash)) return capture
        }
      } catch {
        // Handled below, including unreadable or malformed revision files.
      }
      // Only the display path may fall back. A damaged in-scope correction
      // makes the state at the cutoff unknown; .tmp files were filtered above.
      if (asOf !== undefined) return null
    }
    return null
  }

  function save(input: LhbCapture): void {
    const capture = canonicalCapture(input, input.tradeDate)
    if (!capture) throw new Error('Invalid complete LHB capture')
    const hash = payloadHash(capture)
    // Compare against the immediate preceding known value, not against any old
    // matching payload: A → B → A is a revision and must remain replayable.
    const previous = load(capture.tradeDate, capture.observedAt)
    if (previous && payloadHash(previous) === hash) return
    const dir = join(root, capture.tradeDate)
    mkdirSync(dir, { recursive: true })
    const temp = join(dir, '.' + randomUUID() + '.tmp')
    try {
      writeFileSync(temp, JSON.stringify({ schema: SCHEMA, source: SOURCE, payloadHash: hash, capture }), { flag: 'wx' })
      renameSync(temp, join(dir, revisionId(capture, hash)))
    } finally {
      rmSync(temp, { force: true })
    }
  }

  return { load, save }
}

const store = createLhbCaptureStore(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'moneyflow', 'capture-v3'))
export const loadLhbCapture = store.load
export const saveLhbCapture = store.save
