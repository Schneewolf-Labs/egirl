import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveRooms, resolveTeam } from '../../src/config/rooms'
import { log } from '../../src/util/logger'

/** [[rooms]] and [team]: shared Discord channels by slug, members by snowflake; bad entries drop. */

const REVIEWS = '111111111111111111'
const STANDUP = '222222222222222222'
const HOME = '333333333333333333'

describe('[[rooms]]', () => {
  let warn: ReturnType<typeof spyOn>
  beforeEach(() => {
    warn = spyOn(log, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  test('a Discord channel target by slug, with a default limit', () => {
    expect(
      resolveRooms([
        { name: 'reviews', to: `discord:${REVIEWS}` },
        { name: 'standup', to: `discord:${STANDUP}`, max_per_hour: 2 },
      ]),
    ).toEqual([
      { name: 'reviews', channelId: REVIEWS, maxPerHour: 6 },
      { name: 'standup', channelId: STANDUP, maxPerHour: 2 },
    ])
    expect(warn).not.toHaveBeenCalled()
  })

  test('none, or none usable, is undefined: no tool', () => {
    expect(resolveRooms(undefined)).toBeUndefined()
    expect(resolveRooms([])).toBeUndefined()
    expect(resolveRooms([{ name: 'x', to: 'discord:dm:42' }])).toBeUndefined()
  })

  test('bad targets are warned about and dropped', () => {
    const bad = [
      `discord:dm:${REVIEWS}`,
      'peer:luna',
      'matrix:!room:example.com',
      'discord:general',
      REVIEWS,
      'discord:',
    ]
    for (const to of bad) {
      warn.mockClear()
      expect(resolveRooms([{ name: 'reviews', to }])).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
    }
  })

  test('bad names, a missing target and a bad limit drop the entry and keep the rest', () => {
    const rooms = resolveRooms([
      { name: 'Reviews Room', to: `discord:${REVIEWS}` },
      { to: `discord:${REVIEWS}` },
      { name: 'nowhere' },
      { name: 'zero', to: `discord:${REVIEWS}`, max_per_hour: 0 },
      { name: 'half', to: `discord:${REVIEWS}`, max_per_hour: 1.5 },
      { name: 'reviews', to: `discord:${REVIEWS}` },
    ])
    expect(rooms).toEqual([{ name: 'reviews', channelId: REVIEWS, maxPerHour: 6 }])
    expect(warn).toHaveBeenCalledTimes(5)
  })

  test('a duplicate name or channel keeps the first', () => {
    const rooms = resolveRooms([
      { name: 'reviews', to: `discord:${REVIEWS}` },
      { name: 'reviews', to: `discord:${STANDUP}` },
      { name: 'prs', to: `discord:${REVIEWS}` },
    ])
    expect(rooms).toEqual([{ name: 'reviews', channelId: REVIEWS, maxPerHour: 6 }])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0]?.[1])).toContain('repeats a room name')
    expect(String(warn.mock.calls[1]?.[1])).toContain("repeats another room's channel")
  })

  test("the agent's own home channel is not a room", () => {
    const rooms = resolveRooms(
      [
        { name: 'home', to: `discord:${HOME}` },
        { name: 'reviews', to: `discord:${REVIEWS}` },
      ],
      ['dm', HOME],
    )
    expect(rooms).toEqual([{ name: 'reviews', channelId: REVIEWS, maxPerHour: 6 }])
    expect(String(warn.mock.calls[0]?.[1])).toContain("this agent's own channel")
  })
})

describe('[team]', () => {
  let warn: ReturnType<typeof spyOn>
  beforeEach(() => {
    warn = spyOn(log, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  test('names to snowflakes; bad names and ids are dropped', () => {
    expect(
      resolveTeam({
        members: {
          emma: '444444444444444444',
          nina: '555555555555555555',
          Oxana: '666666666666666666',
          kira: '<@777777777777777777>',
          zero: 'zero',
        },
      }),
    ).toEqual({ members: { emma: '444444444444444444', nina: '555555555555555555' } })
    expect(warn).toHaveBeenCalledTimes(3)
  })

  test('none usable is undefined', () => {
    expect(resolveTeam(undefined)).toBeUndefined()
    expect(resolveTeam({})).toBeUndefined()
    expect(resolveTeam({ members: { x: 'nope' } })).toBeUndefined()
  })
})

describe('loading [[rooms]] and [team]', () => {
  let dir: string
  const cwd = process.cwd()
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-rooms-config-')).replace(/\\/g, '/')
    process.chdir(dir)
  })
  afterEach(() => {
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  test('top level and per profile', async () => {
    const { loadConfig } = await import('../../src/config/index')
    const base = `[workspace]\npath = "${dir}/workspace"\n[skills]\ndirs = ["{workspace}/skills"]\n`
    const load = (extra: string) => {
      writeFileSync(join(dir, 'egirl.toml'), `${base}\n${extra}\n`)
      const config = loadConfig()
      return { rooms: config.rooms, team: config.team }
    }
    expect(load('')).toEqual({ rooms: undefined, team: undefined })
    expect(
      load(
        `[[rooms]]\nname = "reviews"\nto = "discord:${REVIEWS}"\nmax_per_hour = 3\n\n[team]\nmembers = { emma = "444444444444444444" }`,
      ),
    ).toEqual({
      rooms: [{ name: 'reviews', channelId: REVIEWS, maxPerHour: 3 }],
      team: { members: { emma: '444444444444444444' } },
    })
    expect(
      load(
        `[defaults]\nprofile = "lab"\n\n[[profiles.lab.rooms]]\nname = "standup"\nto = "discord:${STANDUP}"\n\n[profiles.lab.team]\nmembers = { nina = "555555555555555555" }`,
      ),
    ).toEqual({
      rooms: [{ name: 'standup', channelId: STANDUP, maxPerHour: 6 }],
      team: { members: { nina: '555555555555555555' } },
    })
  })
})
