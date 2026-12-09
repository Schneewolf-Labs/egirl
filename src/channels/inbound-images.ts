import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import {
  type InboundImageSave,
  pruneSavedImages,
  savedImageLine,
  saveInboundImage,
} from './inbound-image-save'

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
  /** Also write each image into the workspace, for tools (`[inbound_images] save_dir`). */
  save?: InboundImageSave
}

export interface ImageTurn {
  text: string
  /** `data:` URLs, at most MAX_INBOUND_IMAGES. */
  images: string[]
}

/** What became of a message's image attachments, downloaded once for both uses. */
export interface GatheredImages {
  /** Image attachments the message had, those over the cap included. */
  count: number
  /** Each downloaded image as a data URL, with its workspace path when it was saved. */
  images: Array<{ url: string; path?: string }>
  /** Not downloaded: neither shown nor saved. */
  failed: Array<{ name: string; why: string }>
  /** Downloaded but not saved: shown to a model that sees, but no tool has a path to it. */
  unsaved: Array<{ name: string; why: string }>
}

/**
 * The turn for a message (or a burst of them) carrying `attachments`: the images as data URLs,
 * and the text with a note for each one left out. `canSee === false` (a local endpoint without
 * vision) tells the model it was sent images it cannot view; undefined is "not known" and passes
 * them on. With `opts.save`, each image is also written into the workspace and the text names
 * its path (savedImageLine), so a tool can take it even when the model cannot look at it.
 * Without it, a model that cannot see downloads nothing.
 */
export async function prepareImageTurn(
  text: string,
  attachments: ImageAttachment[],
  canSee: boolean | undefined,
  opts: ImageFetchOptions = {},
): Promise<ImageTurn> {
  const wanted = attachments.filter((a) => imageMime(a) !== undefined)
  if (wanted.length === 0) return { text, images: [] }
  if (canSee === false && !opts.save) {
    return { text: withNotes(text, [cantViewNote(wanted.length, 0)]), images: [] }
  }
  return imageTurnFrom(text, await gatherImages(wanted, opts), canSee)
}

/** The turn for images already gathered: see prepareImageTurn. */
export function imageTurnFrom(
  text: string,
  got: GatheredImages,
  canSee: boolean | undefined,
): ImageTurn {
  const isShown = canSee !== false
  const saved = got.images.filter((i) => i.path).length
  const lead = isShown ? [] : [cantViewNote(got.count, saved)]
  return {
    text: withNotes(text, [...lead, ...imageLines(got, isShown)]),
    images: isShown ? got.images.map((i) => i.url) : [],
  }
}

function cantViewNote(n: number, saved: number): string {
  const base = `[The user attached ${n} image${n === 1 ? '' : 's'}, but this model can't view images`
  if (saved === 0) return `${base}.]`
  return `${base}: you can't see ${n === 1 ? 'it' : 'them'}, but a tool can use ${saved === 1 ? 'it by the path' : 'them by the paths'} below.]`
}

/**
 * The lines gathered images add to a turn: one savedImageLine per saved image, then a note for
 * each image over the cap, not downloaded, or not saved. `isShown`: the model sees the images.
 */
export function imageLines(got: GatheredImages, isShown: boolean): string[] {
  const lines = got.images.flatMap((i) => (i.path ? [savedImageLine(i.path)] : []))
  const extra = got.count - MAX_INBOUND_IMAGES
  if (extra > 0) {
    lines.push(
      `[${extra} more attached image${extra === 1 ? ' was' : 's were'} left out: at most ${MAX_INBOUND_IMAGES} go with one message.]`,
    )
  }
  const lost = isShown ? 'so it is not shown' : 'so no tool can use it'
  for (const f of got.failed) lines.push(`[An attached image (${f.name}) ${f.why}, ${lost}.]`)
  const noPath = isShown ? 'so no tool can use it by path' : 'so no tool can use it'
  for (const u of got.unsaved) lines.push(`[An attached image (${u.name}) ${u.why}, ${noPath}.]`)
  return lines
}

/**
 * Download each image attachment (at most MAX_INBOUND_IMAGES) once, and with `opts.save` write
 * it into the workspace, pruning the oldest saved images beyond `keep`. Never throws.
 */
export async function gatherImages(
  attachments: ImageAttachment[],
  opts: ImageFetchOptions = {},
): Promise<GatheredImages> {
  const wanted = attachments.filter((a) => imageMime(a) !== undefined)
  const got: GatheredImages = { count: wanted.length, images: [], failed: [], unsaved: [] }
  for (const a of wanted.slice(0, MAX_INBOUND_IMAGES)) {
    const name = a.name ?? 'unnamed'
    const fetched = await fetchImage(a, opts)
    if (!fetched.ok) {
      got.failed.push({ name, why: fetched.why })
      continue
    }
    const url = `data:${fetched.mime};base64,${Buffer.from(fetched.bytes).toString('base64')}`
    if (!opts.save) {
      got.images.push({ url })
      continue
    }
    const saved = saveInboundImage(fetched.bytes, opts.save)
    if (saved.ok) got.images.push({ url, path: saved.path })
    else {
      got.images.push({ url })
      got.unsaved.push({ name, why: saved.why })
    }
  }
  const paths = got.images.flatMap((i) => (i.path ? [i.path] : []))
  if (opts.save && paths.length > 0) pruneSavedImages(opts.save, new Set(paths))
  return got
}

function withNotes(text: string, notes: string[]): string {
  return notes.length === 0 ? text : [text, ...notes].join('\n')
}

type Download = { ok: true; url: string } | { ok: false; why: string }
type Fetched = { ok: true; bytes: Uint8Array; mime: string } | { ok: false; why: string }

/** One attachment as a data URL, within the size cap and the timeout. */
export async function downloadImage(
  a: ImageAttachment,
  opts: ImageFetchOptions = {},
): Promise<Download> {
  const got = await fetchImage(a, opts)
  if (!got.ok) return got
  return { ok: true, url: `data:${got.mime};base64,${Buffer.from(got.bytes).toString('base64')}` }
}

/** One attachment's bytes, within the size cap and the timeout. */
async function fetchImage(a: ImageAttachment, opts: ImageFetchOptions): Promise<Fetched> {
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
    return { ok: true, bytes: new Uint8Array(bytes), mime }
  } catch (error) {
    log.warn('images', `Could not download ${a.name ?? a.url}: ${errorMessage(error)}`)
    return { ok: false, why: 'could not be downloaded' }
  }
}
