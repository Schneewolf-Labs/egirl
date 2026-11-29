/**
 * Validate `[channels.api] cors_origins`: the browser origins allowed to call the HTTP API from
 * another origin (a PWA such as Rundel served from its own host). Exact origins only --
 * scheme://host[:port], no path, no trailing slash, no wildcard -- because the browser compares
 * them byte for byte and a near miss would fail silently at runtime instead of here.
 */
export function parseCorsOrigins(origins: unknown): string[] {
  if (!Array.isArray(origins)) {
    throw new Error(
      '[channels.api] cors_origins must be an array of origins, e.g. ["https://rundel.example.org"]',
    )
  }
  const out: string[] = []
  for (const origin of origins) {
    if (typeof origin !== 'string') {
      throw new Error(`[channels.api] cors_origins: ${JSON.stringify(origin)} is not a string`)
    }
    if (origin === '*' || origin.includes('*')) {
      throw new Error(
        `[channels.api] cors_origins: "${origin}" is not allowed. Wildcards would let any website ` +
          'a visitor opens call this API with a bearer token it holds; list each origin exactly, ' +
          'e.g. "https://rundel.example.org"',
      )
    }
    let url: URL
    try {
      url = new URL(origin)
    } catch {
      throw new Error(
        `[channels.api] cors_origins: "${origin}" is not an origin. Use scheme://host[:port], ` +
          'e.g. "https://rundel.example.org" or "http://localhost:5173"',
      )
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== origin) {
      throw new Error(
        `[channels.api] cors_origins: "${origin}" is not an exact origin` +
          (url.origin.startsWith('http') ? ` (did you mean "${url.origin}"?)` : '') +
          '. Use scheme://host[:port] with no path, query or trailing slash',
      )
    }
    if (!out.includes(origin)) out.push(origin)
  }
  return out
}
