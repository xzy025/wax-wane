import { render, screen } from '@testing-library/react'
import { it, expect } from 'vitest'
import { RelayFivePanel } from './RelayFivePanel'
import { relayExcerpt, type RelayFive, type RelayHistory } from '../../services/relayHistory'

it('separates proxy and reference, renders zero, and never adds close metrics to an auction', () => {
  const five: RelayFive = {
    previousDate: '2025-01-02',
    sources: ['sample.json'],
    method: 'c',
    warnings: ['样本不足'],
    proxyPct: -1.5,
    rows: [
      {
        id: 'promotion',
        label: '晋级率',
        unit: '%',
        raw: null,
        strict: 0,
        strictFraction: '0/3',
        rawFraction: null,
        reference: 12.5,
        scope: 'strict',
        comparison: 'unavailable',
      },
    ],
  }
  render(<RelayFivePanel five={five} />)
  expect(screen.getByText('0%')).toBeInTheDocument()
  expect(screen.getByText('0/3')).toBeInTheDocument()
  expect(screen.getByText('不可比')).toBeInTheDocument()
  expect(screen.getByText('—')).toBeInTheDocument()
  expect(screen.getByText(/880863 指数代理 -1.5%/)).toBeInTheDocument()
  const plan: RelayHistory = {
    kind: 'plan',
    date: '2025-01-03',
    signalDate: '2025-01-03',
    sections: [],
    planAvailable: true,
    sourceFile: 'example.md',
    sourceHash: 'abcd',
    warnings: [],
    five,
  }
  expect(relayExcerpt(plan)).toContain('0% (0/3)')
  expect(relayExcerpt({ ...plan, kind: 'auction' })).not.toContain('晋级率')
})
