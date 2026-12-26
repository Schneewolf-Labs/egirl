import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Message,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  User,
} from 'discord.js'
import type { AgentFactory } from '../agent'
import { DEFAULT_REACTIONS, type ReactionSets } from '../config/discord-reactions'
import type { ConfigDrift } from '../config/drift'
import type { HaltSwitch } from '../halt/state'
import type { Operator } from '../operator/types'
import type { LLMProvider } from '../providers/types'
import type { ReplyBroker } from '../report/broker'
import { type Caller, customCommands, isCommand } from '../session/commands'
import { EngagementTracker } from '../session/engagement'
import { makeVerbosityStore, type VerbosityStore } from '../session/verbosity'
import type { Skill } from '../skills/types'
import { log } from '../util/logger'
import { loadOptionalDep } from '../util/optional-dep'
import { describeAllowList, isAllowedByList } from './allowlist'
import { splitKeepingFences } from './chunk'
import {
  type BufferedMessage,
  evaluateRelevance,
  formatBatchForAgent,
  MessageBatcher,
} from './discord/batch-evaluator'
import {
  askButtonId,
  buttonRow,
  handleButton,
  newButtonToken,
  type StopControl,
  WorkLog,
} from './discord-buttons'
import {
  buildApplicationCommands,
  callerFor,
  registerApplicationCommands,
} from './discord-commands'
import { type DiscordFile, uploadLimitBytes, withImages } from './discord-images'
import { formatDiscordMarkdown } from './discord-markdown'
import { discordPins, type PinnableMessage } from './discord-pins'
import {
  type DiscordPresence,
  type DiscordPresenceConfig,
  startDiscordPresence,
} from './discord-presence'
import { reactionAck } from './discord-reactions'
import { plainCardText, type ReplyPayload, replyPayloads } from './discord-reply'
import {
  DISCORD_VERBOSITY,
  type DiscordWhere,
  discordStatusSink,
  discordSurfaceNote,
} from './discord-surface'
import { DM_TARGET, DM_TARGET_NO_OWNER } from './discord-target'
import {
  countBotHops,
  DEFAULT_TEAM_MAX_WAIT_MS,
  DEFAULT_TEAM_SETTLE_MS,
  hasOtherMentionedAgents,
  hopNote,
  hopNoteSince,
  isTeamMeta,
  mentionsUser,
  partitionRoomTimeline,
  roomHistory,
  roomMessage,
  teamTurnInput,
} from './discord-team'
import { canStartThread, ownThreadParent, turnThread } from './discord-threads'
import type { InboundImageSave } from './inbound-image-save'
import {
  type GatheredImages,
  gatherImages,
  IMAGE_ONLY_TEXT,
  type ImageAttachment,
  type ImageTurn,
  imageLines,
  imageMime,
  imageTurnFrom,
  MAX_INBOUND_IMAGES,
  prepareImageTurn,
} from './inbound-images'
import { LiveTurns } from './live-turns'
import { CARD_COLORS } from './rich'
import { runTurn } from './spine'
import type { ChatChannel, ChoiceMessage, ChoicePrompt, RichCard } from './types'

export interface DiscordConfig {
  token: string
  allowedChannels: string[] // Channel IDs or 'dm' for DMs
  allowedUsers: string[] // User IDs (empty = allow all)
  dmUsers?: string[] // Who may DM her, on top of allowedUsers; unset = allowedUsers alone
  ownerUsers: string[] // User IDs who may run owner-only commands
  passiveChannels: string[] // Channel IDs to passively monitor (respond without being tagged)
  batchWindowMs: number // Debounce window before evaluating a batch (ms)
  attachImagesFrom?: string[] // URL prefixes whose markdown images are uploaded as attachments
  workspacePath?: string // Her workspace dir; markdown images pointing inside it are attached
  builtinPermission?: 'everyone' | 'allowed' | 'owner' // who may run /think, /status, /context, /settings
  // Engagement policy for passive channels (see src/session/engagement.ts). When wakeWords is
  // non-empty or requireWake is false, these replace the relevance-model gate with deterministic
  // wake-word + conversation-window rules; otherwise the legacy local-model gate is used.
  wakeWords?: string[] // Names that wake her in a passive channel (empty = use the relevance model)
  conversationWindowMs?: number // How long a reply keeps the conversation open without a wake word
  requireWake?: boolean // false: engage on every message in a passive channel (it is hers alone)
  streamReplies?: boolean // false: the whole reply once the run ends, not a paragraph at a time
  reactions?: ReactionSets // acknowledgement emoji per state, validated at load (config/discord-reactions)
  reactOnlyReplies?: boolean // false: no react tool; every turn ends in a text reply
  threads?: boolean // false: no thread tool; a turn's reply always stays where it was asked
  pins?: boolean // false: no pin tool
  presence?: DiscordPresenceConfig // the bot's status shows what she is doing (discord-presence)
  teamChannels?: string[] // Rooms shared with other agents' bots (discord-team); implicitly allowed
  maxBotHops?: number // Bot turns in a row, since the last human, after which she stops answering bots
  /** Wait after a bot chunk in a team room before answering, reset on each follow-up chunk (ms). */
  teamBurstSettleMs?: number
  /** Cap on total team-room bot burst settle wait (ms). */
  teamBurstMaxWaitMs?: number
  saveInboundImages?: InboundImageSave // [inbound_images]: write attached images into the workspace
}

interface PendingTeamBurst {
  trigger: Message
  content: string
  images: ImageAttachment[]
  startedAt: number
  timer: ReturnType<typeof setTimeout>
}

interface ProcessMessageOptions {
  /** Raw triggering text for `asksSomething` when `content` wraps room history. */
  said?: string
  /** Team room multi-mention: allow reaction-only even if `said` asks a question. */
  allowQuestionReact?: boolean
  /** True for a team-room turn: send the finished reply cleanly instead of streaming paragraphs. */
  isTeam?: boolean
}

interface QueuedMessage {
  author: string
  content: string
}

interface QueuedTurn {
  kind: 'turn'
  /** Coalesce only within the same session and Discord channel/thread. */
  coalesceKey: string
  channelId: string
  /** Latest message in the turn; used as the reply and reaction target. */
  message: Message
  entries: QueuedMessage[]
  images: ImageAttachment[]
  gathered?: GatheredImages
  onDone?: () => void
}

interface QueuedTask {
  kind: 'task'
  run: () => Promise<void>
}

type QueueItem = QueuedTurn | QueuedTask

function authorName(message: Message): string {
  return message.author.displayName ?? message.author.username
}

/**
 * Turn one or more queued messages into a single agent input. A single message passes verbatim;
 * several messages are labelled by author so she can tell a burst or backlog apart.
 */
function formatQueuedEntries(entries: QueuedMessage[]): string {
  if (entries.length === 1) return entries[0]?.content ?? ''
  return entries.map((e) => `${e.author}: ${e.content}`).join('\n')
}

function mergeGatheredImages(list: GatheredImages[]): GatheredImages | undefined {
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  return {
    count: list.reduce((sum, g) => sum + g.count, 0),
    images: list.flatMap((g) => g.images).slice(0, MAX_INBOUND_IMAGES),
    failed: list.flatMap((g) => g.failed),
    unsaved: list.flatMap((g) => g.unsaved),
  }
}

