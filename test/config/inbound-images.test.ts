import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { savedImageLine, saveInboundImage } from '../../src/channels/inbound-image-save'
import { loadConfig } from '../../src/config/index'

describe('[inbound_images] config', () => {
  let dir: string
  const savedConfig = process.env.EGIRL_CONFIG
  const savedToken = process.env.DISCORD_TOKEN

  function write(section: string): void {
    const path = join(dir, 'egirl.toml')
    writeFileSync(
      path,
      `[workspace]\npath = "${dir}/workspace"\n\n[local]\nmodel = "m"\n${section}`,
    )
    process.env.EGIRL_CONFIG = path
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-inbound-cfg-')).replace(/\\/g, '/')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (savedConfig === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = savedConfig
    if (savedToken === undefined) delete process.env.DISCORD_TOKEN
    else process.env.DISCORD_TOKEN = savedToken
  })

  test('is off unless save_dir is set', () => {
    write('')
    expect(loadConfig().inboundImages).toBeUndefined()
    write('\n[inbound_images]\nkeep = 10\n')
    expect(loadConfig().inboundImages).toBeUndefined()
  })

  test('resolves a workspace-relative dir, keep defaulting to 50, and reaches Discord', () => {
    process.env.DISCORD_TOKEN = 't'
    write('\n[inbound_images]\nsave_dir = "./media/uploads/"\n\n[channels.discord]\n')
    const config = loadConfig()
    expect(config.inboundImages).toEqual({ saveDir: 'media/uploads', keep: 50 })
    expect(config.channels.discord?.saveInboundImages).toEqual({
      workspaceDir: resolve(dir, 'workspace'),
      dir: 'media/uploads',
      keep: 50,
    })
  })

  test('the turn line from a loaded config uses forward slashes on every platform', () => {
    process.env.DISCORD_TOKEN = 't'
    write('\n[inbound_images]\nsave_dir = "media/uploads"\n\n[channels.discord]\n')
    const save = loadConfig().channels.discord?.saveInboundImages
    if (!save) throw new Error('saveInboundImages not set')
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const result = saveInboundImage(png, save)
    if (!result.ok) throw new Error(result.why)
    expect(savedImageLine(result.path)).toMatch(
      /^\[image attached: media\/uploads\/\d{8}T\d{6}Z-[0-9a-f]{8}\.png\]$/,
    )
  })

  test('an absolute path inside the workspace is kept, as a relative one', () => {
    write(`\n[inbound_images]\nsave_dir = "${dir}/workspace/uploads"\nkeep = 5\n`)
    expect(loadConfig().inboundImages).toEqual({ saveDir: 'uploads', keep: 5 })
  })

  test('a save_dir that escapes the workspace, or is the workspace, is refused', () => {
    for (const bad of ['../outside', 'uploads/../../x', '/tmp/elsewhere', '.', '..']) {
      write(`\n[inbound_images]\nsave_dir = "${bad}"\n`)
      expect(loadConfig().inboundImages).toBeUndefined()
    }
  })

  test('a keep below 1 falls back to the default', () => {
    write('\n[inbound_images]\nsave_dir = "uploads"\nkeep = 0\n')
    expect(loadConfig().inboundImages).toEqual({ saveDir: 'uploads', keep: 50 })
  })
})
