import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectImageFormat, type ImageFormat, type ImageInfo } from '../../util/image-info'
import type { ImageResizer } from '../../util/image-resize'
import type { ToolResult } from '../types'

/**
 * Long side an image is scaled down to. Claude resizes anything larger to about this before it
 * looks, so more pixels cost tokens and upload without showing it anything more.
 */
export const MAX_IMAGE_SIDE = 1568

/** Largest image sent as is when nothing can shrink it; Claude's API refuses past 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export interface ReadImageOptions {
  /** False when the instance's model cannot view images; undefined (not known) sends them. */
  canSeeImages?: boolean
  resize: ImageResizer
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** "1920x1080 PNG, 412.3 KB", for the text a model that cannot see gets instead. */
export function describeImage(info: ImageInfo, bytes: number): string {
  const dims = info.width && info.height ? `${info.width}x${info.height}` : 'unknown size'
  return `${dims} ${info.format.toUpperCase()}, ${formatSize(bytes)}`
}

function dataUrl(format: ImageFormat, bytes: Uint8Array): string {
  return `data:image/${format};base64,${Buffer.from(bytes).toString('base64')}`
}

/**
 * Whether to run the resizer. Too many pixels or too many bytes, or WebP: Claude and Codex take
 * WebP, but llama.cpp decodes images with stb_image, which does not, so a WebP goes over as PNG
 * whenever something can convert it. Unknown dimensions try too, since the resizer never upscales.
 */
function wantsResize(info: ImageInfo, bytes: number): boolean {
  if (info.format === 'webp' || bytes > MAX_IMAGE_BYTES) return true
  if (!info.width || !info.height) return true
  return Math.max(info.width, info.height) > MAX_IMAGE_SIDE
}

/** Scale into a temp file and read it back; undefined when no resizer produced an image. */
async function shrink(
  fullPath: string,
  info: ImageInfo,
  resize: ImageResizer,
): Promise<{ format: ImageFormat; bytes: Uint8Array } | undefined> {
  // JPEG stays JPEG (a photo as PNG is several times larger); the rest become PNG.
  const ext = info.format === 'jpeg' ? 'jpg' : 'png'
  const out = join(tmpdir(), `egirl-read-${Date.now()}-${crypto.randomUUID()}.${ext}`)
  try {
    const isResized = await resize(fullPath, out, {
      maxWidth: MAX_IMAGE_SIDE,
      maxHeight: MAX_IMAGE_SIDE,
    })
    if (!isResized) return undefined
    const bytes = new Uint8Array(await readFile(out))
    const format = detectImageFormat(bytes)
    return format ? { format, bytes } : undefined
  } finally {
    await unlink(out).catch(() => {})
  }
}

/**
 * An image file as read_file's result: a data URL the model sees, or, for a model that cannot
 * see, a line saying what the file is. The file itself is never modified.
 */
export async function readImage(
  path: string,
  fullPath: string,
  original: Uint8Array,
  info: ImageInfo,
  opts: ReadImageOptions,
): Promise<ToolResult> {
  if (opts.canSeeImages === false) {
    return {
      success: true,
      output: `Image file: ${path}, ${describeImage(info, original.length)}. This model can't view images.`,
    }
  }

  let format = info.format
  let bytes = original
  if (wantsResize(info, original.length)) {
    const shrunk = await shrink(fullPath, info, opts.resize)
    if (shrunk) ({ format, bytes } = shrunk)
  }

  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      success: false,
      output:
        `Image file: ${path}, ${describeImage(info, original.length)}. Too large to send ` +
        `(limit ${formatSize(MAX_IMAGE_BYTES)}) and it could not be scaled down: ` +
        'install ImageMagick or ffmpeg, or make a smaller copy first.',
    }
  }

  return { success: true, isImage: true, output: dataUrl(format, bytes) }
}
