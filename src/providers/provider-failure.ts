/** Only the origin is useful for diagnostics. Paths can contain access tokens too. */
export function endpointOrigin(endpoint: string): string {
  try {
    const url = new URL(endpoint)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch {
    // Never fall back to displaying an unparsed URL.
  }
  return '[invalid endpoint]'
}

export function displayId(value: string): string {
  return /^[\w][\w./:+-]{0,127}$/.test(value) && !value.includes('://') ? value : '[redacted]'
}

export interface ProviderTarget {
  model: string
  origin: string
  route: 'direct' | 'hosted' | 'witchgrid-proxy'
  profile?: string
}

interface FailureDetail {
  kind:
    | 'readiness_timeout'
    | 'auth'
    | 'rate_limit'
    | 'server'
    | 'request'
    | 'connection'
    | 'timeout'
    | 'stream'
    | 'context'
  status?: number
  streamCode?: number
  readinessSeconds?: number
  code?: string
}

function describeTarget(target: ProviderTarget, detail: FailureDetail): string {
  const route =
    target.route === 'witchgrid-proxy'
      ? 'Witchgrid proxy'
      : target.route === 'hosted'
        ? 'hosted API'
        : 'direct endpoint'
  const profile =
    target.profile && (target.route !== 'witchgrid-proxy' || target.profile !== target.model)
      ? `, ${target.route === 'witchgrid-proxy' ? '' : 'Witchgrid '}profile ${target.profile}`
      : ''
  const status = detail.status
    ? `, HTTP ${detail.status}`
    : detail.streamCode
      ? `, stream code ${detail.streamCode}`
      : ''
  return `Model ${target.model} (${route}${profile}${status})`
}

/**
 * Only the summary and allowlisted diagnostics cross the logging and channel boundaries.
 * The logger walks Error.cause, so keep the original (possibly a prompt or credentials)
 * private. Retry, image recovery and auxiliary fallback still inspect the original error.
 */
export class ProviderFailure extends Error {
  readonly diagnostic: ProviderTarget & FailureDetail & { adapter: 'llamacpp' }
  #original: unknown

  constructor(target: ProviderTarget, original: unknown, detail: FailureDetail, summary: string) {
    super(`${describeTarget(target, detail)} — ${summary}`)
    this.diagnostic = { adapter: 'llamacpp', ...target, ...detail }
    this.#original = original
  }

  originalError(): unknown {
    return this.#original
  }
}

export function providerPolicyError(error: unknown): unknown {
  return error instanceof ProviderFailure ? error.originalError() : error
}

/** Read only known error fields. Never publish free-form response text. */
function upstreamError(body: string): { message: string; code?: unknown; type?: unknown } {
  try {
    const parsed = JSON.parse(body)
    const error = parsed?.error ?? parsed
    const message = typeof error === 'string' ? error : error?.message
    return {
      message: typeof message === 'string' ? message.trim() : '',
      code: error?.code,
      type: error?.type,
    }
  } catch {
    return { message: body.trim() }
  }
}

export function responseFailure(
  target: ProviderTarget,
  original: Error,
  response:
    | { status: number; body: string }
    | { streamCode?: number; message?: string; type?: string },
): ProviderFailure {
  const http = 'status' in response
  const code = http ? response.status : response.streamCode
  const detail = http ? { status: code } : { streamCode: code }
  const fail = (kind: FailureDetail['kind'], summary: string) =>
    new ProviderFailure(target, original, { ...detail, kind }, summary)
  if (code === 401 || code === 403) {
    return fail('auth', 'access denied. Check credentials and permissions.')
  }
  if (code === 429) return fail('rate_limit', 'rate limit reached. Try again later.')

  if (http && target.route === 'witchgrid-proxy' && code === 503) {
    const match = /^auto-spawned service did not become ready in (\d{1,6})s\.?$/i.exec(
      upstreamError(response.body).message,
    )
    if (match) {
      const seconds = Number(match[1])
      return new ProviderFailure(
        target,
        original,
        { ...detail, kind: 'readiness_timeout', readinessSeconds: seconds },
        `backend did not become ready within ${seconds}s. Check the profile or try again later.`,
      )
    }
  }
  if (!http || code === 400) {
    const upstream = http ? upstreamError(response.body) : response
    const message = upstream.message ?? ''
    const tag = 'code' in upstream ? upstream.code : undefined
    if (
      tag === 'invalid_api_key' ||
      upstream.type === 'authentication_error' ||
      /^(invalid|incorrect)[_ ]api[_ ]key\b/i.test(message)
    ) {
      return fail('auth', 'authentication failed. Check the API key.')
    }
    if (tag === 'rate_limit_exceeded' || upstream.type === 'rate_limit_error') {
      return fail('rate_limit', 'rate limit reached. Try again later.')
    }
    if (tag === 'context_length_exceeded' || /^context size has been exceeded/i.test(message)) {
      return fail('context', 'Context size has been exceeded. Shorten the conversation.')
    }
  }
  if (code && code >= 500 && code < 600) return fail('server', 'server error. Try again later.')
  return http
    ? fail('request', 'request rejected. Check the model and request settings.')
    : fail('stream', 'response stream failed. Try again later.')
}

export function connectionFailure(
  target: ProviderTarget,
  original: unknown,
  status?: number,
): ProviderFailure {
  const code = (original as { code?: unknown })?.code
  const message = original instanceof Error ? original.message : ''
  const timeout =
    code === 'ETIMEDOUT' ||
    (original instanceof Error && original.name === 'TimeoutError') ||
    /timed out/i.test(message)
  const refused =
    code === 'ECONNREFUSED' || code === 'ConnectionRefused' || /\bECONNREFUSED\b/i.test(message)
  const reason = timeout
    ? 'request timed out'
    : refused
      ? 'connection refused'
      : 'connection failed'
  return new ProviderFailure(
    target,
    original,
    {
      kind: timeout ? 'timeout' : 'connection',
      status,
      ...(typeof code === 'string' &&
        /^(?:ECONNREFUSED|ConnectionRefused|ConnectionClosed|FailedToOpenSocket|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN)$/.test(
          code,
        ) && { code }),
    },
    `${reason}. Check endpoint availability.`,
  )
}