function coalesceTurns(first: QueuedTurn, rest: QueuedTurn[]): QueuedTurn {
  if (rest.length === 0) return first
  const turns = [first, ...rest]
  const last = rest[rest.length - 1] ?? first
  const gathered = mergeGatheredImages(turns.flatMap((t) => (t.gathered ? [t.gathered] : [])))
  const callbacks = turns.flatMap((t) => (t.onDone ? [t.onDone] : []))
  return {
    kind: 'turn',
    coalesceKey: last.coalesceKey,
    channelId: last.channelId,
    message: last.message,
    entries: turns.flatMap((t) => t.entries),
    images: turns.flatMap((t) => t.images),
    ...(gathered ? { gathered } : {}),
    ...(callbacks.length > 0
      ? {
          onDone: () => {
            for (const fn of callbacks) fn()
          },
        }
      : {}),
  }
}

const DISCORD_MAX_MESSAGE_LENGTH = 2000

export interface ReactionEvent {
  emoji: string
  userId: string
  messageId: string
  isBot: boolean
}

export type ReactionHandler = (event: ReactionEvent) => void | Promise<void>

type DiscordJs = typeof import('discord.js')

/**
 * Whether a message's channel is in a configured list. A thread counts through its parent;
 * a DM matches only the given marker (or never, when there is none).
 */
function channelListed(
  message: Message,
  list: string[],
  dmMarker: string | undefined,
  dmType: number,
): boolean {
  if (message.channel.type === dmType) return dmMarker !== undefined && list.includes(dmMarker)
  if (list.includes(message.channel.id)) return true
  if ('parentId' in message.channel && message.channel.parentId) {
    return list.includes(message.channel.parentId)
  }
  return false
}

/** A message's attachments that are images a model takes (inbound-images.ts); others are ignored. */
function imageAttachments(message: Message): ImageAttachment[] {
  const all = message.attachments ? [...message.attachments.values()] : []
  return all
    .map((a) => ({ url: a.url, name: a.name, contentType: a.contentType, size: a.size }))
    .filter((a) => imageMime(a) !== undefined)
}

/**
 * What the running turn is handed for a message with images: inject takes text only. Images
 * already saved into the workspace (`got`) are named by path, so a tool can use them now.
 */
function interjectionText(content: string, imageCount: number, got?: GatheredImages): string {
  if (imageCount === 0) return content
  const saved = got?.images.filter((i) => i.path).length ?? 0
  const one = imageCount === 1
  const lead =
    saved > 0
      ? `[${one ? 'image' : `${imageCount} images`} attached; ${one ? 'it is' : 'they are'} not shown mid-turn, but a tool can use ${saved === 1 ? 'it by the path' : 'them by the paths'} below]`
      : one
        ? '[image attached; send it again after this turn to have it looked at]'
        : `[${imageCount} images attached; send them again after this turn to have them looked at]`
  const notes = [lead, ...(got ? imageLines(got, false) : [])]
  return [...(content === IMAGE_ONLY_TEXT ? [] : [content]), ...notes].join('\n')
}

/** Build a Discord embed from a transport-agnostic card, clamped to Discord's field limits. */
function buildEmbed(card: RichCard, EmbedBuilderCtor: DiscordJs['EmbedBuilder']): EmbedBuilder {
  const embed = new EmbedBuilderCtor()
  if (card.title) embed.setTitle(card.title.slice(0, 256))
  if (card.text) embed.setDescription(card.text.slice(0, 4096))
  if (card.url) embed.setURL(card.url)
  if (card.status) embed.setColor(CARD_COLORS[card.status])
  if (card.footer) embed.setFooter({ text: card.footer.slice(0, 2048) })
  if (card.fields?.length) {
    embed.addFields(
      card.fields.slice(0, 25).map((f) => ({
        name: f.name.slice(0, 256) || '​',
        value: f.value.slice(0, 1024) || '​',
        inline: f.inline ?? false,
      })),
    )
  }
  return embed
}

export class DiscordChannel implements ChatChannel {
  readonly name = 'discord'
  private client: Client | undefined
  private discord: DiscordJs | undefined
  private agentFactory: AgentFactory
  /** Skills the agent was built with; the ones declaring `egirl.command` become slash commands. */
  private readonly skills: Skill[]
  private sessions: Map<string, Operator> = new Map()
  private verbosity: Map<string, VerbosityStore> = new Map()
  private config: DiscordConfig
  private ready = false
  private reactionHandlers: ReactionHandler[] = []
  private messageQueue: QueueItem[] = []
  /** Turns running per conversation, so a message sent meanwhile is handed to them. */
  private liveTurns = new LiveTurns()
  private processing = false
  private batcher: MessageBatcher | null = null
  private engagement: EngagementTracker | null = null
  private localProvider: LLMProvider | null = null
  private broker: ReplyBroker | undefined
  private configDrift: ConfigDrift | undefined
  private halt: HaltSwitch | undefined
  /** Recent turns' tool calls, for Show work. */
  private work = new WorkLog()
  /** Stop buttons of the turns running now, by button id. */
  private stops = new Map<string, StopControl>()
  /**
   * Session key -> the thread its running turn moved to (and the channel it left), so a button
   * ask raised by that session's own work follows it. Asks from anything else stay put.
   */
  private threadRoutes = new Map<string, { channelId: string; threadId: string }>()
  /** Whether the instance's model can view images; undefined is not known (images go through). */
  private canSeeImages: boolean | undefined
  /** The bot's status, following the runs in this process; undefined when turned off. */
  private presence: DiscordPresence | undefined
  /** Pending bot bursts settling in team rooms, keyed by `${channelId}:${authorId}`. */
  private teamBursts = new Map<string, PendingTeamBurst>()
  /** Team-room message ids already absorbed into a processed burst, to skip duplicate turns. */
  private handledTeamIds = new Set<string>()

  constructor(
    agentFactory: AgentFactory,
    config: DiscordConfig,
    localProvider?: LLMProvider,
    broker?: ReplyBroker,
    skills: Skill[] = [],
  ) {
    this.agentFactory = agentFactory
    this.config = config
    this.broker = broker
    this.skills = skills

    if (config.passiveChannels.length > 0) {
      this.batcher = new MessageBatcher({ windowMs: config.batchWindowMs }, (channelId, messages) =>
        this.handleBatch(channelId, messages),
      )
      const engagementEnabled = (config.wakeWords?.length ?? 0) > 0 || config.requireWake === false
      if (engagementEnabled) {
        // Deterministic wake-word + conversation-window gating. No model call; see engagement.ts.
        const conversationWindowMs = config.conversationWindowMs ?? 120_000
        const requireWake = config.requireWake ?? true
        this.engagement = new EngagementTracker({
          wakeWords: config.wakeWords ?? [],
          conversationWindowMs,
          requireWake,
        })
        log.info(
          'discord',
          `Engagement policy on ${config.passiveChannels.length} channel(s): wake=[${(config.wakeWords ?? []).join(', ')}], window=${conversationWindowMs}ms, requireWake=${requireWake}`,
        )
      } else if (localProvider) {
        // Legacy behavior: a local model decides whether to join each buffered batch.
        this.localProvider = localProvider
        log.info(
          'discord',
          `Passive monitoring (relevance model) enabled for ${config.passiveChannels.length} channel(s), batch window ${config.batchWindowMs}ms`,
        )
      } else {
        log.warn(
          'discord',
          `passive_channels set but neither wake_words nor a local model is available — nothing will trigger in them`,
        )
      }
    }
  }

