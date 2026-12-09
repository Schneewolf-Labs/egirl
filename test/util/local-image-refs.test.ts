import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isUrlTarget,
  missingWorkspaceImages,
  stripMissingWorkspaceImages,
} from '../../src/util/local-image-refs'

let ws: string
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), 'egirl-imgref-'))
  mkdirSync(join(ws, 'images'))
  writeFileSync(join(ws, 'images', 'real.png'), 'png')
})
afterAll(() => rmSync(ws, { recursive: true, force: true }))

describe('isUrlTarget', () => {
  test('schemes are URLs; paths, file: URIs and Windows drives are not', () => {
    expect(isUrlTarget('https://x/y.png')).toBe(true)
    expect(isUrlTarget('data:image/png;base64,AA')).toBe(true)
    expect(isUrlTarget('images/a.png')).toBe(false)
    expect(isUrlTarget('/abs/a.png')).toBe(false)
    expect(isUrlTarget('file:///abs/a.png')).toBe(false)
    expect(isUrlTarget('C:\\ws\\a.png')).toBe(false)
  })
})

describe('missingWorkspaceImages', () => {
  test('names only workspace images that do not exist', () => {
    const text = [
      '![ok](images/real.png)',
      '![gone](images/gone.webp)',
      `![abs](${join(ws, 'images', 'gone2.jpg')})`,
      `![uri](${pathToFileURL(join(ws, 'images', 'gone3.png')).href})`,
      '![url](https://example.com/gone.png)',
      '![txt](images/gone.txt)',
      '![out](../elsewhere/gone.png)',
      'plain images/gone.webp in prose',
    ].join('\n')
    expect(missingWorkspaceImages(text, ws)).toEqual([
      'images/gone.webp',
      join(ws, 'images', 'gone2.jpg'),
      pathToFileURL(join(ws, 'images', 'gone3.png')).href,
    ])
  })
})

describe('stripMissingWorkspaceImages', () => {
  test('removes missing ones and tidies the gap; leaves everything else', () => {
    const text = 'a\n\n![gone](images/gone.webp)\n\n![ok](images/real.png)\n\nb'
    expect(stripMissingWorkspaceImages(text, ws, 'test')).toBe('a\n\n![ok](images/real.png)\n\nb')
  })

  test('text without a missing image comes back untouched', () => {
    const text = '  spaced ![ok](images/real.png)  '
    expect(stripMissingWorkspaceImages(text, ws, 'test')).toBe(text)
  })
})
