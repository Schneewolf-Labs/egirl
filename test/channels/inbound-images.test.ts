import { afterAll, describe, expect, test } from 'bun:test'
import {
  downloadImage,
  type ImageAttachment,
  imageMime,
  prepareImageTurn,
} from '../../src/channels/inbound-images'

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
const host = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p.startsWith('/img/'))
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    if (p === '/big.png') return new Response(new Uint8Array(2048))
    return new Response('nf', { status: 404 })
  },
})
const base = `http://127.0.0.1:${host.port}`
afterAll(() => host.stop(true))

const png = (name: string, extra: Partial<ImageAttachment> = {}): ImageAttachment => ({
  url: `${base}/img/${name}`,
  name,
  contentType: 'image/png',
  size: PNG.length,
  ...extra,
})
const DATA_URL = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`

describe('imageMime', () => {
  test('by content type, then by extension; other files are not images', () => {
    expect(imageMime({ url: 'x', contentType: 'image/webp' })).toBe('image/webp')
    expect(imageMime({ url: 'x', name: 'Cat.JPG' })).toBe('image/jpeg')
    expect(imageMime({ url: 'https://cdn/a/b.gif?ex=1' })).toBe('image/gif')
    expect(imageMime({ url: 'x', name: 'notes.txt', contentType: 'text/plain' })).toBeUndefined()
    expect(imageMime({ url: 'x', name: 'pic.svg', contentType: 'image/svg+xml' })).toBeUndefined()
  })
})

describe('prepareImageTurn', () => {
  test('no images: the text alone', async () => {
    const turn = await prepareImageTurn('hi', [{ url: `${base}/x`, name: 'a.pdf' }], true)
    expect(turn).toEqual({ text: 'hi', images: [] })
  })

  test('images become data URLs; non-image attachments are ignored', async () => {
    const turn = await prepareImageTurn(
      'look',
      [png('a.png'), { url: `${base}/doc.pdf`, name: 'doc.pdf', contentType: 'application/pdf' }],
      undefined,
    )
    expect(turn).toEqual({ text: 'look', images: [DATA_URL] })
  })

  test('at most four, with a note for the rest', async () => {
    const six = ['1', '2', '3', '4', '5', '6'].map((n) => png(`${n}.png`))
    const turn = await prepareImageTurn('lots', six, true)
    expect(turn.images).toHaveLength(4)
    expect(turn.text).toBe(
      'lots\n[2 more attached images were left out: at most 4 go with one message.]',
    )
  })

  test('an image over the size cap is left out with a note, by its size or its bytes', async () => {
    const declared = await prepareImageTurn('x', [png('a.png', { size: 11 * 1024 * 1024 })], true)
    expect(declared.images).toEqual([])
    expect(declared.text).toContain('[An attached image (a.png) is over 10 MB')
    const real = await downloadImage(
      { url: `${base}/big.png`, name: 'big.png', contentType: 'image/png' },
      { maxBytes: 1024 },
    )
    expect(real.ok).toBe(false)
  })

  test('a failed download leaves a note and the turn still has its text', async () => {
    const turn = await prepareImageTurn(
      'see',
      [{ url: `${base}/gone.png`, name: 'gone.png' }, png('ok.png')],
      true,
    )
    expect(turn.images).toEqual([DATA_URL])
    expect(turn.text).toBe(
      'see\n[An attached image (gone.png) could not be downloaded (HTTP 404), so it is not shown.]',
    )
  })

  test('a model that cannot see gets a note and nothing is downloaded', async () => {
    let calls = 0
    const counting = (async () => {
      calls++
      return new Response(PNG)
    }) as unknown as typeof fetch
    const turn = await prepareImageTurn('hm', [png('a.png'), png('b.png')], false, {
      fetch: counting,
    })
    expect(turn).toEqual({
      text: "hm\n[The user attached 2 images, but this model can't view images.]",
      images: [],
    })
    expect(calls).toBe(0)
  })
})
