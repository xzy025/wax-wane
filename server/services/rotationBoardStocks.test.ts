import { expect, it } from 'vitest'
import { fetchBoardStocks } from './rotation'

it('exports fetchBoardStocks so a missing drill-down does not fail the module import', async () => {
  expect(typeof fetchBoardStocks).toBe('function')
  await expect(fetchBoardStocks('BK0001')).rejects.toThrow('板块下钻战法未安装')
})
