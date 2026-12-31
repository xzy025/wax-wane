import { mkdir, link, unlink, writeFile, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

// The caller validates the trading date and document before publication.
export async function publishAuctionFile(
  output: string,
  date: string,
  file: '0925.json' | 'quotes-0925.json',
  doc: unknown,
) {
  const folder = resolve(output, date)
  await mkdir(folder, { recursive: true })
  if (!(await lstat(folder)).isDirectory()) throw Error()
  const tmp = join(folder, randomUUID() + '.tmp')
  await writeFile(tmp, JSON.stringify(doc), { flag: 'wx' })
  try {
    await link(tmp, join(folder, file))
  } finally {
    await unlink(tmp)
  }
}
