import { describe, expect, test } from 'bun:test'
import { loadOptionalDep } from '../../src/util/optional-dep'

describe('loadOptionalDep', () => {
  test('loads an installed package', async () => {
    const mod = await loadOptionalDep<typeof import('yaml')>('yaml', 'YAML parsing')
    expect(typeof mod.parse).toBe('function')
  })

  test('throws an actionable install hint when a package is missing', async () => {
    const missing = '@schneewolf-labs/definitely-not-installed-pkg'
    await expect(loadOptionalDep(missing, 'the Discord channel')).rejects.toThrow(
      `Optional dependency "${missing}" is required for the Discord channel`,
    )
    await expect(loadOptionalDep(missing, 'the Discord channel')).rejects.toThrow(
      `bun add -g ${missing}`,
    )
  })
})
