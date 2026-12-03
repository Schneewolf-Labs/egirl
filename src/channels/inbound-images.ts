import { errorMessage } from '../util/errors'
import { log } from '../util/logger'

/**
 * Images a person attached to a chat message, turned into what a run takes: `data:` URLs, the
 * same form POST /chat `images` carries (docs/api.md). Transport-agnostic: a channel lists its
 * message's attachments as ImageAttachment and hands them here. Never throws: an image that
 * cannot be had becomes a line in the turn text, so the model can say so instead of the image
 * silently vanishing.
 */

/** One attachment as a transport describes it. */
export interface ImageAttachment {
  url: string
  name?: string
  /** MIME type as the transport reports it, when it does. */
  contentType?: string | null
  /** Size in bytes as the transport reports it, when it does. */
  size?: number
}

/** The turn text for a message that is only images. */
export const IMAGE_ONLY_TEXT = '(see attached image)'
/** At most this many images go with one turn, as on POST /chat. */
export const MAX_INBOUND_IMAGES = 4
export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 15_000

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}
const ALLOWED_MIMES = new Set(Object.values(MIME_BY_EXT))

/** The image MIME type of an attachment, or undefined when it is not an image a model takes. */
export function imageMime(a: ImageAttachment): string | undefined {
  const declared = a.contentType?.split(';')[0]?.trim().toLowerCase()
  if (declared && ALLOWED_MIMES.has(declared)) return declared
  const path = (a.name ?? safePath(a.url)).toLowerCase()
  const ext = path.slice(path.lastIndexOf('.') + 1)
  return MIME_BY_EXT[ext]
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

export interface ImageFetchOptions {
  fetch?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

export interface ImageTurn {
  text: string
  /** `data:` URLs, at most MAX_INBOUND_IMAGES. */
  images: string[]
}

/**
 * The turn for a message (or a burst of them) carrying `attachments`: the images as data URLs,
 * and the text with a note for each one left out. `canSee === false` (a local endpoint without
 * vision) downloads nothing and tells the model it was sent images it cannot view; undefined is
 * "not known" and passes them on.
 */
export async function prepareImageTurn(
  text: string,
  attachments: ImageAttachment[],
  canSee: boolean | undefined,
  opts: ImageFetchOptions = {},
): Promise<ImageTurn> {
  const wanted = attachments.filter((a) => imageMime(a) !== undefined)
  if (wanted.length === 0) return { text, images: [] }
  if (canSee === false) {
    const n = wanted.length
    return {
      text: withNotes(text, [
        `[The user attached ${n} image${n === 1 ? '' : 's'}, but this model can't view images.]`,
      ]),
      images: [],
    }
  }
  const notes: string[] = []
  const extra = wanted.length - MAX_INBOUND_IMAGES
  if (extra > 0) {
    notes.push(
      `[${extra} more attached image${extra === 1 ? ' was' : 's were'} left out: at most ${MAX_INBOUND_IMAGES} go with one message.]`,
    )
  }
  const images: string[] = []
  for (const a of wanted.slice(0, MAX_INBOUND_IMAGES)) {
    const got = await downloadImage(a, opts)
    if (got.ok) images.push(got.url)
    else notes.push(`[An attached image (${a.name ?? 'unnamed'}) ${got.why}, so it is not shown.]`)
  }
  return { text: withNotes(text, notes), images }
}

function withNotes(text: string, notes: string[]): string {
  return notes.length === 0 ? text : [text, ...notes].join('\n')
}

type Download = { ok: true; url: string } | { ok: false; why: string }

/** One attachment as a data URL, within the size cap and the timeout. */
export async function downloadImage(
  a: ImageAttachment,
  opts: ImageFetchOptions = {},
): Promise<Download> {
  const maxBytes = opts.maxBytes ?? MAX_INBOUND_IMAGE_BYTES
  const tooBig = { ok: false as const, why: `is over ${Math.round(maxBytes / 1024 / 1024)} MB` }
  const mime = imageMime(a)
  if (!mime) return { ok: false, why: 'is not an image type the model takes' }
  if (a.size !== undefined && a.size > maxBytes) return tooBig
  try {
    const res = await (opts.fetch ?? fetch)(a.url, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, why: `could not be downloaded (HTTP ${res.status})` }
    const declared = Number(res.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > maxBytes) return tooBig
    const bytes = await res.arrayBuffer()
    if (bytes.byteLength > maxBytes) return tooBig
    return { ok: true, url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` }
  } catch (error) {
    log.warn('images', `Could not download ${a.name ?? a.url}: ${errorMessage(error)}`)
    return { ok: false, why: 'could not be downloaded' }
  }
}
