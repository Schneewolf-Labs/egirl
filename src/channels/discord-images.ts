import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, extname, relative, resolve, sep } from 'node:path'
import {
  IMAGE_EXTENSIONS,
  isMissingWorkspaceImage,
  localFilePath,
  MARKDOWN_IMAGE_RE,
  tidyAfterImageRemoval,
} from '../util/local-image-refs'
import { log } from '../util/logger'

/** A file in the shape discord.js takes in `files` on reply/send/editReply/followUp. */
export interface DiscordFile {
  attachment: Buffer
  name: string
  description?: string
}

export interface DiscordPayload {
  content: string
  files: DiscordFile[]
}

/**
 * Videos Discord plays inline. Attachable from the workspace only, and only here: they are not
 * IMAGE_EXTENSIONS, which elsewhere means "an image a model can look at".
 */
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov'])

/**
 * Safe document/artifact formats an agent can attach from her own workspace (via
 * `![label](path/in/workspace.md)`) so dense reports, tables, or specs ride as files while the
 * Discord message stays short. Workspace-only — never fetched from URLs.
 */
export const DOCUMENT_EXTENSIONS = new Set(['.md', '.txt', '.pdf', '.csv', '.json', '.html'])

const MIB = 1024 * 1024
/** Discord's per-file upload limit by the guild's boost tier (0–3), in MiB; DMs get tier 0. */
const TIER_LIMIT_MIB = [10, 10, 50, 100]
/** Kept free under the limit, so a file right at it is not refused for request overhead. */
const MARGIN_BYTES = 256 * 1024
const MAX_FILES = 10
const FETCH_TIMEOUT_MS = 10_000

/** The largest file to upload where the guild has `premiumTier` (undefined: a DM, 10 MiB). */
export function uploadLimitBytes(premiumTier?: number): number {
  const mib = TIER_LIMIT_MIB[premiumTier ?? 0] ?? TIER_LIMIT_MIB[0] ?? 10
  return mib * MIB - MARGIN_BYTES
}

const mb = (bytes: number): string => (bytes / MIB).toFixed(1)

async function fetchImage(url: string, maxBytes: number): Promise<Buffer | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) return undefined
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) return undefined
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.byteLength <= maxBytes ? buf : undefined
  } catch (error) {
    log.debug('discord', `image fetch failed for ${url}:`, error)
    return undefined
  }
}

const safeName = (name: string, fallback: string): string =>
  name.replace(/[^\w.-]/g, '_') || fallback

const isVideoUrl = (url: string): boolean =>
  URL.canParse(url) && VIDEO_EXTENSIONS.has(extname(new URL(url).pathname).toLowerCase())

const urlFileName = (url: string): string =>
  safeName(new URL(url).pathname.split('/').pop() ?? '', 'image.png')

/** A workspace reference: the file to upload, or a note saying why it was not. */
type WorkspaceRef = { file: DiscordFile } | { note: string }

/**
 * Read a file she produced in her own workspace, named in the reply by a path rather than a URL
 * (`![chart](charts/run.png)`, `![audit](reports/eval.md)`, an absolute path, or a `file://` URI).
 * The reply is model output, so the resolved real path must stay inside the workspace — a `../`
 * climb or a symlink that escapes is refused — and only known image, video, and document
 * extensions are read. This is how she attaches her own screenshots, charts, diagrams, clips, and
 * artifacts without a public URL for them.
 * A file inside the workspace that cannot go up (too large, or a type Discord will not show)
 * comes back as a note, so she and the reader see why; anything else is undefined.
 */
