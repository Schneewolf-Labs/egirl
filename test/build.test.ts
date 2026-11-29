import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { formatBuild, resolveBuild } from '../src/build'
import { runGit } from '../src/util/git'
import { VERSION } from '../src/version'

const NO_OVERRIDE = {}

describe('formatBuild', () => {
  test('known commit', () => {
    expect(formatBuild({ version: '1.0.0', commit: '7c2acbf', dirty: false })).toBe(
      '1.0.0 (7c2acbf)',
    )
  })

  test('dirty checkout', () => {
    expect(formatBuild({ version: '1.0.0', commit: '7c2acbf', dirty: true })).toBe(
      '1.0.0 (7c2acbf, modified)',
    )
  })

  test('unknown commit is the bare version', () => {
    expect(formatBuild({ version: '1.0.0', dirty: false })).toBe('1.0.0')
  })
})

describe('resolveBuild', () => {
  let repo: string
  let plain: string

  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), 'egirl-build-repo-'))
    plain = mkdtempSync(join(tmpdir(), 'egirl-build-plain-'))
    const git = (...args: string[]) => runGit(args, repo)
    await git('init', '-q')
    await git('config', 'user.email', 'test@example.com')
    await git('config', 'user.name', 'test')
    await git('config', 'commit.gpgsign', 'false')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    await git('add', 'a.txt')
    await git('commit', '-q', '-m', 'init')
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(plain, { recursive: true, force: true })
  })

  test('reads the short hash of a clean repo', async () => {
    const head = (await runGit(['rev-parse', 'HEAD'], repo)).stdout.trim()
    const build = await resolveBuild(repo, { env: NO_OVERRIDE })
    expect(build).toEqual({ version: VERSION, commit: head.slice(0, 7), dirty: false })
  })

  test('untracked files do not make it dirty', async () => {
    writeFileSync(join(repo, 'untracked.txt'), 'x\n')
    try {
      expect((await resolveBuild(repo, { env: NO_OVERRIDE })).dirty).toBe(false)
    } finally {
      rmSync(join(repo, 'untracked.txt'))
    }
  })

  test('a modified tracked file makes it dirty', async () => {
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    try {
      const build = await resolveBuild(repo, { env: NO_OVERRIDE })
      expect(build.commit).toHaveLength(7)
      expect(build.dirty).toBe(true)
    } finally {
      writeFileSync(join(repo, 'a.txt'), 'one\n')
    }
  })

  test('a directory that is not a repo has no commit', async () => {
    expect(await resolveBuild(plain, { env: NO_OVERRIDE })).toEqual({
      version: VERSION,
      dirty: false,
    })
  })

  test('EGIRL_BUILD_COMMIT overrides git', async () => {
    let called = false
    const build = await resolveBuild(repo, {
      env: { EGIRL_BUILD_COMMIT: 'abc1234' },
      run: async () => {
        called = true
        return { code: 0, stdout: 'ffffff\n', stderr: '' }
      },
    })
    expect(build).toEqual({ version: VERSION, commit: 'abc1234', dirty: false })
    expect(called).toBe(false)
  })

  test('a full SHA override is shortened', async () => {
    const sha = '7c2acbf0123456789abcdef0123456789abcdef0'
    const build = await resolveBuild(plain, { env: { EGIRL_BUILD_COMMIT: sha } })
    expect(build.commit).toBe('7c2acbf')
  })

  test('a hanging git times out to unknown', async () => {
    const started = Date.now()
    const build = await resolveBuild(repo, {
      env: NO_OVERRIDE,
      timeoutMs: 50,
      run: () => new Promise(() => {}),
    })
    expect(build).toEqual({ version: VERSION, dirty: false })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test('a throwing git does not throw', async () => {
    const build = await resolveBuild(repo, {
      env: NO_OVERRIDE,
      run: async () => {
        throw new Error('spawn git ENOENT')
      },
    })
    expect(build).toEqual({ version: VERSION, dirty: false })
  })

  test('a failing git is unknown', async () => {
    const build = await resolveBuild(repo, {
      env: NO_OVERRIDE,
      run: async () => ({ code: 128, stdout: '', stderr: 'fatal' }),
    })
    expect(build).toEqual({ version: VERSION, dirty: false })
  })

  describe('a package (no .git)', () => {
    function packageWith(info: string): string {
      const dir = mkdtempSync(join(tmpdir(), 'egirl-build-pkg-'))
      mkdirSync(join(dir, 'src'))
      writeFileSync(join(dir, 'src', 'build-info.json'), info)
      return dir
    }

    test('reads the commit prepack baked into src/build-info.json', async () => {
      const dir = packageWith('{"commit":"7c2acbf0123456789abcdef0123456789abcdef0","dirty":false}')
      try {
        const build = await resolveBuild(dir, { env: NO_OVERRIDE })
        expect(build).toEqual({ version: VERSION, commit: '7c2acbf', dirty: false })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    test('a build-info marked dirty says so', async () => {
      const dir = packageWith('{"commit":"7c2acbf","dirty":true}')
      try {
        expect(formatBuild(await resolveBuild(dir, { env: NO_OVERRIDE }))).toBe(
          `${VERSION} (7c2acbf, modified)`,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    test('does not ask git, and a broken build-info is unknown', async () => {
      const dir = packageWith('not json')
      let called = false
      try {
        const build = await resolveBuild(dir, {
          env: NO_OVERRIDE,
          run: async () => {
            called = true
            return { code: 0, stdout: 'ffffff\n', stderr: '' }
          },
        })
        expect(build).toEqual({ version: VERSION, dirty: false })
        expect(called).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    test('EGIRL_BUILD_COMMIT still wins', async () => {
      const dir = packageWith('{"commit":"7c2acbf","dirty":false}')
      try {
        const build = await resolveBuild(dir, { env: { EGIRL_BUILD_COMMIT: 'abc1234' } })
        expect(build.commit).toBe('abc1234')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})
