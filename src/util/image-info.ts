/** The image formats every vision model egirl talks to accepts (Claude takes all four). */
export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp'

export interface ImageInfo {
  format: ImageFormat
  /** Undefined when the header is cut short or malformed. */
  width?: number
  height?: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function startsWith(buf: Uint8Array, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false
  return bytes.every((b, i) => buf[offset + i] === b)
}

function ascii(buf: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...buf.subarray(offset, offset + length))
}

/**
 * The format of an image by its magic bytes, or undefined when it is not one of the four.
 * The name is not consulted: a `.png` that holds text is text.
 */
export function detectImageFormat(buf: Uint8Array): ImageFormat | undefined {
  if (startsWith(buf, PNG_SIGNATURE)) return 'png'
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (buf.length >= 6 && (ascii(buf, 0, 6) === 'GIF87a' || ascii(buf, 0, 6) === 'GIF89a'))
    return 'gif'
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP') return 'webp'
  return undefined
}

type Size = { width: number; height: number } | undefined

function pngSize(buf: Uint8Array, view: DataView): Size {
  // IHDR is always the first chunk: length(4) "IHDR"(4) width(4) height(4), big-endian.
  if (buf.length < 24 || ascii(buf, 12, 4) !== 'IHDR') return undefined
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

function gifSize(buf: Uint8Array, view: DataView): Size {
  if (buf.length < 10) return undefined
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
}

/** Walk the JPEG segments to the first start-of-frame marker, which carries the size. */
function jpegSize(buf: Uint8Array, view: DataView): Size {
  let i = 2
  while (i + 9 <= buf.length) {
    if (buf[i] !== 0xff) return undefined
    const marker = buf[i + 1] as number
    // Fill bytes, and the standalone markers that carry no length.
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2
      continue
    }
    // SOF0..SOF15, less DHT (C4), JPG (C8) and DAC (CC), which share the range.
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isSof) return { height: view.getUint16(i + 5), width: view.getUint16(i + 7) }
    i += 2 + view.getUint16(i + 2)
  }
  return undefined
}

function webpSize(buf: Uint8Array, view: DataView): Size {
  if (buf.length < 30) return undefined
  const chunk = ascii(buf, 12, 4)
  if (chunk === 'VP8 ') {
    // Lossy: a 3-byte frame tag and the 9d 01 2a start code, then 14-bit width and height.
    if (!startsWith(buf, [0x9d, 0x01, 0x2a], 23)) return undefined
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    // Lossless: a 0x2f signature, then width-1 and height-1 as two 14-bit fields.
    if (buf[20] !== 0x2f) return undefined
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    // Extended: 4 bytes of flags, then canvas width-1 and height-1 as 24-bit fields.
    const u24 = (o: number) =>
      (buf[o] as number) | ((buf[o + 1] as number) << 8) | ((buf[o + 2] as number) << 16)
    return { width: u24(24) + 1, height: u24(27) + 1 }
  }
  return undefined
}

/** Format and pixel size of an image from its header bytes; undefined when not an image. */
export function imageInfo(buf: Uint8Array): ImageInfo | undefined {
  const format = detectImageFormat(buf)
  if (!format) return undefined
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const parse = { png: pngSize, jpeg: jpegSize, gif: gifSize, webp: webpSize }[format]
  return { format, ...parse(buf, view) }
}
