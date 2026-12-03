import { describe, expect, test } from 'bun:test'
import { detectImageFormat, imageInfo } from '../../src/util/image-info'
import {
  gifHeader,
  jpegHeader,
  pngHeader,
  str,
  webpVp8,
  webpVp8l,
  webpVp8x,
} from '../fixtures/image-headers'

describe('detectImageFormat', () => {
  test('knows the four formats by their magic bytes', () => {
    expect(detectImageFormat(pngHeader(2, 2))).toBe('png')
    expect(detectImageFormat(jpegHeader(2, 2))).toBe('jpeg')
    expect(detectImageFormat(gifHeader(2, 2))).toBe('gif')
    expect(detectImageFormat(webpVp8(2, 2))).toBe('webp')
  })

  test('text, other RIFF files and short buffers are not images', () => {
    expect(detectImageFormat(new TextEncoder().encode('not really a png'))).toBeUndefined()
    expect(detectImageFormat(new Uint8Array([...str('RIFF'), 0, 0, 0, 0, ...str('WAVE')]))).toBe(
      undefined,
    )
    expect(detectImageFormat(new Uint8Array([0x89, 0x50]))).toBeUndefined()
    expect(detectImageFormat(new Uint8Array())).toBeUndefined()
  })
})

describe('imageInfo dimensions', () => {
  test('PNG from IHDR', () => {
    expect(imageInfo(pngHeader(1920, 1080))).toEqual({ format: 'png', width: 1920, height: 1080 })
  })

  test('JPEG from the first SOF, past other segments', () => {
    expect(imageInfo(jpegHeader(4032, 3024))).toEqual({
      format: 'jpeg',
      width: 4032,
      height: 3024,
    })
  })

  test('GIF from the logical screen descriptor', () => {
    expect(imageInfo(gifHeader(320, 200))).toEqual({ format: 'gif', width: 320, height: 200 })
  })

  test('WebP lossy, lossless and extended', () => {
    expect(imageInfo(webpVp8(640, 480))).toEqual({ format: 'webp', width: 640, height: 480 })
    expect(imageInfo(webpVp8l(1000, 3))).toEqual({ format: 'webp', width: 1000, height: 3 })
    expect(imageInfo(webpVp8x(5000, 7000))).toEqual({ format: 'webp', width: 5000, height: 7000 })
  })

  test('a truncated header still names the format, without a size', () => {
    expect(imageInfo(pngHeader(2, 2).subarray(0, 12))).toEqual({ format: 'png' })
    expect(imageInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ format: 'jpeg' })
  })
})
