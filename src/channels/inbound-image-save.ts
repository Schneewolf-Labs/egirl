import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'

/**
 * Images a person uploaded, kept in the workspace so a tool can take one by path
 * (`[inbound_images] save_dir`). A text-only model cannot look at a photo, but it can hand
 * `uploads/….png` to a tool that edits it. Names are generated here, never taken from the
 * attachment, and the file lands inside the workspace or not at all.
 */

/** Where inbound images go: `dir` is workspace-relative, with forward slashes. */
export interface InboundImageSave {
  workspaceDir: string
  dir: string
  /** Most saved images kept; the oldest beyond it are deleted after each save. */
  keep: number
}

export type SaveResult = { ok: true; path: string } | { ok: false; why: string }

/** The line a turn carries for each saved image; tools and the model rely on this format. */
export function savedImageLine(path: string): string {
  return `[image attached: ${path}]`
}

/** Names this module writes, and so the only files pruning may delete. */
const SAVED_NAME_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.(png|jpg|gif|webp)$/

/** The file extension the bytes' magic number says, or undefined for anything else. */
export function imageExtension(bytes: Uint8Array): string | undefined {
  const at = (i: number, ...want: number[]) => want.every((b, j) => bytes[i + j] === b)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpg'
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp'
  return undefined
}

/** `20261209T151200Z-a1b2c3d4.png`: sorts by time, and never collides in practice. */
export function savedImageName(ext: string, now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  return `${stamp}-${randomBytes(4).toString('hex')}.${ext}`
}

function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep)
}

/** The save directory, created and resolved through symlinks; undefined when it leaves the workspace. */
function saveDirectory(save: InboundImageSave): string | undefined {
  const root = realpathSync(save.workspaceDir)
  const wanted = resolve(root, save.dir)
  if (!isInside(wanted, root) || wanted === root) return undefined
  mkdirSync(wanted, { recursive: true })
  const real = realpathSync(wanted)
  return isInside(real, root) && real !== root ? real : undefined
}

/** Write one image under the save directory. Never throws. */
export function saveInboundImage(
  bytes: Uint8Array,
  save: InboundImageSave,
  now: Date = new Date(),
): SaveResult {
  const ext = imageExtension(bytes)
  if (!ext) return { ok: false, why: 'is not a PNG, JPEG, GIF or WebP file' }
  try {
    const dir = saveDirectory(save)
    if (!dir)
      return { ok: false, why: 'has nowhere to go: the save directory is outside the workspace' }
    const name = savedImageName(ext, now)
    // wx: a new file only, never through a symlink or over something already there.
    writeFileSync(join(dir, name), bytes, { flag: 'wx' })
    return { ok: true, path: `${save.dir}/${name}` }
  } catch (error) {
    log.warn('images', `Could not save an inbound image: ${errorMessage(error)}`)
    return { ok: false, why: 'could not be saved' }
  }
}

/**
 * Delete the oldest saved images beyond `keep`, never one in `protect` (this turn's). Only names
 * this module generates are touched, so anything else in the directory is left alone.
 */
export function pruneSavedImages(save: InboundImageSave, protect: ReadonlySet<string>): void {
  try {
    const dir = saveDirectory(save)
    if (!dir) return
    const names = readdirSync(dir).filter((n) => SAVED_NAME_RE.test(n))
    // This turn's images count as the newest: names only order to the second.
    const others = names
      .filter((n) => !protect.has(`${save.dir}/${n}`))
      .sort()
      .reverse()
    const room = Math.max(0, save.keep - (names.length - others.length))
    for (const name of others.slice(room)) rmSync(join(dir, name), { force: true })
  } catch (error) {
    log.warn('images', `Could not prune saved inbound images: ${errorMessage(error)}`)
  }
}
