/**
 * dsh-memory-bridge — 设置读写 route 的 HTTP 辅助（信任栅栏与 JSON 收发）。
 *
 * 栅栏照抄 dsh-memory-palace / dsh-better-sidebar 的同款：仅接受 loopback 或
 * `ctx.webStartup.trustedHosts` 名单内的 Host、`sec-fetch-site` 非 cross-site、
 * Origin（若带）与 Host 同源——即只放行 DSH 桌面页自己发来的设置读写。
 *
 * @module dsh-memory-bridge/http
 */

/** 请求体大小上限（1MB）：防止把超大 body 灌进设置服务。 */
export const API_MAX_BODY_BYTES = 1 << 20

export function apiHeader(headers, name) {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

export function apiParseAuthority(authority) {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

export function apiIsLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

export function apiCanonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

export function apiIsTrustedAuthority(hostUrl, trustedHosts) {
  return (trustedHosts || []).some((entry) => {
    const entryUrl = apiParseAuthority(entry)
    if (entryUrl === undefined) return false
    return apiCanonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** 同源 + loopback/trusted 校验：仅接受 DSH 桌面页自己发来的设置读写。 */
export function apiIsTrustedRequest(request, trustedHosts) {
  const host = apiHeader(request.headers, 'host')
  if (host === undefined) return false
  const hostUrl = apiParseAuthority(host)
  if (hostUrl === undefined) return false
  if (!apiIsLoopbackHostname(hostUrl.hostname) && !apiIsTrustedAuthority(hostUrl, trustedHosts)) return false
  if (apiHeader(request.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = apiHeader(request.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

export async function apiReadJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    if (total > API_MAX_BODY_BYTES) {
      throw Object.assign(new Error('request body too large'), { code: 'bad-request', status: 400 })
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { code: 'bad-request', status: 400 })
  }
}

export function apiWriteJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

export function apiWriteOk(res, value) {
  apiWriteJson(res, 200, { ok: true, value })
}

export function apiWriteError(res, error) {
  apiWriteJson(res, error?.status ?? 500, {
    ok: false,
    error: {
      code: error?.code ?? 'internal',
      message: error instanceof Error ? error.message : String(error),
    },
  })
}
