/**
 * The setup conversation end to end, with the terminal scripted and detection pointed at fake
 * servers. Nothing here touches the real home directory: cwd, home, PATH lookup, doctor and the
 * launcher are all injected.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSetup, type SetupDeps } from '../../src/commands/setup'
import type { RuntimeConfig } from '../../src/config'
import type { PromptIO } from '../../src/setup/prompt'

const llama = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/props') {
      return Response.json({
        default_generation_settings: { n_ctx: 16384 },
        model_path: '/m/Fake-7B.gguf',
      })
    }
    if (path === '/v1/models') return Response.json({ data: [{ id: 'Fake-7B.gguf' }] })
    return new Response('', { status: 404 })
  },
})
const openai = Bun.serve({
  port: 0,
  fetch: (req) =>
    new URL(req.url).pathname === '/v1/models'
      ? Response.json({ data: [{ id: 'alpha' }, { id: 'beta' }] })
      : new Response('', { status: 404 }),
})
afterAll(() => {
  llama.stop(true)
  openai.stop(true)
})

const LLAMA = `http://127.0.0.1:${llama.port}`
const OPENAI = `http://127.0.0.1:${openai.port}`
const CLOSED = 'http://127.0.0.1:1'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  process.exitCode = 0
})
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-setup-'))
  dirs.push(dir)
  return dir
}

interface Scripted {
  io: PromptIO
  asked: string[]
  printed: string[]
}

/** Answers questions in order; runs out = Enter. */
function scripted(answers: string[] = []): Scripted {
  const asked: string[] = []
  const printed: string[] = []
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colour codes
  const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')
  return {
    asked,
    printed,
    io: {
      ask: async (q) => {
        asked.push(plain(q))
        return answers.shift() ?? ''
      },
      secret: async (q) => {
        asked.push(plain(q))
        return answers.shift() ?? ''
      },
      print: (line) => printed.push(plain(line)),
    },
  }
}

function deps(
  io: PromptIO,
  over: Partial<SetupDeps> = {},
): SetupDeps & { doctored: RuntimeConfig[]; installs: number[] } {
  const doctored: RuntimeConfig[] = []
  const installs: number[] = []
  const home = tmp()
  // A fake checkout: a package install (no .git) skips the launcher, tested on its own below.
  const repoDir = tmp()
  mkdirSync(join(repoDir, '.git'))
  return {
    io,
    isTTY: true,
    cwd: tmp(),
    home,
    env: {},
    repoDir,
    serverUrls: [CLOSED, LLAMA],
    embeddingTargets: { qwen3vl: CLOSED, llamacpp: CLOSED },
    which: (c) => (c === 'claude' || c === 'codex' ? `/bin/${c}` : null),
    timeoutMs: 300,
    doctor: async (config) => {
      doctored.push(config)
    },
    install: () => {
      installs.push(1)
      return ['installed']
    },
    doctored,
    installs,
    ...over,
  }
}

const ws = (): string[] => ['--workspace', join(tmp(), 'ws')]

