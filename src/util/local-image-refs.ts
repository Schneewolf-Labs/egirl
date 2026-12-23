import { existsSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { log } from './logger'

/**
 * Markdown images that name a file in the workspace (`![selfie](images/selfie-….webp)`) rather
 * than a URL. Discord turns them into attachments (channels/discord-images.ts); a model that has
 * seen a tool hand it such a line a few times will start writing the line itself, with no tool
 * call and no file behind it. These helpers tell a real local image from a made-up one.
 */

export const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'])

/**
 * A URL with a scheme other than file: (http, https, data, …): never a workspace path. Two or
 * more letters, so a Windows drive (`C:\…`) still reads as a path.
 */
export function isUrlTarget(target: string): boolean {
  return /^[a-z][a-z0-9+.-]+:/i.test(target) && !/^file:/i.test(target)
}

/** The absolute path a markdown target names, whatever its extension, or undefined for a URL. */
export function localFilePath(target: string, baseDir: string): string | undefined {
  if (isUrlTarget(target)) return undefined
  let raw: string
  try {
    raw = target.startsWith('file://') ? fileURLToPath(target) : target
  } catch {
    return undefined
  }
  return isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw)
}

/** The absolute path an image reference names, or undefined for a URL or a non-image file. */
export function localImagePath(target: string, baseDir: string): string | undefined {
  const abs = localFilePath(target, baseDir)
  return abs && IMAGE_EXTENSIONS.has(extname(abs).toLowerCase()) ? abs : undefined
}

function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep)
}

/**
 * Whether `target` names an image inside the workspace that does not exist. Containment is
 * lexical (there is no file to realpath), against the workspace as configured and as resolved,
 * so an absolute path through either spelling of a symlinked workspace counts.
 */
export function isMissingWorkspaceImage(target: string, workspaceDir: string): boolean {
  const base = resolve(workspaceDir)
  let realBase = base
  try {
    realBase = realpathSync(base)
  } catch {
    // No workspace on disk: resolve against it as configured.
  }
  const abs = localImagePath(target, realBase)
  if (!abs || !(isInside(abs, base) || isInside(abs, realBase))) return false
  return !existsSync(abs)
}

/** The image targets in `text` that name workspace files which do not exist, in order. */
export function missingWorkspaceImages(text: string, workspaceDir: string): string[] {
  const missing: string[] = []
  for (const [, , target] of text.matchAll(MARKDOWN_IMAGE_RE)) {
    if (target && isMissingWorkspaceImage(target, workspaceDir)) missing.push(target)
  }
  return missing
}

/** Tidy text a markdown image was cut out of. */
export function tidyAfterImageRemoval(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * `text` without its markdown images of workspace files that do not exist. Each one removed is
 * logged with its path; text with none is returned unchanged.
 */
export function stripMissingWorkspaceImages(
  text: string,
  workspaceDir: string,
  scope: string,
): string {
  let out = text
  let changed = false
  for (const [md, , target] of text.matchAll(MARKDOWN_IMAGE_RE)) {
    if (!target || !isMissingWorkspaceImage(target, workspaceDir)) continue
    log.warn(scope, `Removed a reference to an image that does not exist: ${target}`)
    out = out.replace(md, '')
    changed = true
  }
  return changed ? tidyAfterImageRemoval(out) : text
}
