import type { IncomingHttpHeaders } from 'node:http'
import { isLoopbackAddress } from './bind'

export function localProxyHeaders(
  peer: string | undefined,
  headers: IncomingHttpHeaders,
  target: string,
  token: string,
): Record<string, string> {
  if (!isLoopbackAddress(peer)) return { 'x-forwarded-for': peer || 'unknown' }
  if (headers.forwarded || headers['x-real-ip'] || headers['x-forwarded-for']) {
    return { 'x-forwarded-for': 'forwarded' }
  }
  if (headers.authorization || headers['x-wax-wane-token']) return {}
  const host = new URL(target).hostname.replace(/^\[|\]$/g, '')
  return isLoopbackAddress(host) ? { 'x-wax-wane-token': token } : {}
}
