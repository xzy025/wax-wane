import type { Member, Pools } from './relayPools'

type Dict = Record<string, unknown>
const endpoint = 'https://txmcp.tdx.com.cn:3001/txmcp'
const tool = 'tdx_screener'
class TdxError extends Error {}

function object(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TdxError('通达信返回结构异常')
  return value as Dict
}

export function hasTdxMcp(): boolean {
  return Boolean(process.env.RELAY_TDX_MCP_TOKEN?.trim() || process.env.RELAY_TDX_MCP_URL?.trim())
}

// A stream can contain progress notifications and can remain open after the result.
async function readReply(response: Response, id: number) {
  const reader = response.body?.getReader()
  if (!reader) throw new TdxError('通达信 MCP 空响应')
  const decoder = new TextDecoder()
  const events = response.headers.get('content-type')?.includes('text/event-stream')
  let text = ''
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      bytes += value?.byteLength ?? 0
      if (bytes > 5 * 1024 * 1024) throw new TdxError('通达信 MCP 响应过大')
      text += decoder.decode(value, { stream: !done })
      if (events) {
        const frames = text.split(/\r?\n\r?\n/)
        text = done ? '' : (frames.pop() ?? '')
        for (const frame of frames) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .join('\n')
          if (!data.trim()) continue
          const rpc = object(JSON.parse(data))
          if (rpc.id === id) return rpc
        }
      }
      if (done) break
    }
    return object(JSON.parse(text))
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function session() {
  const url = new URL(process.env.RELAY_TDX_MCP_URL?.trim() || endpoint)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new TdxError('通达信 MCP 只接受 HTTPS 地址')
  const token = process.env.RELAY_TDX_MCP_TOKEN?.trim()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) headers.Authorization = 'Bearer ' + token
  let seq = 0
  const deadline = AbortSignal.timeout(90_000)
  return async (method: string, params: Dict): Promise<Dict> => {
    const id = method === 'notifications/initialized' ? undefined : ++seq
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers },
      redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(20_000)]),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!response.ok) throw new TdxError('通达信 MCP HTTP ' + response.status)
    if (id === undefined) return {}
    const rpc = await readReply(response, id)
    if (rpc.id !== id || rpc.error) throw new TdxError('通达信 MCP 请求被拒绝或响应不匹配')
    const result = object(rpc.result)
    if (method === 'initialize') {
      const sid = response.headers.get('mcp-session-id')
      if (sid) headers['Mcp-Session-Id'] = sid
      if (typeof result.protocolVersion === 'string')
        headers['MCP-Protocol-Version'] = result.protocolVersion
    }
    return result
  }
}

function unpack(result: Dict) {
  if (result.isError) throw new TdxError('通达信选股查询失败')
  if (result.structuredContent) return object(result.structuredContent)
  if (
    !Array.isArray(result.content) ||
    result.content.length !== 1 ||
    typeof result.content[0]?.text !== 'string'
  )
    throw new TdxError('通达信选股未返回可校验的结构化名单')
  return object(JSON.parse(result.content[0].text))
}

async function discover(call: ReturnType<typeof session>) {
  await call('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'wax-wane', version: '1.0' },
  })
  await call('notifications/initialized', {})
  let cursor: unknown
  for (let page = 0; page < 10; page++) {
    const list = await call('tools/list', { cursor })
    const found = Array.isArray(list.tools) && list.tools.find((entry) => entry?.name === tool)
    if (found) return object(found.inputSchema?.properties)
    cursor = list.nextCursor
    if (!cursor) break
  }
  throw new TdxError('未发现通达信 tdx_screener')
}

function argumentsFor(props: Dict, message: string, page: number) {
  const args: Dict = {}
  if (props.message) args.message = message
  else if (props.query) args.query = message
  else throw new TdxError('不支持的通达信选股参数')
  if (props.rang) args.rang = 'AG'
  function setNumber(name: string, n: number) {
    const spec = object(props[name])
    args[name] = spec.type === 'integer' || spec.type === 'number' ? n : String(n)
  }
  if (props.pageNo) setNumber('pageNo', page)
  else if (props.page) setNumber('page', page)
  else if (page > 1) throw new TdxError('通达信选股结果截断且不支持分页')
  if (props.pageSize) setNumber('pageSize', 80)
  else if (props.limit) setNumber('limit', 80)
  return args
}

async function roster(
  call: ReturnType<typeof session>,
  props: Dict,
  date: string,
  subject: '涨停' | '炸板',
) {
  const [year, month, day] = date.split('-')
  const message = year + '年' + Number(month) + '月' + Number(day) + '日' + subject
  const members = new Map<string, Member>()
  let total: number | undefined
  for (let page = 1; page <= 80; page++) {
    const doc = unpack(
      await call('tools/call', { name: tool, arguments: argumentsFor(props, message, page) }),
    )
    const meta = object(doc.meta),
      rows = doc.data
    if (
      meta.code !== 0 ||
      meta.rang !== 'AG' ||
      meta.pageNo !== page ||
      typeof meta.total !== 'number' ||
      !Number.isSafeInteger(meta.total) ||
      meta.total < 0 ||
      (total !== undefined && meta.total !== total) ||
      !Array.isArray(rows) ||
      meta.currentPageCount !== rows.length ||
      (!rows.length && meta.total !== 0) ||
      (meta.total === 0 && meta.query !== message) ||
      (meta.query !== undefined && !String(meta.query).includes(subject))
    )
      throw new TdxError('通达信' + subject + '名单范围或分页异常')
    total = meta.total
    for (const value of rows) {
      const row = object(value),
        code = row.sec_code,
        name = row.sec_name
      if (String(row['发生日期']).replaceAll('.', '-') !== date)
        throw new TdxError('通达信名单交易日不符')
      if (
        typeof code !== 'string' ||
        !/^(?:[03648]\d{5}|92\d{4})$/.test(code) ||
        typeof name !== 'string' ||
        !name.trim() ||
        members.has(code)
      )
        throw new TdxError('通达信名单代码重复或字段异常')
      const member: Member = { code, name: name.trim() }
      const boards = String(row['连续涨停天数'])
      if (subject === '涨停' && /^[1-9]\d{0,3}$/.test(boards)) member.boards = Number(boards)
      members.set(code, member)
    }
    if (members.size > total) throw new TdxError('通达信返回条数超过声明总数')
    if (members.size === total) return members
  }
  throw new TdxError('通达信选股分页超限')
}

export async function fetchTdxPools(date: string): Promise<Pools> {
  if (!hasTdxMcp()) throw new TdxError('未配置通达信 MCP')
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw new TdxError('通达信查询日期无效')
  try {
    const call = session()
    const props = await discover(call)
    const up = await roster(call, props, date, '涨停')
    const broken = await roster(call, props, date, '炸板')
    for (const code of broken.keys())
      if (up.has(code)) throw new TdxError('通达信涨停与炸板名单交叉')
    return {
      date,
      up: [...up.values()],
      broken: [...broken.values()],
      fetched: new Date().toISOString(),
      source: 'tdx-screener',
    }
  } catch (e) {
    // An endpoint can embed a token. Never surface raw URL, response or fetch error.
    if (e instanceof TdxError) throw e
    throw new TdxError('通达信 MCP 连接超时、配置或响应格式异常')
  }
}
