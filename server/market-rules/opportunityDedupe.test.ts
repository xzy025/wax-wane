import { describe, expect, it } from 'vitest'
import { dedupeBuyOpportunities } from './opportunityDedupe'

describe('dedupeBuyOpportunities', () => {
  it('counts one buy-side opportunity per code and keeps monitor overlap visible', () => {
    const result = dedupeBuyOpportunities([
      { code: '600001', group: 'breakout' },
      { code: '600001', group: 'volbreak' },
      { code: '600001', group: 'trigger' },
      { code: '300001', group: 'yuncong-1' },
      { code: '300001', group: 'yuncong-7' },
      { code: '000001', group: 'watch' },
    ])
    expect(result.opportunities.map((item) => `${item.code}:${item.group}`)).toEqual(['300001:yuncong-1', '600001:breakout'])
    expect(result.overlapCodes).toEqual(['300001', '600001'])
    expect(result.monitor.map((item) => item.group).sort()).toEqual(['trigger', 'watch'])
    expect(result.collapsed).toHaveLength(2)
  })
})