  /** The config files as read at startup, so /settings can say when they changed since. */
  useConfigDrift(drift: ConfigDrift): void {
    this.configDrift = drift
  }

  /** The instance's halt switch: /halt and /resume work here, and turns stop while halted. */
  useHalt(halt: HaltSwitch): void {
    this.halt = halt
  }

  /** false: attached images are not sent; the turn says the model cannot view them. */
  useImageSupport(canSee: boolean | undefined): void {
    this.canSeeImages = canSee
  }

  /** Register a handler called when a reaction is added to any message */
  onReaction(handler: ReactionHandler): void {
    this.reactionHandlers.push(handler)
  }

  private setupEventHandlers(client: Client, Events: DiscordJs['Events']): void {
    client.once(Events.ClientReady, (readyClient) => {
      this.ready = true
      log.info('discord', `Logged in as ${readyClient.user.tag}`)
      // Cosmetic registration: the same vocabulary as typed text, offered with autocomplete.
      void registerApplicationCommands(
        readyClient,
        this.config.token,
        buildApplicationCommands(customCommands(this.skills)),
      )
      log.info('discord', `Allowed channels: ${this.config.allowedChannels.join(', ')}`)
      log.info('discord', `Users allowed: ${describeAllowList(this.config.allowedUsers)}`)
      if (this.config.dmUsers) {
        log.info('discord', `DMs allowed: ${describeAllowList(this.config.dmUsers)}`)
      }
      if (this.config.allowedUsers.length === 0) {
        log.warn(
          'discord',
          'Empty allow-list: refusing every sender. Set [channels.discord].allowed_users (or "*" to allow anyone).',
        )
      }
    })

    // A freshly (re)connected shard picks up wherever it left off: presence needs to reflect
    // that new connection, not whatever was set before the drop.
    client.on(Events.ShardReady, () => this.presence?.refresh())
    client.on(Events.ShardResume, () => this.presence?.refresh())

    client.on(Events.MessageCreate, async (message) => {
      await this.handleMessage(message)
    })

    client.on(Events.InteractionCreate, async (interaction) => {
      if (interaction.isButton()) {
        await this.handlePress(interaction).catch((error) =>
          log.error('discord', 'Button press failed:', error),
        )
        return
      }
      if (!interaction.isChatInputCommand()) return
      await this.handleSlash(interaction).catch((error) =>
        log.error('discord', 'Slash command failed:', error),
      )
    })

    client.on(Events.MessageReactionAdd, async (reaction, user) => {
      await this.handleReaction(reaction, user)
    })

    client.on(Events.Error, (error) => {
      log.error('discord', 'Client error:', error)
    })
  }

  private async handleReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    // Fetch partial reaction/message if needed
    if (reaction.partial) {
      try {
        await reaction.fetch()
      } catch (error) {
        log.debug('discord', 'Failed to fetch partial reaction:', error)
        return
      }
    }

    const emoji = reaction.emoji.name ?? reaction.emoji.id ?? 'unknown'
    const isBot = user.bot ?? false

    log.debug('discord', `Reaction ${emoji} from ${user.id} on ${reaction.message.id}`)

    const event: ReactionEvent = {
      emoji,
      userId: user.id,
      messageId: reaction.message.id,
      isBot,
    }

