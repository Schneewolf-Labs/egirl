import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  type InboundImageSave,
  imageExtension,
  pruneSavedImages,
  savedImageName,
  saveInboundImage,
} from '../../src/channels/inbound-image-save'
import { type ImageAttachment, prepareImageTurn } from '../../src/channels/inbound-images'

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1])
const LINE_RE = /^\[image attached: uploads\/\d{8}T\d{6}Z-[0-9a-f]{8}\.png\]$/

let downloads = 0
const host = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p.startsWith('/img/')) {
      downloads++
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    }
    if (p === '/text.png') return new Response('not an image')
    return new Response('nf', { status: 404 })
  },
})
const base = `http://127.0.0.1:${host.port}`
afterAll(() => host.stop(true))
const DATA_URL = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`
const png = (name: string): ImageAttachment => ({
  url: `${base}/img/${name}`,
  name,
  contentType: 'image/png',
})

let ws: string
let save: InboundImageSave
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'egirl-inbound-save-'))
  save = { workspaceDir: ws, dir: 'uploads', keep: 50 }
  downloads = 0
})
afterEach(() => rmSync(ws, { recursive: true, force: true }))

const saved = () => readdirSync(join(ws, 'uploads')).sort()

describe('saving inbound images', () => {
  test('the extension comes from the magic bytes', () => {
    expect(imageExtension(PNG)).toBe('png')
    expect(imageExtension(JPG)).toBe('jpg')
    expect(imageExtension(new TextEncoder().encode('GIF89a'))).toBe('gif')
    expect(imageExtension(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp')
    expect(imageExtension(new TextEncoder().encode('<svg>'))).toBeUndefined()
  })

  test('names are generated: UTC stamp, 8 hex, extension', () => {
    const name = savedImageName('png', new Date('2026-12-09T15:12:00.123Z'))
    expect(name).toMatch(/^20261209T151200Z-[0-9a-f]{8}\.png$/)
  })

  test('canSee false: the file is written, the turn names it, no data URL', async () => {
    const evil = { ...png('a.png'), name: '../../evil.png' }
    const turn = await prepareImageTurn('fix this', [evil], false, { save })
    expect(turn.images).toEqual([])
    const [lead, line, ...rest] = turn.text.split('\n').slice(1)
    expect(lead).toBe(
      "[The user attached 1 image, but this model can't view images: you can't see it, but a tool can use it by the path below.]",
    )
    expect(line).toMatch(LINE_RE)
    expect(rest).toEqual([])
    const files = saved()
    expect(files).toHaveLength(1)
    expect(line).toBe(`[image attached: uploads/${files[0]}]`)
    expect(new Uint8Array(readFileSync(join(ws, 'uploads', files[0] ?? '')))).toEqual(PNG)
    expect(downloads).toBe(1)
  })

  test('canSee true: the data URL and the path line, from one download', async () => {
    const turn = await prepareImageTurn('look', [png('a.png'), png('b.png')], true, { save })
    expect(turn.images).toEqual([DATA_URL, DATA_URL])
    const lines = turn.text.split('\n')
    expect(lines[0]).toBe('look')
    expect(lines.slice(1)).toHaveLength(2)
    for (const l of lines.slice(1)) expect(l).toMatch(LINE_RE)
    expect(saved()).toHaveLength(2)
    expect(downloads).toBe(2)
  })

  test('without save, nothing is written and a model that cannot see downloads nothing', async () => {
    const turn = await prepareImageTurn('hm', [png('a.png')], false)
    expect(turn.text).toBe("hm\n[The user attached 1 image, but this model can't view images.]")
    expect(downloads).toBe(0)
    expect(readdirSync(ws)).toEqual([])
  })

  test('a failed download leaves a note and never throws', async () => {
    const gone = { url: `${base}/gone.png`, name: 'gone.png' }
    const blind = await prepareImageTurn('x', [gone], false, { save })
    expect(blind).toEqual({
      text: "x\n[The user attached 1 image, but this model can't view images.]\n[An attached image (gone.png) could not be downloaded (HTTP 404), so no tool can use it.]",
      images: [],
    })
    const dead = { url: 'http://127.0.0.1:1/x.png', name: 'x.png' }
    const seeing = await prepareImageTurn('y', [dead], true, { save, timeoutMs: 2000 })
    expect(seeing).toEqual({
      text: 'y\n[An attached image (x.png) could not be downloaded, so it is not shown.]',
      images: [],
    })
  })

  test('bytes that are no known image: shown as before, but not saved', async () => {
    const odd = { url: `${base}/text.png`, name: 'odd.png' }
    const turn = await prepareImageTurn('z', [odd], true, { save })
    expect(turn.images).toHaveLength(1)
    expect(turn.text).toBe(
      'z\n[An attached image (odd.png) is not a PNG, JPEG, GIF or WebP file, so no tool can use it by path.]',
    )
  })

  test('a save that fails degrades to the note, the image still shown', async () => {
    writeFileSync(join(ws, 'uploads'), 'a file where the directory should be')
    const turn = await prepareImageTurn('q', [png('a.png')], true, { save })
    expect(turn.images).toEqual([DATA_URL])
    expect(turn.text).toBe(
      'q\n[An attached image (a.png) could not be saved, so no tool can use it by path.]',
    )
  })

  test('a save directory that leads out of the workspace through a symlink is refused', () => {
    const outside = mkdtempSync(join(tmpdir(), 'egirl-outside-'))
    try {
      symlinkSync(outside, join(ws, 'uploads'))
      expect(saveInboundImage(PNG, save).ok).toBe(false)
      expect(saveInboundImage(PNG, { ...save, dir: '../x' }).ok).toBe(false)
      expect(readdirSync(outside)).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('prune keeps the N newest saved images and leaves other files alone', () => {
    mkdirSync(join(ws, 'uploads'))
    const names = [1, 2, 3, 4, 5].map((d) =>
      savedImageName('png', new Date(`2026-12-0${d}T00:00:00Z`)),
    )
    for (const n of names) writeFileSync(join(ws, 'uploads', n), PNG)
    writeFileSync(join(ws, 'uploads', 'notes.txt'), 'mine')
    pruneSavedImages({ ...save, keep: 2 }, new Set())
    expect(saved()).toEqual([...names.slice(3), 'notes.txt'].sort())
  })

  test('prune never deletes an image from the same message', async () => {
    const turn = await prepareImageTurn('t', [png('a.png'), png('b.png'), png('c.png')], true, {
      save: { ...save, keep: 1 },
    })
    expect(saved()).toHaveLength(3)
    expect(turn.text.split('\n').filter((l) => LINE_RE.test(l))).toHaveLength(3)
    await prepareImageTurn('u', [png('d.png')], true, { save: { ...save, keep: 1 } })
    expect(saved()).toHaveLength(1)
  })
})
