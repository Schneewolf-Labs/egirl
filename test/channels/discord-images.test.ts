import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { uploadLimitBytes, withImages } from '../../src/channels/discord-images'

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])
const MIB = 1024 * 1024
const hits: string[] = []
const host = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname
    hits.push(p)
    // Served as an image so only the extension check can keep it from being fetched.
    if (p === '/images/clip.mp4')
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    if (p === '/images/2026-10-06/cat.png')
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    if (p === '/page.html')
      return new Response('<html>', { headers: { 'content-type': 'text/html' } })
    if (p === '/huge.png')
      return new Response(new Uint8Array(11 * 1024 * 1024), {
        headers: { 'content-type': 'image/png' },
      })
    return new Response('nf', { status: 404 })
  },
})
const base = `http://127.0.0.1:${host.port}`
const allow = [`${base}/images/`, `${base}/`]
const nikuOnly = [`${base}/images/`]
afterAll(() => host.stop(true))

describe('withImages', () => {
  test('text without images passes through untouched', async () => {
    expect(await withImages('just words', allow)).toEqual({ content: 'just words', files: [] })
  })

  test('a fetchable markdown image becomes an attachment and leaves the text', async () => {
    const r = await withImages(
      `![a sleepy cat](${base}/images/2026-10-06/cat.png)\n\nHere you go!`,
      nikuOnly,
    )
    expect(r.content).toBe('Here you go!')
    expect(r.files).toHaveLength(1)
    expect(r.files[0]?.name).toBe('cat.png')
    expect(r.files[0]?.description).toBe('a sleepy cat')
    expect(new Uint8Array(r.files[0]?.attachment as Buffer)).toEqual(PNG)
  })

  test('an image-only reply keeps no text', async () => {
    const r = await withImages(`![cat](${base}/images/2026-10-06/cat.png)`, nikuOnly)
    expect(r.content).toBe('')
    expect(r.files).toHaveLength(1)
  })

  test('anything that is not a reachable image stays as markdown', async () => {
    const text = `![x](${base}/missing.png) ![y](${base}/page.html) ![z](${base}/huge.png) ![w](./local.png)`
    const r = await withImages(text, allow)
    expect(r.content).toBe(text)
    expect(r.files).toEqual([])
  })

  test('a video URL under the allow-list is not fetched', async () => {
    const text = `![clip](${base}/images/clip.mp4)`
    const r = await withImages(text, nikuOnly)
    expect(r).toEqual({ content: text, files: [] })
    expect(hits).not.toContain('/images/clip.mp4')
  })

  test('only URLs under an allowed prefix are fetched; none allowed means off', async () => {
    const elsewhere = `![cat](${base}/images/2026-10-06/cat.png)`
    expect((await withImages(elsewhere, [`${base}/other/`])).files).toEqual([])
    expect((await withImages(elsewhere, [])).content).toBe(elsewhere)
  })
})