    for (const handler of this.reactionHandlers) {
      try {
        await handler(event)
      } catch (error) {
        log.error('discord', 'Reaction handler error:', error)
      }
    }
  }

  private resolveSessionKey(message: Message): string {
    // A thread she started carries on its parent channel's conversation (discord-threads.ts).
    const parentId = ownThreadParent(message.channel, this.client?.user?.id)
    if (parentId) return `discord:channel:${parentId}`
    const channelType = this.discord?.ChannelType
    if (channelType && message.channel.type === channelType.DM) {
      return `discord:dm:${message.author.id}`
    }
    if (
      channelType &&
      (message.channel.type === channelType.PublicThread ||
        message.channel.type === channelType.PrivateThread ||
        message.channel.type === channelType.AnnouncementThread)
    ) {
      return `discord:thread:${message.channel.id}`
    }
    return `discord:channel:${message.channel.id}`
  }

  private getOrCreateAgent(sessionKey: string, where: DiscordWhere): Operator {
    let agent = this.sessions.get(sessionKey)
    if (!agent) {
      agent = this.agentFactory(sessionKey, { surfaceNote: discordSurfaceNote(where) })
      this.sessions.set(sessionKey, agent)
      log.debug('discord', `Created agent for session ${sessionKey}`)
    }
    return agent
  }

  private async handleMessage(message: Message): Promise<void> {
    // Never her own messages. Other bots are heard only in a team room (discord-team.ts).
    const selfId = this.client?.user?.id
    if (message.author.id === selfId) return
    const isTeam = selfId !== undefined && this.isTeamChannel(message)
    if (message.author.bot) {
      if (isTeam) this.handleTeamMessage(message, selfId, true)
      return
    }

    // Check if user is allowed (a DM also has to pass dm_users, when it is set)
    const isDM = message.channel.type === (this.discord?.ChannelType.DM ?? 1)
    if (!this.isUserAdmitted(message.author.id, isDM)) {
      log.debug(
        'discord',
        `Ignoring ${isDM ? 'DM' : 'message'} from non-allowed user: ${message.author.tag}`,
      )
      return
    }

    // A pending report ask on this channel consumes the message as its answer — no mention
    // needed: the human is replying to the agent's question, not starting a new turn.
    const from = message.author.displayName ?? message.author.username
    if (this.broker?.tryDeliver('discord', message.channel.id, message.content.trim(), from)) return
    // In a thread she started, an ask parked on its parent channel is answered here too.
    const parentId = ownThreadParent(message.channel, this.client?.user?.id)
    if (parentId && this.broker?.tryDeliver('discord', parentId, message.content.trim(), from)) {
      return
    }

    if (isTeam && selfId) {
      this.handleTeamMessage(message, selfId, false)
      return
    }

    const isMentioned = this.isMentioned(message)
    const isPassive = this.isPassiveChannel(message)

    // Check if channel is allowed (passive channels are implicitly allowed)
    if (!isPassive && !this.isChannelAllowed(message)) {
      return
    }

    // Get the message content (strip bot mention if present). A message that is only images
    // still says something, so it goes through the same gates as text below.
    const images = imageAttachments(message)
    const content = this.extractContent(message) || (images.length > 0 ? IMAGE_ONLY_TEXT : '')

    // A command answers at once, ahead of whatever turn the queue is waiting on -- asking
    // whether she is busy must not itself wait until she is not. A custom command that expands
    // into a turn queues behind the turn in flight on the loop itself (Operator.run). Commands
    // are handled even in a passive channel, so the engagement gate never swallows one.
    if (content.trim() && isCommand(content)) {
      this.processMessage(message, content).catch((error) => {
        log.error('discord', 'Command failed:', error)
      })
      return
    }

    // Passive channel: decide engagement, then buffer so a burst coalesces into one turn.
    if (isPassive && this.batcher) {
      if (this.engagement) {
        // Scan the raw text for a wake word; a direct @mention counts as addressed.
        const decision = this.engagement.consider({
          conversationId: message.channel.id,
          text: message.content,
          addressed: isMentioned,
        })
        if (!decision.engage) {
          log.debug('discord', `Staying quiet in ${message.channel.id} (${decision.reason})`)
          return
        }
        const buffered = content.trim()
        if (!buffered) return
        const entry: QueuedMessage = { author: authorName(message), content: buffered }
        const requeue = (got: GatheredImages) =>
          this.enqueueTurn({
            message,
            entries: [entry],
            images: [],
            gathered: got,
            onDone: () => this.engagement?.noteReply(message.channel.id),
          })
        if (this.tryInterject(message, buffered, images, requeue)) return
        log.debug('discord', `Engaging in ${message.channel.id} (${decision.reason}); buffering`)
        this.batcher.add(message.channel.id, {
          author: entry.author,
          authorId: message.author.id,
          content: buffered,
          timestamp: message.createdAt,
          message,
        })
        return
      }

      // Legacy relevance-model path: buffer non-mentions; a mention flushes and runs now.
      if (message.guild && !isMentioned) {
        const buffered = content.trim()
        if (!buffered) return
        log.debug(
          'discord',
          `Buffering passive message from ${message.author.tag} in ${message.channel.id}`,
        )
        this.batcher.add(message.channel.id, {
          author: message.author.displayName ?? message.author.username,
          authorId: message.author.id,
          content: buffered,
          timestamp: message.createdAt,
          message,
        })
        return
      }
      this.batcher.flushNow(message.channel.id)
    }

    // A non-passive guild channel only responds when mentioned; DMs always respond.
    if (!isPassive && message.guild && !isMentioned) return

    if (!content.trim()) return

    // A turn already running in this conversation takes the message mid-run.
    const entry: QueuedMessage = { author: authorName(message), content }
    const requeue = (got: GatheredImages) =>
      this.enqueueTurn({ message, entries: [entry], images: [], gathered: got })
    if (this.tryInterject(message, content, images, requeue)) return

    // Enqueue to prevent concurrent access to shared Operator context
    this.enqueueTurn({ message, entries: [entry], images })
  }

  /**
   * A message in a team room. Everything said there is context, read from the room's latest tail
   * when she next answers; she answers only an explicit `<@id>` mention of her, from an allowed
   * human or another bot. A bot's mention waits briefly for the rest of its burst to land before
   * queuing, so multi-chunk replies arrive whole. A bot's mention is refused once the room has
   * gone max_bot_hops bot turns without a human. Commands and pending asks are a human's alone.
   */
  private handleTeamMessage(message: Message, selfId: string, isBot: boolean): void {
    const burstKey = `${message.channel.id}:${message.author.id}`
    const pending = isBot ? this.teamBursts.get(burstKey) : undefined
    if (pending) {
      if (isTeamMeta(message)) return
      const extraImages = imageAttachments(message)
      if (extraImages.length > 0) pending.images.push(...extraImages)
      this.rescheduleTeamBurst(burstKey, pending)
      return
    }
    if (!mentionsUser(message.content, selfId)) {
      log.debug(
        'discord',
        `Team room ${message.channel.id}: ${message.author.tag} heard, not addressed`,
      )
      return
    }
    const images = imageAttachments(message)
    const content = this.extractContent(message) || (images.length > 0 ? IMAGE_ONLY_TEXT : '')
    if (!content.trim()) return
    if (!isBot && isCommand(content)) {
      this.processMessage(message, content).catch((error) => {
        log.error('discord', 'Command failed:', error)
      })
      return
    }
    const from = roomMessage(message).authorName
    const requeue = (got: GatheredImages) =>
      this.enqueueTask(() => this.runTeamTurn(message, content, [], isBot, got))
    if (!isBot && this.tryInterject(message, `[${from}]: ${content}`, images, requeue)) return
    const settleMs = this.config.teamBurstSettleMs ?? DEFAULT_TEAM_SETTLE_MS
    if (isBot && settleMs > 0) {
      this.scheduleTeamBurst(burstKey, message, content, images)
      return
    }
    this.enqueueTask(() => this.runTeamTurn(message, content, images, isBot))
  }

  private scheduleTeamBurst(
    key: string,
    trigger: Message,
    content: string,
    images: ImageAttachment[],
  ): void {
    const settleMs = this.config.teamBurstSettleMs ?? DEFAULT_TEAM_SETTLE_MS
    const maxWaitMs = this.config.teamBurstMaxWaitMs ?? DEFAULT_TEAM_MAX_WAIT_MS
    const delay = Math.max(0, Math.min(settleMs, maxWaitMs))
    const pending: PendingTeamBurst = {
      trigger,
      content,
      images: [...images],
      startedAt: Date.now(),
      timer: setTimeout(() => this.flushTeamBurst(key), delay),
    }
    this.teamBursts.set(key, pending)
  }

  private rescheduleTeamBurst(key: string, pending: PendingTeamBurst): void {
    clearTimeout(pending.timer)
    const settleMs = this.config.teamBurstSettleMs ?? DEFAULT_TEAM_SETTLE_MS
    const maxWaitMs = this.config.teamBurstMaxWaitMs ?? DEFAULT_TEAM_MAX_WAIT_MS
    const remaining = maxWaitMs - (Date.now() - pending.startedAt)
    if (remaining <= 0) {
      this.flushTeamBurst(key)
      return
    }
    pending.timer = setTimeout(() => this.flushTeamBurst(key), Math.min(settleMs, remaining))
  }

  private flushTeamBurst(key: string): void {
    const pending = this.teamBursts.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    this.teamBursts.delete(key)
    this.enqueueTask(() => this.runTeamTurn(pending.trigger, pending.content, pending.images, true))
  }

  private rememberTeamIds(ids: string[]): void {
    for (const id of ids) this.handledTeamIds.add(id)
    while (this.handledTeamIds.size > 200) {
      const oldest = this.handledTeamIds.values().next().value
      if (oldest === undefined) break
      this.handledTeamIds.delete(oldest)
    }
  }

  /** Read the room's latest tail, stitch any burst, apply the hop limit, and answer. */
  private async runTeamTurn(
    message: Message,
    content: string,
    images: ImageAttachment[],
    isBot: boolean,
    gathered?: GatheredImages,
  ): Promise<void> {
    const self = this.client?.user
    if (!self) return
    if (message.id && this.handledTeamIds.has(message.id)) {
      log.debug(
        'discord',
        `Team room ${message.channel.id}: skipping ${message.id}, already handled in an earlier burst`,
      )
      return
    }
    const recent = await roomHistory(message).catch((error) => {
      log.warn('discord', `Could not read team room ${message.channel.id}:`, error)
      return []
    })
    const part = partitionRoomTimeline({ ...roomMessage(message), content }, recent)
    const isHuman = (id: string) => this.isUserAllowed(id)
    const maxHops = this.config.maxBotHops ?? 6
    if (isBot) {
      const hops = countBotHops(part.timeline, isHuman)
      if (hops >= maxHops) {
        log.info(
          'discord',
          `Team room ${message.channel.id}: ${hops} bot turns since a human (max ${maxHops}); not answering ${message.author.tag}`,
        )
        if (!hopNoteSince(part.timeline, isHuman) && 'send' in message.channel) {
          await message.channel
            .send(hopNote(maxHops))
            .catch((error) => log.warn('discord', 'Could not post the hop note:', error))
        }
        return
      }
    }
    this.rememberTeamIds(part.burstIds)
    const input = teamTurnInput(
      part.trigger,
      part.before,
      { id: self.id, name: self.displayName ?? self.username },
      part.after,
    )
    const otherAgentRepliedAfter = part.after.some(
      (m) => m.isBot && m.authorId !== self.id && !isTeamMeta(m),
    )
    const allowQuestionReact =
      hasOtherMentionedAgents(part.trigger, self.id) || otherAgentRepliedAfter
    await this.processMessage(message, input, images, gathered, {
      said: part.trigger.content,
      allowQuestionReact,
      isTeam: true,
    })
  }

  /**
   * Hand a message to the turn already running in its conversation, so a correction or an
   * afterthought is seen at her next step rather than after the whole run. 👂 tells the human it
   * was heard. False when nothing there is listening (no turn, the reply is already written, or
   * the operator cannot take one mid-run); the caller then queues it as a turn of its own.
   * Operator.inject takes text only, so attached images are not handed over: a note says so.
   * With [inbound_images] save_dir they are saved first and the note names their paths; a turn
   * that stops listening during the download gets the message through `requeue` instead, with
   * the images already downloaded and saved.
   */
  private tryInterject(
    message: Message,
    content: string,
    images: ImageAttachment[],
    requeue: (got: GatheredImages) => void,
  ): boolean {
    const agent = this.sessions.get(this.resolveSessionKey(message))
    if (!agent) return false
    const save = this.config.saveInboundImages
    if (images.length > 0 && save) {
      if (!this.liveTurns.isListening(agent)) return false
      void gatherImages(images, { save })
        .then((got) => {
          const text = interjectionText(content, images.length, got)
          if (this.liveTurns.interject(agent, text)) this.heard(message)
          else requeue(got)
        })
        .catch((error) => log.error('discord', 'Could not hand over saved images:', error))
      return true
    }
    if (!this.liveTurns.interject(agent, interjectionText(content, images.length))) return false
    this.heard(message)
    return true
  }

  /** 👂: an interjection reached the running turn. */
  private heard(message: Message): void {
    log.info('discord', `Interjection from ${message.author.tag} into the running turn`)
    message.react('👂').catch((error) => log.debug('discord', 'Could not react 👂:', error))
  }

  /** The upload limit the surface note names, when she can attach files from her workspace. */
  private attachLimit(premiumTier?: number): Pick<DiscordWhere, 'uploadLimitBytes'> {
    return this.config.workspacePath ? { uploadLimitBytes: uploadLimitBytes(premiumTier) } : {}
  }

  /** Where a message's conversation is, for the session's surface note. */
  private whereOf(message: Message): DiscordWhere {
    const dmType = this.discord?.ChannelType.DM ?? 1
    const channel = message.channel
    return {
      isDM: channel.type === dmType,
      userName: message.author.displayName ?? message.author.username,
      channelName: 'name' in channel && typeof channel.name === 'string' ? channel.name : undefined,
      ...this.attachLimit(message.guild?.premiumTier),
    }
  }

  private enqueueItem(item: QueueItem): void {
    this.messageQueue.push(item)
    if (!this.processing) {
      this.drainQueue()
    }
  }

  private enqueueTask(run: () => Promise<void>): void {
    this.enqueueItem({ kind: 'task', run })
  }

  private enqueueTurn(turn: Omit<QueuedTurn, 'kind' | 'coalesceKey' | 'channelId'>): void {
    const channelId = turn.message.channel.id
    this.enqueueItem({
      kind: 'turn',
      coalesceKey: `${this.resolveSessionKey(turn.message)}:${channelId}`,
      channelId,
      ...turn,
    })
  }

  /**
   * Fold any other queued turns for the same conversation and channel — plus any engaged
   * passive-channel messages still sitting in the debounce buffer — into one turn.
   */
  private takeCoalescedTurn(first: QueuedTurn): QueuedTurn {
    const extra: QueuedTurn[] = []
    const remaining: QueueItem[] = []
    for (const item of this.messageQueue) {
      if (item.kind === 'turn' && item.coalesceKey === first.coalesceKey) {
        extra.push(item)
      } else {
        remaining.push(item)
      }
    }
    this.messageQueue = remaining

    if (
      this.engagement &&
      this.batcher &&
      !this.halt?.isHalted() &&
      !this.halt?.drain.isDraining()
    ) {
      const buffered = this.batcher.flushNow(first.channelId)
      const last = buffered[buffered.length - 1]?.message
      if (last) {
        extra.push({
          kind: 'turn',
          coalesceKey: first.coalesceKey,
          channelId: first.channelId,
          message: last,
          entries: buffered.map((m) => ({ author: m.author, content: m.content })),
          images: buffered.flatMap((m) => imageAttachments(m.message)),
          onDone: () => this.engagement?.noteReply(first.channelId),
        })
      }
    }

    const merged = coalesceTurns(first, extra)
    if (extra.length > 0) {
      log.info(
        'discord',
        `Coalesced ${merged.entries.length} queued message(s) in ${first.channelId} into one turn`,
      )
    }
    return merged
  }

  private async runQueuedTurn(turn: QueuedTurn): Promise<void> {
    const content = formatQueuedEntries(turn.entries)
    try {
      await this.processMessage(turn.message, content, turn.images, turn.gathered)
    } finally {
      turn.onDone?.()
    }
  }

  private async drainQueue(): Promise<void> {
    this.processing = true
    while (this.messageQueue.length > 0) {
      const item = this.messageQueue.shift()
      if (!item) break
      try {
        if (item.kind === 'task') {
          await item.run()
        } else {
          await this.runQueuedTurn(this.takeCoalescedTurn(item))
        }
      } catch (error) {
        log.error('discord', 'Queued message processing failed:', error)
      }
    }
    this.processing = false
  }

  /**
   * Prepare inbound images for a turn, merging any attachments not yet downloaded with images
   * already gathered by a raced interjection (capped at MAX_INBOUND_IMAGES).
   */
  private async resolveImageTurn(
    content: string,
    attachments: ImageAttachment[],
    gathered?: GatheredImages,
  ): Promise<ImageTurn> {
    const opts = { save: this.config.saveInboundImages }
    if (!gathered) {
      return prepareImageTurn(content, attachments, this.canSeeImages, opts)
    }
    const wanted = attachments.filter((a) => imageMime(a) !== undefined)
    if (wanted.length === 0) {
      return imageTurnFrom(content, gathered, this.canSeeImages)
    }
    if (this.canSeeImages === false && !opts.save) {
      return imageTurnFrom(
        content,
        { ...gathered, count: gathered.count + wanted.length },
        this.canSeeImages,
      )
    }
    const remaining = Math.max(0, MAX_INBOUND_IMAGES - gathered.images.length)
    const extra = remaining > 0 ? await gatherImages(wanted.slice(0, remaining), opts) : undefined
    const combined: GatheredImages = {
      count: gathered.count + wanted.length,
      images: [...gathered.images, ...(extra?.images ?? [])].slice(0, MAX_INBOUND_IMAGES),
      failed: [...gathered.failed, ...(extra?.failed ?? [])],
      unsaved: [...gathered.unsaved, ...(extra?.unsaved ?? [])],
    }
    return imageTurnFrom(content, combined, this.canSeeImages)
  }

  /**
   * A reply chunk, with allowed markdown images and videos uploaded as attachments (see
   * discord-images), up to the upload limit of `premiumTier` (the guild's boost tier; none in a DM).
   */
  private async payload(
    chunk: string,
    premiumTier?: number,
  ): Promise<string | { content?: string; files: DiscordFile[] }> {
    const p = await withImages(
      chunk,
      this.config.attachImagesFrom ?? [],
      this.config.workspacePath,
      premiumTier,
    )
    // Nothing left: the chunk was only a reference to an image that does not exist.
    if (p.files.length === 0) return p.content || '(empty response)'
    return { ...(p.content ? { content: p.content } : {}), files: p.files }
  }

  /** A reply (or a streamed part of one) as messages: long blocks as files, images uploaded. */
  private replyPayloads(
    text: string,
    premiumTier: number | undefined,
    workId?: string,
  ): Promise<ReplyPayload[]> {
    return replyPayloads(text, {
      maxLength: DISCORD_MAX_MESSAGE_LENGTH,
      workId,
      images: (chunk) =>
        withImages(
          chunk,
          this.config.attachImagesFrom ?? [],
          this.config.workspacePath,
          premiumTier,
        ),
    })
  }

  private async processMessage(
    message: Message,
    content: string,
    attachments: ImageAttachment[] = [],
    gathered?: GatheredImages,
    opts?: ProcessMessageOptions,
  ): Promise<void> {
    log.info('discord', `Message from ${message.author.tag}: ${content.slice(0, 100)}...`)
    // Downloaded here, in the queue, so a slow download never reorders messages in a burst.
    // `gathered`: an interjection that came too late already downloaded (and saved) them.
    const pictured = await this.resolveImageTurn(content, attachments, gathered)

    const sessionKey = this.resolveSessionKey(message)
    const agent = this.getOrCreateAgent(sessionKey, this.whereOf(message))
    const channel = message.channel
    const tier = message.guild?.premiumTier

    // Once the turn moves to a thread (the thread tool), the rest of it is posted there.
    const thread =
      this.config.threads !== false && canStartThread(message)
        ? turnThread(message, this.client?.user?.id, (t) => {
            this.threadRoutes.set(sessionKey, { channelId: channel.id, threadId: t.id })
            this.engagement?.noteReply(t.id)
          })
        : undefined
    // Whether anything of the reply landed in the thread, and whether the turn was stopped.
    let isThreadPosted = false
    let isStopped = false
    let hasReacted = false
    // The first piece is a reply to the triggering message; the rest follow as plain sends.
    let replied = false
    // What this turn posted, in order, for pinning its reply (discord-pins).
    const posted: PinnableMessage[] = []
    const post = async (payload: string | ReplyPayload): Promise<void> => {
      const moved = thread?.moved()
      if (moved) {
        isThreadPosted = true
        posted.push(await moved.send(payload))
      } else if (!replied) {
        replied = true
        posted.push(await message.reply(payload))
      } else if ('send' in channel) {
        posted.push(await channel.send(payload))
      }
    }
    // The status line carries a Stop button for this turn while it runs.
    const stopId = newButtonToken()
    const ack = reactionAck(message, {
      sets: this.config.reactions ?? DEFAULT_REACTIONS,
      botId: () => this.client?.user?.id,
    })
    const status =
      'send' in channel
        ? discordStatusSink({ send: (p) => (thread?.moved() ?? channel).send(p) }, stopId)
        : undefined
    if (status) {
      this.stops.set(stopId, {
        stop: async (by) => {
          if (!agent.interrupt()) return
          isStopped = true
          log.info('discord', `Turn in ${channel.id} stopped by ${by}`)
          await status.halt(`⏹️ Stopped by ${by}`)
        },
      })
    }
    try {
      await runTurn(
        agent,
        {
          channel: 'discord',
          target: channel.id,
          maxLength: DISCORD_MAX_MESSAGE_LENGTH,
          format: 'markdown',
          send: async (chunk) => post(await this.payload(chunk, tier)),
          reply: async (text, turn) => {
            const workId =
              turn.toolLines.length > 0 ? this.work.add(sessionKey, turn.toolLines) : undefined
            const payloads = await this.replyPayloads(text, tier, workId)
            if (payloads.length === 0) payloads.push({ content: '(empty response)' })
            for (const payload of payloads) await post(payload)
          },
          // In a team room, hold the reply until the turn ends so paragraph 1 never pings
          // another bot before paragraphs 2..N (or mid-turn tool results) are written.
          ...(!opts?.isTeam &&
            this.config.streamReplies !== false && {
              stream: async (paragraph: string) => {
                for (const payload of await this.replyPayloads(paragraph, tier)) await post(payload)
              },
            }),
          // Discord has no explicit "stopped typing"; the indicator lapses once a message lands.
          typing: {
            refreshMs: 8_000,
            set: async (on) => {
              const where = thread?.moved() ?? channel
              if (on && 'sendTyping' in where) await where.sendTyping()
            },
          },
          ack,
          ...(this.config.reactOnlyReplies !== false && {
            react: async (emoji: string) => {
              await ack.react(emoji)
              hasReacted = true
            },
          }),
          ...(thread && { thread: thread.start }),
          // pin("message") in a guild channel is the owner's alone; in a DM anyone allowed may.
          ...(this.config.pins !== false && {
            pin: discordPins(
              message,
              posted,
              !message.guild || this.callerOf(message.author.id).owner,
            ),
          }),
          status: status?.sink,
        },
        pictured.text,
        this.broker,
        {
          skills: this.skills,
          caller: this.callerOf(message.author.id),
          builtinPermission: this.config.builtinPermission,
          verbosity: this.verbosityFor(sessionKey),
          configDrift: this.configDrift,
          liveTurns: this.liveTurns,
          halt: this.halt,
          images: pictured.images,
          ...(opts?.said !== undefined && { said: opts.said }),
          ...(opts?.allowQuestionReact && { allowQuestionReact: true }),
        },
      )
    } finally {
      this.stops.delete(stopId)
      const moved = thread?.moved()
      if (moved) {
        // Moved, then wrote nothing (a reaction-only answer): say so rather than leave the
        // thread empty. A stopped turn already says so on its status line.
        if (!isThreadPosted && !isStopped) {
          const note = hasReacted
            ? '-# Nothing more here: I answered with a reaction on the message.'
            : '-# Nothing more here this turn.'
          await moved
            .send(note)
            .catch((error) => log.warn('discord', 'Could not note the empty thread:', error))
        }
        if (this.threadRoutes.get(sessionKey)?.threadId === moved.id) {
          this.threadRoutes.delete(sessionKey)
        }
      }
    }
  }

  /** A button press: Allow / Deny, Stop, Show work (discord-buttons). */
  private async handlePress(interaction: ButtonInteraction): Promise<void> {
    await handleButton(
      {
        customId: interaction.customId,
        user: interaction.user,
        message: interaction.message,
        reply: (options) => interaction.reply(options),
        update: (options) => interaction.update(options),
        deferUpdate: () => interaction.deferUpdate(),
      },
      {
        canPress: (userId) =>
          this.isUserAdmitted(userId, !interaction.guildId) ||
          this.config.ownerUsers.includes(userId),
        broker: this.broker,
        stops: this.stops,
        work: this.work,
      },
    )
  }

  private callerOf(userId: string): Caller {
    return callerFor(userId, this.config)
  }

  /** The per-conversation verbosity store, created on first use and kept for the session. */
  private verbosityFor(sessionKey: string): VerbosityStore {
    let store = this.verbosity.get(sessionKey)
    if (!store) {
      store = makeVerbosityStore(DISCORD_VERBOSITY)
      this.verbosity.set(sessionKey, store)
    }
    return store
  }

  /**
   * A slash interaction is the same text a user could have typed, run through the same
   * dispatcher on the same session. Discord wants an acknowledgement within three seconds,
   * so the reply is deferred and the first chunk edits it; further chunks follow up.
   */
  private async handleSlash(interaction: ChatInputCommandInteraction): Promise<void> {
    const args = interaction.options.getString('args') ?? ''
    const text = `/${interaction.commandName}${args ? ` ${args}` : ''}`
    if (
      !this.isUserAdmitted(interaction.user.id, !interaction.inGuild()) &&
      !this.config.ownerUsers.includes(interaction.user.id)
    ) {
      await interaction.reply({ content: '🔒 not for you', ephemeral: true })
      return
    }
    const channelId = interaction.channelId
    // Same session the typed form would land in (see resolveSessionKey).
    const parentId = interaction.channel
      ? ownThreadParent(interaction.channel, this.client?.user?.id)
      : undefined
    const sessionKey = interaction.inGuild()
      ? `discord:channel:${parentId ?? channelId}`
      : `discord:dm:${interaction.user.id}`
    const agent = this.getOrCreateAgent(sessionKey, {
      isDM: !interaction.inGuild(),
      userName: interaction.user.displayName ?? interaction.user.username,
      channelName:
        interaction.channel && 'name' in interaction.channel && interaction.channel.name
          ? interaction.channel.name
          : undefined,
      ...this.attachLimit(interaction.guild?.premiumTier),
    })
    await interaction.deferReply()
    let first = true
    const tier = interaction.guild?.premiumTier
    const sendPayload = async (payload: string | ReplyPayload) => {
      if (first) {
        first = false
        await interaction.editReply(payload)
      } else await interaction.followUp(payload)
    }
    await runTurn(
      agent,
      {
        channel: 'discord',
        target: channelId,
        maxLength: DISCORD_MAX_MESSAGE_LENGTH,
        format: 'markdown',
        send: async (chunk) => sendPayload(await this.payload(chunk, tier)),
        reply: async (replyText) => {
          const payloads = await this.replyPayloads(replyText, tier)
          if (payloads.length === 0) payloads.push({ content: '(empty response)' })
          for (const payload of payloads) await sendPayload(payload)
        },
      },
      text,
      this.broker,
      {
        skills: this.skills,
        caller: this.callerOf(interaction.user.id),
        builtinPermission: this.config.builtinPermission,
        verbosity: this.verbosityFor(sessionKey),
        configDrift: this.configDrift,
        liveTurns: this.liveTurns,
        halt: this.halt,
      },
    )
  }

  private isUserAllowed(userId: string): boolean {
    return isAllowedByList(this.config.allowedUsers, (entry) => entry === userId)
  }

  /** allowed_users, and for a DM dm_users too when it is set: dm_users only narrows DMs. */
  private isUserAdmitted(userId: string, isDM: boolean): boolean {
    if (!this.isUserAllowed(userId)) return false
    if (!isDM || !this.config.dmUsers) return true
    return isAllowedByList(this.config.dmUsers, (entry) => entry === userId)
  }

  private isChannelAllowed(message: Message): boolean {
    const dmType = this.discord?.ChannelType.DM ?? 1
    return channelListed(message, this.config.allowedChannels, 'dm', dmType)
  }

  /** A team channel, or a thread under one. Never a DM. */
  private isTeamChannel(message: Message): boolean {
    const dmType = this.discord?.ChannelType.DM ?? 1
    return channelListed(message, this.config.teamChannels ?? [], undefined, dmType)
  }

  /** DMs are never passive. */
  private isPassiveChannel(message: Message): boolean {
    const dmType = this.discord?.ChannelType.DM ?? 1
    return channelListed(message, this.config.passiveChannels, undefined, dmType)
  }

  /**
   * Called when the batcher's debounce timer fires for a passive channel. Under the engagement
   * policy the decision to respond was already made deterministically when the messages were
   * buffered, so the batch just runs; the window is reopened once she replies so follow-ups
   * carry on without a fresh wake word. Without engagement, the legacy relevance model decides.
   */
  private async handleBatch(channelId: string, messages: BufferedMessage[]): Promise<void> {
    if (messages.length === 0) return
    // Halted: an overheard passive channel is not worth a notice, nor a relevance-model call.
    if (this.halt?.isHalted() || this.halt?.drain.isDraining()) return

    // The last message is the reply target; its author sees the response threaded to them.
    const lastMessage = messages[messages.length - 1]?.message
    if (!lastMessage) return

    // Every coalesced message's images go with the one turn (capped in prepareImageTurn).
    const images = messages.flatMap((m) => imageAttachments(m.message))
    if (this.engagement) {
      const entries: QueuedMessage[] = messages.map((m) => ({
        author: m.author,
        content: m.content,
      }))
      const input = formatQueuedEntries(entries)
      const requeue = (got: GatheredImages) =>
        this.enqueueTurn({
          message: lastMessage,
          entries,
          images: [],
          gathered: got,
          onDone: () => this.engagement?.noteReply(channelId),
        })
      if (this.tryInterject(lastMessage, input, images, requeue)) return
      this.enqueueTurn({
        message: lastMessage,
        entries,
        images,
        onDone: () => this.engagement?.noteReply(channelId),
      })
      return
    }

    if (!this.localProvider) return
    const botName = this.client?.user?.displayName ?? this.client?.user?.username ?? 'Kira'
    log.debug(
      'discord',
      `Evaluating batch of ${messages.length} message(s) in channel ${channelId}`,
    )

    const decision = await evaluateRelevance(this.localProvider, messages, botName)
    if (!decision.shouldRespond) {
      log.debug('discord', `Skipping batch in ${channelId}: ${decision.reason}`)
      return
    }

    log.info('discord', `Responding to batch in ${channelId}: ${decision.reason}`)
    const agentInput = formatBatchForAgent(messages)
    this.enqueueTask(() => this.processMessage(lastMessage, agentInput, images))
  }

  private isMentioned(message: Message): boolean {
    if (!this.client?.user) return false
    return message.mentions.has(this.client.user)
  }

  private extractContent(message: Message): string {
    let content = message.content

    // Remove bot mention from the beginning
    if (this.client?.user) {
      const mentionRegex = new RegExp(`^<@!?${this.client.user.id}>\\s*`, 'i')
      content = content.replace(mentionRegex, '')
    }

    return content.trim()
  }

  /**
   * The channel an outbound target names. `dm` is the allow-list keyword, not a channel id: it
   * opens a DM with the first owner, and with no owner there is nowhere to send (warned, so a
   * lost notice is not silent).
   */
  private async outboundChannel(client: Client, target: string) {
    if (target !== DM_TARGET) return client.channels.fetch(target)
    const owner = this.config.ownerUsers[0]
    if (!owner) {
      log.warn('discord', DM_TARGET_NO_OWNER)
      return undefined
    }
    const user = await client.users.fetch(owner)
    return user.createDM()
  }

  /** Outbound: send a message to a channel or user without an inbound trigger */
  async send(target: string, message: string): Promise<void> {
    if (!this.ready || !this.client) {
      log.warn('discord', `Cannot send outbound message: client not ready`)
      return
    }

    try {
      const channel = await this.outboundChannel(this.client, target)
      if (!channel) return
      if (channel.isTextBased() && 'send' in channel) {
        const tier = 'guild' in channel ? channel.guild?.premiumTier : undefined
        const body = formatDiscordMarkdown(message).trim() || '(empty response)'
        for (const chunk of splitKeepingFences(body, DISCORD_MAX_MESSAGE_LENGTH)) {
          await channel.send(await this.payload(chunk, tier))
        }
      } else {
        log.warn('discord', `Channel ${target} not found or not text-based`)
      }
    } catch (err) {
      log.error('discord', `Failed to send outbound message to ${target}: ${err}`)
    }
  }

  /**
   * Outbound: deliver a structured card (see rich.ts / sendCardOrText). A card with fields is an
   * embed, whose layout is what fields need; anything else (a task result, the heartbeat, a
   * report) reads better as a message: a bold lead and the text.
   */
  async sendCard(target: string, card: RichCard): Promise<void> {
    if (!card.fields?.length) {
      await this.send(target, plainCardText(card))
      return
    }
    if (!this.ready || !this.client || !this.discord) {
      log.warn('discord', 'Cannot send outbound card: client not ready')
      return
    }
    try {
      const channel = await this.outboundChannel(this.client, target)
      if (!channel) return
      if (channel.isTextBased() && 'send' in channel) {
        await channel.send({ embeds: [buildEmbed(card, this.discord.EmbedBuilder)] })
      } else {
        log.warn('discord', `Channel ${target} not found or not text-based`)
      }
    } catch (err) {
      log.error('discord', `Failed to send card to ${target}: ${err}`)
    }
  }

  /**
   * Outbound: a question with buttons (a gated permission request). A press answers the broker
   * ask by id (discord-buttons); settle() rewrites the messages and drops the buttons. A question
   * or settlement longer than Discord's cap is posted in pieces with buttons on the last one.
   * Throws when it cannot post, so the asker withdraws its ask instead of waiting on nothing.
   */
  async askChoice(target: string, prompt: ChoicePrompt): Promise<ChoiceMessage> {
    if (!this.ready || !this.client) throw new Error('Discord client not ready')
    // Raised by a turn of this channel's that moved to a thread: ask where the work is. Asks
    // from any other session (a task, cron, another conversation) stay on the target.
    const route = prompt.sessionId ? this.threadRoutes.get(prompt.sessionId) : undefined
    const where = route?.channelId === target ? route.threadId : target
    const channel = await this.client.channels.fetch(where)
    if (!channel?.isTextBased() || !('send' in channel)) {
      throw new Error(`Channel ${target} not found or not text-based`)
    }
    const row = buttonRow(
      prompt.choices.map((c) => ({
        id: askButtonId(prompt.askId, c.reply),
        label: c.label,
        style: c.style,
      })),
    )
    const rawChunks = splitKeepingFences(
      formatDiscordMarkdown(prompt.text),
      DISCORD_MAX_MESSAGE_LENGTH,
    )
    const chunks = rawChunks.length > 0 ? rawChunks : ['']
    const messages: Message[] = []
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks[i] ?? ''
      const isLast = i === chunks.length - 1
      messages.push(await channel.send(isLast ? { content, components: [row] } : { content }))
    }
    const buttonIndex = messages.length - 1
    return {
      settle: async (text) => {
        const rawSettled = splitKeepingFences(
          formatDiscordMarkdown(text),
          DISCORD_MAX_MESSAGE_LENGTH,
        )
        const settled = rawSettled.length > 0 ? rawSettled : ['']
        const shared = Math.min(messages.length, settled.length)
        for (let i = 0; i < shared; i++) {
          const msg = messages[i]
          if (!msg) continue
          const content = settled[i] ?? ''
          await msg.edit(i === buttonIndex ? { content, components: [] } : { content })
        }
        for (const extra of messages.slice(shared)) {
          await extra.delete()
        }
        for (const chunk of settled.slice(shared)) {
          await channel.send({ content: chunk })
        }
      },
    }
  }

  async start(): Promise<void> {
    const discord = await loadOptionalDep<DiscordJs>('discord.js', 'the Discord channel')
    this.discord = discord
    const client = new discord.Client({
      intents: [
        discord.GatewayIntentBits.Guilds,
        discord.GatewayIntentBits.GuildMessages,
        discord.GatewayIntentBits.MessageContent,
        discord.GatewayIntentBits.DirectMessages,
        discord.GatewayIntentBits.GuildMessageReactions,
      ],
      // Her replies ping the users they name (another agent in a team room), never @everyone,
      // @here or a role, whatever the model writes.
      allowedMentions: { parse: ['users'], repliedUser: true },
      partials: [
        discord.Partials.Channel, // Required for DMs
        discord.Partials.Message,
        discord.Partials.Reaction,
      ],
    })
    this.client = client
    this.presence?.stop()
    this.presence = startDiscordPresence(this.config.presence, () => client.user ?? undefined)
    this.setupEventHandlers(client, discord.Events)
    log.info('discord', 'Starting Discord bot...')
    await client.login(this.config.token)
  }

  async stop(): Promise<void> {
    log.info('discord', 'Stopping Discord bot...')
    this.batcher?.clear()
    for (const pending of this.teamBursts.values()) clearTimeout(pending.timer)
    this.teamBursts.clear()
    this.presence?.stop()
    this.presence = undefined
    this.client?.destroy()
    this.ready = false
  }
}

export function createDiscordChannel(
  agentFactory: AgentFactory,
  config: DiscordConfig,
  localProvider?: LLMProvider,
  broker?: ReplyBroker,
  skills: Skill[] = [],
): DiscordChannel {
  return new DiscordChannel(agentFactory, config, localProvider, broker, skills)
}
