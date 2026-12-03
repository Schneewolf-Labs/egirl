import { afterAll, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultToolExecutor } from '../../src/tools'
import { createReadTool } from '../../src/tools/builtin/read'
import { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE } from '../../src/tools/builtin/read-image'
import { imageInfo } from '../../src/util/image-info'
import { commandExists, type ImageResizer, resizeImage } from '../../src/util/image-resize'
import { makeConfig } from '../agent/helpers'
import { gifHeader, jpegHeader, pngHeader, webpVp8 } from '../fixtures/image-headers'

const dir = mkdtempSync(join(tmpdir(), 'egirl-read-image-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function put(name: string, bytes: Uint8Array | string): string {
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

function decode(dataUrl: string): Uint8Array {
  return new Uint8Array(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'))
}

/** A resizer that never finds a tool. */
const noResizer: ImageResizer = mock(async () => false)

describe('read_file on image files', () => {
  test('a small PNG comes back whole as a data URL, not resized', async () => {
    const resize = mock<ImageResizer>(async () => true)
    const bytes = pngHeader(2, 2)
    const result = await createReadTool({ resize }).execute({ path: put('a.png', bytes) }, dir)
    expect(result.success).toBe(true)
    expect(result.isImage).toBe(true)
    expect(result.output.startsWith('data:image/png;base64,')).toBe(true)
    expect(decode(result.output)).toEqual(bytes)
    expect(resize).not.toHaveBeenCalled()
  })

  test('JPEG and GIF keep their format', async () => {
    const tool = createReadTool({ resize: noResizer })
    const jpeg = await tool.execute({ path: put('b.jpg', jpegHeader(800, 600)) }, dir)
    expect(jpeg.output.startsWith('data:image/jpeg;base64,')).toBe(true)
    const gif = await tool.execute({ path: put('c.gif', gifHeader(10, 10)) }, dir)
    expect(gif.output.startsWith('data:image/gif;base64,')).toBe(true)
  })

  test('magic bytes win over the name: a misnamed image is still an image', async () => {
    const result = await createReadTool({ resize: noResizer }).execute(
      { path: put('notes.txt', pngHeader(4, 4)) },
      dir,
    )
    expect(result.isImage).toBe(true)
  })

  test('a .png that holds text stays text', async () => {
    const result = await createReadTool({ resize: noResizer }).execute(
      { path: put('fake.png', 'just some text\nline two') },
      dir,
    )
    expect(result).toEqual({ success: true, output: 'just some text\nline two' })
  })

  test('a model that cannot see gets a description instead', async () => {
    const resize = mock<ImageResizer>(async () => true)
    const path = put('d.png', pngHeader(1920, 1080))
    const result = await createReadTool({ canSeeImages: false, resize }).execute({ path }, dir)
    expect(result.success).toBe(true)
    expect(result.isImage).toBeUndefined()
    expect(result.output).toBe(
      `Image file: ${path}, 1920x1080 PNG, 33 B. This model can't view images.`,
    )
    expect(resize).not.toHaveBeenCalled()
  })

  test('an oversized image goes through the resizer, bounded on its long side', async () => {
    const small = pngHeader(1568, 784)
    const resize = mock<ImageResizer>(async (_input, output) => {
      await writeFile(output, small)
      return true
    })
    const path = put('big.png', pngHeader(4000, 2000))
    const result = await createReadTool({ resize }).execute({ path }, dir)
    expect(resize).toHaveBeenCalledTimes(1)
    const [input, output, box] = resize.mock.calls[0] as Parameters<ImageResizer>
    expect(input).toBe(path)
    expect(output.endsWith('.png')).toBe(true)
    expect(box).toEqual({ maxWidth: MAX_IMAGE_SIDE, maxHeight: MAX_IMAGE_SIDE })
    expect(decode(result.output)).toEqual(small)
  })

  test('a JPEG is resized into a JPEG; a WebP is converted to PNG', async () => {
    const outputs: string[] = []
    const resize = mock<ImageResizer>(async (_input, output) => {
      outputs.push(output)
      await writeFile(output, pngHeader(10, 10))
      return true
    })
    const tool = createReadTool({ resize })
    await tool.execute({ path: put('e.jpg', jpegHeader(5000, 3000)) }, dir)
    const webp = await tool.execute({ path: put('f.webp', webpVp8(100, 100)) }, dir)
    expect(outputs[0]?.endsWith('.jpg')).toBe(true)
    expect(outputs[1]?.endsWith('.png')).toBe(true)
    expect(webp.output.startsWith('data:image/png;base64,')).toBe(true)
  })

  test('with no resizer, a WebP is sent as WebP', async () => {
    const result = await createReadTool({ resize: noResizer }).execute(
      { path: put('g.webp', webpVp8(100, 100)) },
      dir,
    )
    expect(result.output.startsWith('data:image/webp;base64,')).toBe(true)
  })

  test('a huge image with no resizer is refused, not sent', async () => {
    const bytes = new Uint8Array(MAX_IMAGE_BYTES + 1024)
    bytes.set(pngHeader(8000, 8000))
    const result = await createReadTool({ resize: noResizer }).execute(
      { path: put('huge.png', bytes) },
      dir,
    )
    expect(result.success).toBe(false)
    expect(result.isImage).toBeUndefined()
    expect(result.output).toContain('8000x8000 PNG, 5.0 MB')
    expect(result.output).toContain('install ImageMagick or ffmpeg')
    expect(result.output.length).toBeLessThan(500)
  })

  test('a line range on an image is an error', async () => {
    const result = await createReadTool({ resize: noResizer }).execute(
      { path: put('h.png', pngHeader(2, 2)), start_line: 1, end_line: 5 },
      dir,
    )
    expect(result.success).toBe(false)
    expect(result.output).toContain('start_line/end_line apply to text files')
  })

  test('text files still read with line ranges', async () => {
    const result = await createReadTool().execute(
      { path: put('t.txt', 'one\ntwo\nthree'), start_line: 2, end_line: 3 },
      dir,
    )
    expect(result).toEqual({ success: true, output: '2: two\n3: three' })
  })
})

describe('canSeeImages reaches read_file', () => {
  function readVia(canSeeImages: boolean | undefined) {
    const ws = mkdtempSync(join(tmpdir(), 'egirl-read-cap-'))
    const base = makeConfig(ws)
    const ex = createDefaultToolExecutor(
      { ...base, tools: { ...base.tools, files: true } },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      canSeeImages,
    )
    const path = put('cap.png', pngHeader(2, 2))
    return ex.execute({ id: 'c1', name: 'read_file', arguments: { path } }, ws)
  }

  test('false: described', async () => {
    const result = await readVia(false)
    expect(result.output).toContain("This model can't view images.")
  })

  test('not known: sent as an image', async () => {
    const result = await readVia(undefined)
    expect(result.isImage).toBe(true)
  })
})

const hasResizer =
  (await commandExists('magick')) ||
  (await commandExists('convert')) ||
  (await commandExists('ffmpeg'))

describe.skipIf(!hasResizer)('the real resizer', () => {
  test('scales a wide PNG so its long side is at most MAX_IMAGE_SIDE', async () => {
    const tool = createReadTool()
    // The resizer never upscales, so the source comes from a synthetic ffmpeg/ImageMagick input.
    const src = join(dir, 'wide.png')
    const make = (await commandExists('ffmpeg'))
      ? ['ffmpeg', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=3200x800', '-frames:v', '1', src]
      : [(await commandExists('magick')) ? 'magick' : 'convert', '-size', '3200x800', 'xc:red', src]
    expect(await Bun.spawn(make, { stdout: 'ignore', stderr: 'ignore' }).exited).toBe(0)

    const result = await tool.execute({ path: src }, dir)
    expect(result.isImage).toBe(true)
    const info = imageInfo(decode(result.output))
    expect(info).toEqual({ format: 'png', width: MAX_IMAGE_SIDE, height: 392 })
    // The file on disk is untouched.
    expect(imageInfo(new Uint8Array(await readFile(src)))?.width).toBe(3200)
  })

  test('resizeImage bounds only the width when no height is given', async () => {
    const src = join(dir, 'tall.png')
    const make = (await commandExists('ffmpeg'))
      ? ['ffmpeg', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=400x3000', '-frames:v', '1', src]
      : [
          (await commandExists('magick')) ? 'magick' : 'convert',
          '-size',
          '400x3000',
          'xc:blue',
          src,
        ]
    expect(await Bun.spawn(make, { stdout: 'ignore', stderr: 'ignore' }).exited).toBe(0)
    expect(await resizeImage(src, src, { maxWidth: 200 })).toBe(true)
    const info = imageInfo(new Uint8Array(await readFile(src)))
    expect(info?.width).toBe(200)
    expect(info?.height).toBe(1500)
  })
})