async function readWorkspaceFile(
  target: string,
  workspaceDir: string,
  maxBytes: number,
): Promise<WorkspaceRef | undefined> {
  try {
    const base = await realpath(resolve(workspaceDir))
    const abs = localFilePath(target, base)
    if (!abs) return undefined
    // Resolve symlinks before the containment check so a planted link cannot escape.
    const real = await realpath(abs)
    if (real !== base && !real.startsWith(base + sep)) {
      log.debug('discord', `local file outside workspace, refused: ${target}`)
      return undefined
    }
    const info = await stat(real)
    if (!info.isFile()) return undefined
    const at = relative(base, real).split(sep).join('/')
    const ext = extname(real).toLowerCase()
    const kind = IMAGE_EXTENSIONS.has(ext)
      ? 'image'
      : VIDEO_EXTENSIONS.has(ext)
        ? 'video'
        : DOCUMENT_EXTENSIONS.has(ext)
          ? 'file'
          : undefined
    let note: string | undefined
    if (!kind) {
      note = `(can't attach ${ext ? `${ext} files` : 'this file'} in Discord, only images, .mp4/.webm/.mov videos, and .md/.txt/.pdf/.csv/.json/.html files — file is at ${at})`
    } else if (info.size > maxBytes) {
      note = `(${kind} too large for Discord: ${mb(info.size)} MB > ${mb(maxBytes)} MB — file is at ${at})`
    }
    if (note) {
      log.warn('discord', `Not attaching ${target}: ${note}`)
      return { note }
    }
    return {
      file: { attachment: await readFile(real), name: safeName(basename(real), `${kind}${ext}`) },
    }
  } catch (error) {
    log.debug('discord', `local file failed for ${target}:`, error)
    return undefined
  }
}

/**
 * Turn markdown images in a reply into Discord attachments. Two sources, both opt-in:
 *  - Image URLs under an `allow` prefix are fetched (a talent's pictures often live on a loopback
 *    image server Discord users cannot reach; the allow-list matters because the reply is model
 *    output and could otherwise be steered at internal addresses). Empty list turns this off.
 *  - Non-URL paths are read from `workspaceDir` when given — the images and videos she makes
 *    herself — with the containment guard in readWorkspaceFile. Omitting workspaceDir turns this off.
 * Files over the upload limit for `premiumTier` (the guild's boost tier; undefined for a DM) are
 * not attached. Anything not attached stays in the text exactly as it was, with two exceptions:
 * a workspace file that exists but cannot go up is replaced by a note saying why, and an image
 * path inside the workspace whose file does not exist is removed (and logged). That is a model
 * writing out an image line it never made, imitating a tool's earlier output; posted, it is
 * broken markdown.
 */
export async function withImages(
  text: string,
  allow: string[],
  workspaceDir?: string,
  premiumTier?: number,
): Promise<DiscordPayload> {
  const files: DiscordFile[] = []
  if (allow.length === 0 && !workspaceDir) return { content: text, files }
  const maxBytes = uploadLimitBytes(premiumTier)
  let content = text
  let changed = false
  for (const [md, alt, target] of text.matchAll(MARKDOWN_IMAGE_RE)) {
    if (!target) continue
    if (workspaceDir && isMissingWorkspaceImage(target, workspaceDir)) {
      log.warn('discord', `Not posting a reference to an image that does not exist: ${target}`)
      content = content.replace(md, '')
      changed = true
      continue
    }
    if (files.length >= MAX_FILES) continue
    let file: DiscordFile | undefined
    if (/^https?:\/\//i.test(target)) {
      if (!allow.some((p) => target.startsWith(p))) continue
      // URLs stay images-only: a video is attached from the workspace, never fetched.
      if (isVideoUrl(target)) continue
      const attachment = await fetchImage(target, maxBytes)
      if (attachment) file = { attachment, name: urlFileName(target) }
    } else if (workspaceDir) {
      const ref = await readWorkspaceFile(target, workspaceDir, maxBytes)
      if (ref && 'note' in ref) {
        content = content.replace(md, () => ref.note)
        changed = true
        continue
      }
      file = ref?.file
    }
    if (!file) continue
    if (alt) file.description = alt
    files.push(file)
    content = content.replace(md, '')
    changed = true
  }
  return { content: changed ? tidyAfterImageRemoval(content) : text, files }
}
