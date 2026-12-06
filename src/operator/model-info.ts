import { managerName } from '../agent/status'
import type { RuntimeConfig } from '../config'
import type { ModelInfo } from './types'

/** The endpoint as /settings may print it: no user, password, query or fragment. */
export function redactEndpoint(endpoint: string): string {
  try {
    const u = new URL(endpoint)
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '')
  } catch {
    return endpoint.replace(/\/\/[^/@]*@/, '//').replace(/[?#].*$/, '')
  }
}

/** Which model this instance's operator is, and where it is served from. */
export function describeModel(config: RuntimeConfig): ModelInfo {
  const provider = config.operator?.provider ?? 'local'
  if (provider !== 'local') {
    return {
      operator: managerName(provider),
      ...(config.operator?.model && { model: config.operator.model }),
    }
  }
  const local = config.local
  return {
    operator: local.isHosted ? 'local loop · hosted API' : 'local loop · llama-server',
    ...(local.model && { model: local.model }),
    endpoint: redactEndpoint(local.endpoint),
  }
}
