import { describe, expect, test } from 'bun:test'
import { DISCORD_VERBOSITY, discordSurfaceNote } from '../../src/channels/discord-surface'
import type { RuntimeConfig } from '../../src/config'
import {
  createOperatorFactory,
  type Operator,
  type OperatorDeps,
  type OperatorFactoryDeps,
} from '../../src/operator'
import { DEFAULT_VERBOSITY, makeVerbosityStore } from '../../src/session/verbosity'

function factoryCapturing(additionalContext?: string): {
  make: ReturnType<typeof createOperatorFactory>
  built: OperatorDeps[]
} {
  const built: OperatorDeps[] = []
  const deps = { config: {} as RuntimeConfig, additionalContext } as OperatorFactoryDeps
  const make = createOperatorFactory(deps, (d) => {
    built.push(d)
    return {} as Operator
  })
  return { make, built }
}

describe('surface note', () => {
  test('a Discord session is built with the note, after the instance context', () => {
    const { make, built } = factoryCapturing('STANDUP')
    make('discord:dm:1', {
      surfaceNote: discordSurfaceNote({ isDM: true, userName: 'Nick' }),
    })
    const context = built[0]?.additionalContext ?? ''
    expect(context.startsWith('STANDUP\n\n')).toBe(true)
    expect(context).toContain("You're chatting with Nick in a Discord DM.")
    expect(context).toContain('short and conversational')
  })

  test('a CLI session gets no note', () => {
    const { make, built } = factoryCapturing('STANDUP')
    make('cli')
    expect(built[0]?.additionalContext).toBe('STANDUP')
    const bare = factoryCapturing()
    bare.make('cli')
    expect(bare.built[0]?.additionalContext).toBeUndefined()
  })

  test('a guild channel names the channel', () => {
    const note = discordSurfaceNote({ isDM: false, userName: 'Nick', channelName: 'home' })
    expect(note).toContain('#home')
  })

  test('with workspace attachments on, it mentions images, videos, documents, and ffmpeg', () => {
    const note = discordSurfaceNote({
      isDM: true,
      userName: 'Nick',
      uploadLimitBytes: 10 * 1024 * 1024,
    })
    expect(note).toContain('.mp4')
    expect(note).toContain('.md')
    expect(note).toContain('10.0 MB')
    expect(note).toContain('ffmpeg')
    expect(note).toContain('Do not write markdown pipe tables')
    expect(discordSurfaceNote({ isDM: true, userName: 'Nick' })).not.toContain('ffmpeg')
  })
})

describe('display defaults', () => {
  test('Discord hides tool lines by default; other surfaces keep them', () => {
    expect(makeVerbosityStore(DISCORD_VERBOSITY).get().tools).toBe(false)
    expect(makeVerbosityStore().get().tools).toBe(true)
    expect(DEFAULT_VERBOSITY.tools).toBe(true)
  })

  test('/tools on still turns them back on for a Discord conversation', () => {
    const store = makeVerbosityStore(DISCORD_VERBOSITY)
    expect(store.set({ tools: true }).tools).toBe(true)
  })
})
