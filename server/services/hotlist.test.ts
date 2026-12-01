import { describe, expect, it } from 'vitest'
import { mergeHotNames, type HotStock } from './hotlist'

const stock = (over: Partial<HotStock>): HotStock => ({
  rank: 1,
  code: '002242',
  name: '002242',
  changePct: null,
  tags: [],
  ...over,
})

describe('mergeHotNames', () => {
  it('fills a code-only East Money row from another quote source', () => {
    const [row] = mergeHotNames(
      [stock({})],
      [{ code: '002242', name: '九安医疗', changePct: -1.2 }],
    )
    expect(row).toMatchObject({ code: '002242', name: '九安医疗', changePct: -1.2 })
  })

  it('does not replace a name or change that East Money already provided', () => {
    const [row] = mergeHotNames(
      [stock({ name: '九安医疗', changePct: 3 })],
      [{ code: '002242', name: '别的名字', changePct: -1 }],
    )
    expect(row).toMatchObject({ name: '九安医疗', changePct: 3 })
  })
})