describe('withImages — workspace files', () => {
  let dir: string
  let outside: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'egirl-ws-'))
    await mkdir(join(dir, 'charts'), { recursive: true })
    await writeFile(join(dir, 'charts', 'run.png'), Buffer.from(PNG))
    await writeFile(join(dir, 'notes.txt'), 'plain notes')
    await mkdir(join(dir, 'reports'), { recursive: true })
    await writeFile(
      join(dir, 'reports', 'audit.md'),
      '# Audit\n\n| A | B |\n|---|---|\n| 1 | 2 |\n',
    )
    await writeFile(join(dir, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    await mkdir(join(dir, 'clips'), { recursive: true })
    await writeFile(join(dir, 'clips', 'short.mp4'), Buffer.from(MP4))
    await writeFile(join(dir, 'clips', 'long.mp4'), Buffer.alloc(12 * MIB))
    await writeFile(join(dir, 'big.png'), Buffer.alloc(12 * MIB))
    outside = await mkdtemp(join(tmpdir(), 'egirl-out-'))
    await writeFile(join(outside, 'secret.png'), Buffer.from(PNG))
    await writeFile(join(outside, 'secret.mp4'), Buffer.from(MP4))
    await writeFile(join(outside, 'secret.md'), '# private')
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  test('a workspace-relative image is attached and leaves the text', async () => {
    const r = await withImages('![chart](charts/run.png)\n\nhere', [], dir)
    expect(r.content).toBe('here')
    expect(r.files).toHaveLength(1)
    expect(r.files[0]?.name).toBe('run.png')
    expect(r.files[0]?.description).toBe('chart')
    expect(new Uint8Array(r.files[0]?.attachment as Buffer)).toEqual(PNG)
  })

  test('an absolute path inside the workspace is attached', async () => {
    const r = await withImages(`![c](${join(dir, 'charts', 'run.png')})`, [], dir)
    expect(r.files).toHaveLength(1)
  })

  test('a file:// URI inside the workspace is attached', async () => {
    const url = pathToFileURL(join(dir, 'charts', 'run.png')).href
    const r = await withImages(`![c](${url})`, [], dir)
    expect(r.files).toHaveLength(1)
  })

  test('a path climbing out of the workspace is refused', async () => {
    const text = `![s](${relative(dir, join(outside, 'secret.png'))})`
    const r = await withImages(text, [], dir)
    expect(r.files).toEqual([])
    expect(r.content).toBe(text)
  })

  test('a symlink escaping the workspace is refused', async () => {
    await symlink(join(outside, 'secret.png'), join(dir, 'escape.png'))
    const r = await withImages('![e](escape.png)', [], dir)
    expect(r.files).toEqual([])
  })

  test('a workspace document (.md / .txt) is attached and leaves the text', async () => {
    const r = await withImages('short summary\n\n![Full audit](reports/audit.md)', [], dir)
    expect(r.content).toBe('short summary')
    expect(r.files).toHaveLength(1)
    expect(r.files[0]?.name).toBe('audit.md')
    expect(r.files[0]?.description).toBe('Full audit')
    expect(r.files[0]?.attachment.toString()).toContain('# Audit')

    const txt = await withImages('see ![n](notes.txt)', [], dir)
    expect(txt.files).toHaveLength(1)
    expect(txt.files[0]?.name).toBe('notes.txt')
  })

  test('a document path climbing or symlinking out of the workspace is refused', async () => {
    const climb = `![s](${relative(dir, join(outside, 'secret.md'))})`
    expect((await withImages(climb, [], dir)).files).toEqual([])
    await symlink(join(outside, 'secret.md'), join(dir, 'escape.md'))
    expect((await withImages('![e](escape.md)', [], dir)).files).toEqual([])
  })

  test('a workspace file of a type Discord will not show is replaced by a note', async () => {
    const r = await withImages('see ![a](archive.zip)', [], dir)
    expect(r.files).toEqual([])
    expect(r.content).toBe(
      "see (can't attach .zip files in Discord, only images, .mp4/.webm/.mov videos, and .md/.txt/.pdf/.csv/.json/.html files — file is at archive.zip)",
    )
  })

  test('a workspace mp4 is attached and leaves the text', async () => {
    const r = await withImages('![the short](clips/short.mp4)\n\ncut!', [], dir)
    expect(r.content).toBe('cut!')
    expect(r.files).toHaveLength(1)
    expect(r.files[0]?.name).toBe('short.mp4')
    expect(r.files[0]?.description).toBe('the short')
    expect(new Uint8Array(r.files[0]?.attachment as Buffer)).toEqual(MP4)
  })

  test('an mp4 over the limit is replaced by a note saying so and where it is', async () => {
    const r = await withImages('here ![s](clips/long.mp4)', [], dir)
    expect(r.files).toEqual([])
    expect(r.content).toBe(
      'here (video too large for Discord: 12.0 MB > 9.8 MB — file is at clips/long.mp4)',
    )
  })

  test('an image over the limit gets the note too', async () => {
    const r = await withImages('![b](big.png)', [], dir)
    expect(r.files).toEqual([])
    expect(r.content).toStartWith('(image too large for Discord: 12.0 MB > 9.8 MB')
  })

  test("the guild's boost tier raises the limit", async () => {
    expect((await withImages('![s](clips/long.mp4)', [], dir, 1)).files).toEqual([])
    const r = await withImages('![s](clips/long.mp4)', [], dir, 2)
    expect(r.files.map((f) => f.name)).toEqual(['long.mp4'])
    expect(r.content).toBe('')
  })

  test('a video path climbing out of the workspace is refused', async () => {
    const text = `![s](${relative(dir, join(outside, 'secret.mp4'))})`
    const r = await withImages(text, [], dir)
    expect(r).toEqual({ content: text, files: [] })
  })

  test('a video symlink escaping the workspace is refused', async () => {
    await symlink(join(outside, 'secret.mp4'), join(dir, 'escape.mp4'))
    const r = await withImages('![e](escape.mp4)', [], dir)
    expect(r).toEqual({ content: '![e](escape.mp4)', files: [] })
  })

  test('a workspace image that does not exist is removed, not posted as markdown', async () => {
    const r = await withImages(
      'here you go\n\n![selfie](images/selfie-20261209T143614Z.webp)',
      [],
      dir,
    )
    expect(r.files).toEqual([])
    expect(r.content).toBe('here you go')
  })

  test('a made-up image is removed while a real one beside it is still attached', async () => {
    const r = await withImages(
      '![fake](images/nope.webp)\n\n![chart](charts/run.png)\n\ndone',
      [],
      dir,
    )
    expect(r.files.map((f) => f.name)).toEqual(['run.png'])
    expect(r.content).toBe('done')
  })

  test('a missing absolute path inside the workspace is removed too', async () => {
    const r = await withImages(`hi ![x](${join(dir, 'images', 'gone.png')})`, [], dir)
    expect(r.content).toBe('hi')
  })

  test('a missing path outside the workspace, or a missing non-image, stays as written', async () => {
    const text = `![s](${join(outside, 'nope.png')}) ![n](missing.txt)`
    expect((await withImages(text, [], dir)).content).toBe(text)
  })

  test('a reply that was only a made-up image comes back empty', async () => {
    const r = await withImages('![selfie](images/selfie-x.webp)', [], dir)
    expect(r).toEqual({ content: '', files: [] })
  })

  test('without a workspace dir, local paths stay as markdown', async () => {
    const text = '![c](charts/run.png)'
    expect((await withImages(text, [])).content).toBe(text)
  })
})

describe('uploadLimitBytes', () => {
  test('follows the boost tier, a little under the limit; a DM gets 10 MiB', () => {
    const under = (mib: number, bytes: number): boolean =>
      bytes < mib * MIB && bytes > (mib - 1) * MIB
    expect(under(10, uploadLimitBytes())).toBe(true)
    expect(under(10, uploadLimitBytes(0))).toBe(true)
    expect(uploadLimitBytes(1)).toBe(uploadLimitBytes(0))
    expect(under(50, uploadLimitBytes(2))).toBe(true)
    expect(under(100, uploadLimitBytes(3))).toBe(true)
  })
})
