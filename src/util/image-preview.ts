/**
 * What a person sees of a tool result that carries an image.
 *
 * An image tool result (read_file on an image, screenshot, browser screenshot, an MCP image) is
 * a `data:image/...;base64,...` URL, megabytes long. The model needs every byte of it; a person
 * watching the terminal, a stream or a trace needs one line saying what it was. This is the one
 * place that line is made, so every human-facing surface shows the same thing and none of them
 * touches what the model receives.
 */

import { imageInfo } from './image-info'

/** A data-URL image anywhere in a string: its MIME type and its base64 payload. */
const DATA_URL_RE = /data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/_-]+={0,2})/gi

/** In text that is not flagged as an image, a data URL shorter than this is left alone. */
const MIN_EMBEDDED_BASE64 = 100

/** Base64 characters decoded to read the header: enough for a JPEG's EXIF before its SOF. */
const HEADER_BASE64_CHARS = 96 * 1024

const FORMAT_LABEL = { png: 'PNG', jpeg: 'JPEG', gif: 'GIF', webp: 'WebP' } as const

/** Decoded byte count of a base64 payload, without decoding it. */
function decodedBytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

/** A byte count for people: `512 B`, `48.3 KB`, `1.2 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * One line for an image, from its MIME type and base64 payload: `[image: PNG 1024×1024, 1.2 MB]`,
 * or `[image: image/png, 1.2 MB]` when the header can't be read.
 */
export function summarizeImage(mime: string, base64: string): string {
  const size = formatBytes(decodedBytes(base64))
  const head = base64.slice(0, HEADER_BASE64_CHARS - (HEADER_BASE64_CHARS % 4))
  const info = imageInfo(new Uint8Array(Buffer.from(head, 'base64')))
  if (!info) return `[image: ${mime}, ${size}]`
  const dims = info.width && info.height ? ` ${info.width}×${info.height}` : ''
  return `[image: ${FORMAT_LABEL[info.format]}${dims}, ${size}]`
}

/**
 * A tool's output as a person should see it: every data-URL image summarised to one line.
 * When the result is flagged as an image every data URL in it is summarised; otherwise only
 * long ones are (a tool that embeds an image in JSON), and ordinary text comes back unchanged.
 */
export function previewToolOutput(output: string, isImage?: boolean): string {
  const min = isImage ? 0 : MIN_EMBEDDED_BASE64
  return output.replace(DATA_URL_RE, (match, mime: string, base64: string) =>
    base64.length < min ? match : summarizeImage(mime, base64),
  )
}
