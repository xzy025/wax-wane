import { expect, it } from 'vitest'
import { resolveApiAuth, decideApiAccess } from './apiGuard'
import { localProxyHeaders } from './localProxy'

it('allows direct local writes but never supplies the server token to LAN clients or other hosts', () => {
  const auth = resolveApiAuth({ bindHost: '127.0.0.1', configuredToken: undefined })
  const local = 'http://127.0.0.1:3002'
  const headers = localProxyHeaders('::1', {}, local, auth.token)
  expect(
    decideApiAccess(
      { method: 'POST', path: '/api/market', remoteAddress: '127.0.0.1', headers },
      auth,
    ).ok,
  ).toBe(true)
  expect(localProxyHeaders('192.168.0.3', {}, local, 'sample')).toEqual({
    'x-forwarded-for': '192.168.0.3',
  })
  expect(localProxyHeaders('::1', { forwarded: 'example' }, local, 'sample')).not.toHaveProperty(
    'x-wax-wane-token',
  )
  expect(localProxyHeaders('::1', {}, 'https://example.com', 'sample')).toEqual({})
})