describe('egirl setup', () => {
  test('Enter at every question: detected server, first code agent, home config, doctor, launcher', async () => {
    const s = scripted()
    const d = deps(s.io)
    const outcome = await runSetup(ws(), d)
    expect(outcome.status).toBe('written')
    const path = join(d.home ?? '', '.egirl', 'egirl.toml')
    expect(outcome).toMatchObject({ path })
    const written = Bun.TOML.parse(readFileSync(path, 'utf-8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(written.local).toMatchObject({
      endpoint: LLAMA,
      model: 'Fake-7B.gguf',
      context_length: 16384,
    })
    expect(written.channels).toMatchObject({ code_agent: { provider: 'claude' } })
    expect(s.asked).toEqual([
      '  Use it as the operator? [Y/n]',
      '  Which one should egirl drive? [claude] / codex / none',
      'Add `egirl` to your PATH (~/.local/bin)? [Y/n]',
    ])
    expect(d.doctored).toHaveLength(1)
    expect(d.doctored[0]?.local.contextLength).toBe(16384)
    expect(d.installs).toHaveLength(1)
  })

  test('a checkout gets egirl.d/local.toml', async () => {
    const cwd = tmp()
    mkdirSync(join(cwd, 'src'))
    writeFileSync(join(cwd, 'src', 'index.ts'), '')
    writeFileSync(join(cwd, 'egirl.toml'), '[tools]\ntasks = true\n')
    const d = deps(scripted().io, { cwd, isTTY: false })
    const outcome = await runSetup([...ws(), '--no-install'], d)
    expect(outcome).toMatchObject({ status: 'written', path: join(cwd, 'egirl.d', 'local.toml') })
    expect(d.doctored[0]?.source.path).toBe(join(cwd, 'egirl.toml'))
    expect(d.doctored[0]?.tools.tasks).toBe(true)
  })

  test('--yes asks nothing; no TTY behaves as --yes and says so', async () => {
    const yes = scripted()
    await runSetup(['--yes', '--no-install', ...ws()], deps(yes.io))
    expect(yes.asked).toEqual([])

    const noTty = scripted()
    const d = deps(noTty.io, { isTTY: false })
    expect((await runSetup(ws(), d)).status).toBe('written')
    expect(noTty.asked).toEqual([])
    expect(noTty.printed[0]).toContain('No terminal on stdin')
    // --yes takes the default at the launcher question too.
    expect(d.installs).toHaveLength(1)
  })

  test('never overwrites without --force: prints the diff and stops', async () => {
    const config = join(tmp(), 'egirl.toml')
    writeFileSync(config, '# mine\n')
    const s = scripted()
    const d = deps(s.io, { isTTY: false })
    const outcome = await runSetup(['--config', config, ...ws()], d)
    expect(outcome.status).toBe('exists')
    expect(readFileSync(config, 'utf-8')).toBe('# mine\n')
    expect(s.printed).toContain('  - # mine')
    expect(d.doctored).toHaveLength(0)

    expect((await runSetup(['--config', config, '--force', ...ws()], d)).status).toBe('written')
    expect(readFileSync(config, 'utf-8')).toContain(`endpoint = "${LLAMA}"`)
  })

  test('init flags: --provider is --code-agent, --endpoint skips detection', async () => {
    const config = join(tmp(), 'egirl.toml')
    const d = deps(scripted().io, { isTTY: false, serverUrls: [] })
    await runSetup(
      [
        '--provider',
        'codex',
        '--endpoint',
        `${OPENAI}/`,
        '--config',
        config,
        '--no-install',
        ...ws(),
      ],
      d,
    )
    const written = Bun.TOML.parse(readFileSync(config, 'utf-8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(written.channels).toMatchObject({ code_agent: { provider: 'codex' } })
    expect(written.local).toMatchObject({ endpoint: OPENAI, model: 'alpha', hosted: true })
  })

  test('several servers: a numbered choice; several models: another', async () => {
    const s = scripted(['2', '2', 'none'])
    const config = join(tmp(), 'egirl.toml')
    const d = deps(s.io, { serverUrls: [LLAMA, OPENAI] })
    await runSetup(['--config', config, '--no-install', ...ws()], d)
    const written = Bun.TOML.parse(readFileSync(config, 'utf-8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(written.local).toMatchObject({ endpoint: OPENAI, model: 'beta', hosted: true })
    expect(written.tools).toMatchObject({ code_agent: false })
    expect(s.asked[0]).toBe('  Which one is the operator? [1]')
  })

  test('no server but claude on PATH: the Claude operator', async () => {
    const config = join(tmp(), 'egirl.toml')
    const d = deps(scripted().io, { isTTY: false, serverUrls: [CLOSED] })
    await runSetup(['--config', config, '--no-install', ...ws()], d)
    expect(d.doctored[0]?.local.isClaude).toBe(true)
    expect(d.doctored[0]?.operator?.provider).toBe('claude')
  })

  test('--operator antigravity writes an Antigravity operator and side-work config', async () => {
    const config = join(tmp(), 'egirl.toml')
    const home = tmp()
    const binDir = join(home, '.egirl', 'antigravity', 'bin')
    mkdirSync(binDir, { recursive: true })
    const bin = join(binDir, 'agy_acp_server.par')
    writeFileSync(bin, '')
    const s = scripted()
    const d = deps(s.io, {
      home,
      isTTY: false,
      serverUrls: [],
      which: () => null,
    })
    const outcome = await runSetup(
      ['--operator', 'antigravity', '--config', config, '--no-install', ...ws()],
      d,
    )
    expect(outcome.status).toBe('written')
    expect(d.doctored[0]?.operator?.provider).toBe('antigravity')
    expect(d.doctored[0]?.operator?.antigravityPath).toBe(bin)
    expect(d.doctored[0]?.local.isAntigravity).toBe(true)
    expect(d.doctored[0]?.channels.codeAgent?.provider).toBe('antigravity')
    expect(s.printed.join('\n')).toContain('egirl antigravity login')
  })

  test('no server and antigravity installed: prefers Antigravity as hosted operator', async () => {
    const config = join(tmp(), 'egirl.toml')
    const home = tmp()
    const binDir = join(home, '.egirl', 'antigravity', 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'agy_acp_server.par'), '')
    const d = deps(scripted().io, {
      home,
      isTTY: false,
      serverUrls: [CLOSED],
    })
    await runSetup(['--config', config, '--no-install', ...ws()], d)
    expect(d.doctored[0]?.operator?.provider).toBe('antigravity')
    expect(d.doctored[0]?.local.isAntigravity).toBe(true)
  })

  test('an endpoint that answers 401 asks for a key, writes it to .env (600), never prints it', async () => {
    const remote = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) =>
        req.headers.get('authorization') === 'Bearer sk-secret'
          ? Response.json({ data: [{ id: 'hosted-model' }] })
          : new Response('', { status: 401 }),
    })
    try {
      const dir = tmp()
      const config = join(dir, 'egirl.toml')
      // Local, but it answers 401: that alone is reason to ask.
      const endpoint = `http://127.0.0.1:${remote.port}`
      const s = scripted(['y', 'sk-secret'])
      const d = deps(s.io, { serverUrls: [] })
      const before = process.env.EGIRL_LOCAL_API_KEY
      await runSetup(['--endpoint', endpoint, '--config', config, '--no-install', ...ws()], d)
      if (before === undefined) delete process.env.EGIRL_LOCAL_API_KEY
      else process.env.EGIRL_LOCAL_API_KEY = before
      const envPath = join(dir, '.env')
      expect(readFileSync(envPath, 'utf-8')).toBe('EGIRL_LOCAL_API_KEY=sk-secret\n')
      // Windows has no POSIX permission bits: chmod is a no-op there and stat reports 0o666.
      if (process.platform !== 'win32') expect(statSync(envPath).mode & 0o777).toBe(0o600)
      expect(readFileSync(config, 'utf-8')).not.toContain('sk-secret')
      expect(s.printed.join('\n')).not.toContain('sk-secret')
      expect(d.doctored[0]?.local).toMatchObject({ model: 'hosted-model', isHosted: true })
    } finally {
      remote.stop(true)
    }
  })

  test('no .env when nothing needs one', async () => {
    const dir = tmp()
    await runSetup(
      ['--config', join(dir, 'egirl.toml'), '--no-install', ...ws()],
      deps(scripted().io, { isTTY: false }),
    )
    expect(existsSync(join(dir, '.env'))).toBe(false)
  })

  describe('installed as a package (no .git)', () => {
    test('writes ~/.egirl/egirl.toml, offers no launcher, and says `egirl cli`', async () => {
      const s = scripted()
      const pkg = tmp()
      const d = deps(s.io, { repoDir: pkg })
      const outcome = await runSetup(ws(), d)
      expect(outcome).toMatchObject({
        status: 'written',
        path: join(d.home as string, '.egirl', 'egirl.toml'),
      })
      expect(d.installs).toHaveLength(0)
      expect(s.asked.some((q) => q.includes('PATH'))).toBe(false)
      expect(s.printed.at(-1)).toBe('\nTry it:  egirl cli')
      expect(d.doctored[0]?.tools.tasks).toBe(true)
    })

    test('a --config egirl would not find on its own keeps EGIRL_CONFIG in the hint', async () => {
      const s = scripted()
      const config = join(tmp(), 'elsewhere.toml')
      const d = deps(s.io, { repoDir: tmp(), isTTY: false })
      await runSetup(['--config', config, ...ws()], d)
      expect(s.printed.at(-1)).toBe(`\nTry it:  EGIRL_CONFIG=${config} egirl cli`)
      expect(d.installs).toHaveLength(0)
    })

    test('run from bunx, the hint is `bunx egirl-agent cli`', async () => {
      const s = scripted()
      const bunx = join(tmp(), 'bunx-1000-egirl-agent@latest', 'node_modules', 'egirl-agent')
      mkdirSync(bunx, { recursive: true })
      await runSetup(ws(), deps(s.io, { repoDir: bunx, isTTY: false }))
      expect(s.printed.at(-1)).toBe('\nTry it:  bunx egirl-agent cli')
    })
  })
})
