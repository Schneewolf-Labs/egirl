/** Hand-built image headers: just enough bytes for format detection and size parsing. */
const u16be = (n: number) => [(n >> 8) & 0xff, n & 0xff]
const u16le = (n: number) => [n & 0xff, (n >> 8) & 0xff]
const u24le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
export const str = (s: string) => [...s].map((c) => c.charCodeAt(0))

export function pngHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32be(13),
    ...str('IHDR'),
    ...u32be(width),
    ...u32be(height),
    8,
    6,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ])
}

export function jpegHeader(width: number, height: number): Uint8Array {
  // SOI, an APP0 (JFIF) segment to walk past, then SOF0 with the size.
  const app0 = [0xff, 0xe0, ...u16be(16), ...str('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]
  const sof0 = [0xff, 0xc0, ...u16be(17), 8, ...u16be(height), ...u16be(width), 3]
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof0, ...new Array(9).fill(0)])
}

export function gifHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([...str('GIF89a'), ...u16le(width), ...u16le(height), 0, 0, 0])
}

function riff(chunk: string, data: number[]): Uint8Array {
  return new Uint8Array([
    ...str('RIFF'),
    ...[0, 0, 0, 0],
    ...str('WEBP'),
    ...str(chunk),
    ...[0, 0, 0, 0],
    ...data,
    ...new Array(16).fill(0),
  ])
}

export function webpVp8(width: number, height: number): Uint8Array {
  return riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(width), ...u16le(height)])
}

export function webpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  return riff('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, bits >>> 24])
}

export function webpVp8x(width: number, height: number): Uint8Array {
  return riff('VP8X', [0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)])
}
