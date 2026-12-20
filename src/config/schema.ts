import { type Static, type TSchema, Type } from '@sinclair/typebox'
import type { SwitchboardConfig } from '../switchboard/config'
import type { ReactionSets } from './discord-reactions'

/**
 * Turn cap for a run that sets none of its own. Measured on the working instances: given room,
 * an open-ended run ends on its own at 15-30 turns, and a cap of 10 cut most of them off
 * mid-work; chat-facing instances answer in 1-3 turns, so the cap costs them nothing.
 */
export const DEFAULT_MAX_TURNS = 40

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high'

// Single source of truth for code-agent backends. A new literal here flows
// into the config schema and the dispatch map.
export const CODE_AGENT_PROVIDERS = ['claude', 'codex', 'opencode', 'acp', 'antigravity'] as const
export type CodeAgentProvider = (typeof CODE_AGENT_PROVIDERS)[number]

const codeAgentProviderSchema = Type.Union(
  CODE_AGENT_PROVIDERS.map((value) => Type.Literal(value)),
  { default: 'claude' },
)

// Recursively makes every object field optional and forbids unknown keys, so a
// config fragment can override any subset of the real schema while typos throw.
function deepPartial(schema: TSchema): TSchema {
  if (schema.type === 'object' && 'properties' in schema && schema.properties) {
    const properties: Record<string, TSchema> = {}
    for (const [key, value] of Object.entries(schema.properties as Record<string, TSchema>)) {
      properties[key] = Type.Optional(deepPartial(value))
    }
    return Type.Object(properties, { additionalProperties: false })
  }
  return schema
}

const CodeAgentChannelSchema = Type.Object({
  provider: codeAgentProviderSchema,
  // Ordered fallback chain. When a backend cannot run the task at all — missing binary, expired
  // credentials, exhausted credits, an empty transcript — the next one is tried. An agent that
  // ran and reported failure is *not* retried; see shouldFailover.
  providers: Type.Optional(Type.Array(codeAgentProviderSchema)),
  permission_mode: Type.Union(
    [
      Type.Literal('default'),
      Type.Literal('acceptEdits'),
      Type.Literal('bypassPermissions'),
      Type.Literal('plan'),
      // Claude Code's classifier decides each call; only what it can't decide reaches canUseTool.
      Type.Literal('auto'),
    ],
    { default: 'bypassPermissions' },
  ),
  model: Type.Optional(Type.String()),
  working_dir: Type.Optional(Type.String()),
  max_turns: Type.Optional(Type.Number()),
  // Wall-clock limit for one delegated task (default 30 minutes): room for a build and two test
  // suites. A task that has stalled is stopped sooner by idle_timeout_ms.
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  // Stop a delegated task that has gone quiet: no action or message from the agent for this
  // long (default 10 minutes; 0 turns it off). A stall, unlike a long run, is not going to finish.
  idle_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // The agent the `acp` provider spawns: command and arguments, e.g.
  // ["npx", "@agentclientprotocol/claude-agent-acp"] or ["gemini", "--acp"]. See docs/acp.md.
  acp_command: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
  // The `antigravity` provider: path to Google's agy_acp_server binary, and where it keeps its
  // sign-in (default ~/.egirl/antigravity). See docs/acp.md#antigravity.
  antigravity_path: Type.Optional(Type.String()),
  antigravity_home: Type.Optional(Type.String()),
})

const baseProperties = {
  theme: Type.Optional(Type.String({ default: 'egirl' })),

  thinking: Type.Optional(
    Type.Object({
      level: Type.Union(
        [Type.Literal('off'), Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')],
        { default: 'off' },
      ),
      budget_tokens: Type.Optional(Type.Number()),
      show_thinking: Type.Boolean({ default: true }),
    }),
  ),

  // The interactive terminal. terminal_title: name the tab `egirl - <name>` while it runs, marked
  // while a turn runs or an answer is awaited (EGIRL_TERMINAL_TITLE=0 turns it off too).
  cli: Type.Optional(
    Type.Object({
      terminal_title: Type.Boolean({ default: true }),
    }),
  ),

  workspace: Type.Object({
    path: Type.String({ default: '~/.egirl/workspace' }),
  }),

  // Who the human operating this instance is. Used to attribute a message they type into a
  // session that belongs to someone else -- a peer's thread, or a task's -- so the agent knows
  // a person is speaking and not the peer whose conversation it is.
  user: Type.Optional(Type.Object({ name: Type.Optional(Type.String()) })),

  local: Type.Object({
    endpoint: Type.String({ default: 'http://localhost:8080' }),
    model: Type.String({ default: 'qwen2.5-32b-instruct' }),
    context_length: Type.Number({ default: 32768 }),
    /**
     * KV cache slots the local server exposes (llama.cpp -np, sabrewing --kv-slots). Sessions are
     * pinned to a slot so the server can reuse each conversation's already-prefilled
     * prefix. Defaults to `max_concurrent`. 1 = every session shares slot 0, which makes
     * concurrent conversations evict each other; 0 disables slot pinning entirely.
     */
    cache_slots: Type.Optional(Type.Number()),
    /**
     * Which tool-call syntaxes to recognise when the server leaves a call as text in the
     * response instead of parsing it. Tools are sent as `tools` and rendered by the model's
     * own chat template; with --jinja llama.cpp parses the calls too, and this is not
     * consulted. "auto" accepts every syntax below; "qwen3"/"qwen35"/"laguna"/"deepseek"
     * pin one model's form (DeepSeek v4 falls back to its full-width <｜DSML｜tool_call>
     * token under load, and only that dialect normalises it).
     */
    tool_format: Type.String({ default: 'auto' }),
    /**
     * No longer read. Thinking is switched through the template's own `enable_thinking`
     * variable, which every model's template either honours or ignores; the `/think` text
     * prefix this used to control was read as user input by anything but Qwen3. Still accepted
     * so an existing config keeps loading.
     */
    thinking_directive: Type.Optional(Type.Boolean()),
    max_concurrent: Type.Number({ default: 2 }),
    /**
     * Abort a stream after this long with no new token. 90s aborted legitimate work on a
     * local model: a cold 32k prefill is minutes at ~29 tok/s, and time-to-first-token is
     * all prefill. Finite so a genuinely hung stream still fails.
     */
    stale_stream_timeout_ms: Type.Optional(Type.Number({ default: 300_000 })),
    temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
    // Bearer token for a llama-server started with --api-key (a shared/keyed operator endpoint).
    // Prefer the EGIRL_LOCAL_API_KEY env var over putting the secret in the toml.
    api_key: Type.Optional(Type.String()),
    // The endpoint is a hosted OpenAI-compatible API rather than a llama-server: name the model
    // on every request (a hosted API rejects a request without it) and send only standard OpenAI
    // fields. The llama.cpp extensions (chat_template_kwargs, id_slot, return_progress) are
    // dropped, so /think cannot switch the model's thinking on such an endpoint.
    hosted: Type.Optional(Type.Boolean()),
    // "claude" / "codex" / "antigravity": subscription side work on the matching hosted operator.
    // Codex requires an explicit model ID from its model catalog.
    // "none": disable the local side-work model entirely (hosted operators only: claude, codex,
    // antigravity). Omitting `[local]` on a hosted operator defaults to "none".
    provider: Type.Optional(
      Type.Union([
        Type.Literal('llamacpp'),
        Type.Literal('claude'),
        Type.Literal('codex'),
        Type.Literal('antigravity'),
        Type.Literal('none'),
      ]),
    ),
    // Find the operator model through a Witchgrid control plane instead of a fixed endpoint:
    // GET {url}/resolve/{profile} at startup, the auto-spawning {url}/v1/llama/{profile} proxy
    // when nothing is running. `endpoint`, if set, is the fallback for an unreachable CP.
    witchgrid: Type.Optional(
      Type.Object({
        url: Type.String(),
        profile: Type.String(),
        // The CP's WITCHGRID_SHARED_SECRET, needed when it gates reads (WITCHGRID_AUTH_PROTECT_READ).
        // Prefer the WITCHGRID_SHARED_SECRET env var over putting the secret in the toml.
        token: Type.Optional(Type.String()),
      }),
    ),
    // A second, usually smaller model for side work: compaction summaries, memory extraction.
    // These run on every compaction and every few turns, and they do not need the operator
    // model's capability — but they do occupy its slot and its context while they run.
    auxiliary: Type.Optional(
      Type.Object({
        endpoint: Type.Optional(Type.String()),
        model: Type.String(),
        max_concurrent: Type.Optional(Type.Number({ minimum: 1 })),
        temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
      }),
    ),
    embeddings: Type.Optional(
      Type.Object({
        provider: Type.Optional(
          Type.Union([Type.Literal('qwen3-vl'), Type.Literal('llamacpp'), Type.Literal('openai')], {
            default: 'qwen3-vl',
          }),
        ),
        endpoint: Type.String({ default: 'http://localhost:8082' }),
        model: Type.String({ default: 'qwen3-vl-embedding-2b' }),
        dimensions: Type.Number({ default: 2048 }),
        multimodal: Type.Boolean({ default: true }),
        api_key: Type.Optional(Type.String()),
        base_url: Type.Optional(Type.String()),
      }),
    ),
  }),

  channels: Type.Optional(
    Type.Object({
      discord: Type.Optional(
        Type.Object({
          allowed_channels: Type.Array(Type.String(), { default: ['dm'] }),
          allowed_users: Type.Array(Type.String(), { default: [] }),
          // Who may DM her. Unset: allowed_users alone. Set: a DM's author must also be listed.
          dm_users: Type.Optional(Type.Array(Type.String())),
          // Who may run commands a skill marks `permission: owner`. Not implied by allowed_users.
          owner_users: Type.Array(Type.String(), { default: [] }),
          passive_channels: Type.Array(Type.String(), { default: [] }),
          batch_window_ms: Type.Number({ default: 3000 }),
          // Engagement policy for passive channels (src/session/engagement.ts). With wake_words
          // set (or require_wake = false), deterministic wake-word + conversation-window rules
          // replace the relevance-model gate. Empty wake_words keeps the legacy local-model gate.
          wake_words: Type.Array(Type.String(), { default: [] }),
          conversation_window_ms: Type.Number({ default: 120000 }),
          require_wake: Type.Boolean({ default: true }),
          // URL prefixes whose markdown images are uploaded as attachments (e.g. a loopback image
          // server Discord cannot reach). Empty: images stay as links.
          attach_images_from: Type.Array(Type.String(), { default: [] }),
          // Who may run /think, /status, /context and /settings (not /help). Set "owner" on a
          // public server so strangers cannot change or read the session.
          builtin_permission: Type.Union(
            [Type.Literal('everyone'), Type.Literal('allowed'), Type.Literal('owner')],
            { default: 'everyone' },
          ),
          // Send the reply a paragraph at a time as it is written (src/channels/reply-stream.ts).
          // false: the whole reply in one go once the run ends.
          stream_replies: Type.Boolean({ default: true }),
          // Let her answer a message with only a reaction (a `react` tool; see
          // src/channels/react-reply.ts). false: every turn ends in a text reply.
          react_only_replies: Type.Boolean({ default: true }),
          // Let her move a turn's work into a thread off the message (a `thread` tool; see
          // src/channels/discord-threads.ts). false: replies always stay where they were asked.
          threads: Type.Boolean({ default: true }),
          // Let her pin a decision, a link or a config change in the channel (a `pin` tool; see
          // src/channels/pin-reply.ts). false: no pin tool.
          pins: Type.Boolean({ default: true }),
          // Acknowledgement reactions: one emoji picked at random per message from each state's
          // list. Validated (with fallback to defaults) in src/config/discord-reactions.ts.
          reactions: Type.Optional(
            Type.Object({
              working: Type.Optional(Type.Array(Type.String())),
              done: Type.Optional(Type.Array(Type.String())),
              failed: Type.Optional(Type.Array(Type.String())),
            }),
          ),
          // The bot's status shows what she is doing ("Thinking", "Checking GitHub") while any
          // run is live (src/channels/discord-presence.ts). Public to every guild the bot is in,
          // so only coarse phrases from tool names, never arguments. idle_text: the status
          // between runs; absent, plain online. Off unless enabled = true.
          presence: Type.Optional(
            Type.Object({
              enabled: Type.Boolean({ default: false }),
              idle_text: Type.Optional(Type.String({ maxLength: 128 })),
            }),
          ),
          // Team rooms (src/channels/discord-team.ts): channels, and threads under them, shared
          // with other agents' bots. Other bots' messages are read there; she answers only an
          // explicit @mention. Implicitly allowed, like passive_channels.
          team_channels: Type.Array(Type.String(), { default: [] }),
          // In a team room, bot turns in a row since an allowed human spoke after which she
          // stops answering other bots' mentions until a human speaks again.
          max_bot_hops: Type.Integer({ default: 6, minimum: 1 }),
        }),
      ),
      claude_code: Type.Optional(
        Type.Object({
          provider: Type.Optional(codeAgentProviderSchema),
          permission_mode: Type.Union(
            [
              Type.Literal('default'),
              Type.Literal('acceptEdits'),
              Type.Literal('bypassPermissions'),
              Type.Literal('plan'),
            ],
            { default: 'bypassPermissions' },
          ),
          model: Type.Optional(Type.String()),
          working_dir: Type.Optional(Type.String()),
          max_turns: Type.Optional(Type.Number()),
        }),
      ),
      code_agent: Type.Optional(CodeAgentChannelSchema),
      xmpp: Type.Optional(
        Type.Object({
          service: Type.String({ default: 'xmpp://localhost:5222' }),
          domain: Type.Optional(Type.String()),
          resource: Type.Optional(Type.String()),
          allowed_jids: Type.Array(Type.String(), { default: [] }),
        }),
      ),
      telegram: Type.Optional(
        Type.Object({
          allowed_users: Type.Array(Type.String(), { default: [] }),
        }),
      ),
      matrix: Type.Optional(
        Type.Object({
          homeserver: Type.String({ default: 'https://matrix.org' }),
          allowed_users: Type.Array(Type.String(), { default: [] }),
          allowed_rooms: Type.Array(Type.String(), { default: [] }),
          auto_join: Type.Boolean({ default: true }),
        }),
      ),
      api: Type.Optional(
        Type.Object({
          host: Type.String({ default: '127.0.0.1' }),
          port: Type.Number({ default: 3000 }),
          // Cap on sessions held in memory. Unset keeps every session; set it on an
          // instance serving many visitors (see docs/public-instance.md).
          max_sessions: Type.Optional(Type.Number({ minimum: 1 })),
          openai_extract: Type.Boolean({ default: false }),
          // Stream the run's reasoning, tool activity and pre-tool text on /v1/chat/completions
          // as reasoning_content. Off: a client sees only the answer, like any other model.
          expose_progress: Type.Boolean({ default: false }),
          // Browser origins (scheme://host[:port]) allowed to call the API cross-origin, such
          // as a PWA on its own host. Empty sends no CORS headers. See docs/api.md#cors.
          cors_origins: Type.Array(Type.String(), { default: [] }),
        }),
      ),
    }),
  ),

  conversation: Type.Optional(
    Type.Object({
      enabled: Type.Boolean({ default: true }),
      max_age_days: Type.Number({ default: 30 }),
      max_messages: Type.Number({ default: 1000 }),
      compact_on_startup: Type.Boolean({ default: true }),
      context_compaction: Type.Boolean({ default: true }),
      context_rollover: Type.Boolean({ default: false }),
      consolidation_interval: Type.Number({ default: 0 }),
      max_turns: Type.Number({ minimum: 1, default: DEFAULT_MAX_TURNS }),
      turn_timestamps: Type.Optional(Type.Boolean({ default: true })),
    }),
  ),

  recovery: Type.Optional(
    Type.Object({
      continuation_retries: Type.Number({ default: 3 }),
      nudge_retries: Type.Number({ default: 3 }),
      empty_retries: Type.Number({ default: 2 }),
    }),
  ),

  memory: Type.Optional(
    Type.Object({
      // Off: no memory store (memory.db), no embeddings client, no recall, no extraction and
      // no memory tools (memory_* and working_memory), whatever [tools] memory says.
      enabled: Type.Boolean({ default: true }),
      proactive_retrieval: Type.Boolean({ default: true }),
      score_threshold: Type.Number({ minimum: 0, maximum: 1, default: 0.35 }),
      min_match_quality: Type.Number({ minimum: 0, maximum: 1, default: 0.25 }),
      max_results: Type.Number({ default: 5 }),
      max_tokens_budget: Type.Number({ default: 2000 }),
      auto_extract: Type.Boolean({ default: true }),
      extraction_min_messages: Type.Number({ default: 2 }),
      extraction_max_per_turn: Type.Number({ default: 5 }),
    }),
  ),

  safety: Type.Optional(
    Type.Object({
      enabled: Type.Boolean({ default: true }),
      command_filter: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          mode: Type.Optional(
            Type.Union([Type.Literal('block'), Type.Literal('allow')], { default: 'block' }),
          ),
          blocked_patterns: Type.Optional(Type.Array(Type.String())),
          extra_allowed: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      path_sandbox: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          allowed_paths: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      sensitive_files: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          patterns: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      audit_log: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          path: Type.Optional(Type.String()),
        }),
      ),
      permission_rules: Type.Optional(
        Type.Object({
          allow: Type.Array(Type.String(), { default: [] }),
          deny: Type.Array(Type.String(), { default: [] }),
        }),
      ),
      // Egress guard (src/safety/egress-guard.ts): blocks tool calls that would carry these
      // values, or secrets from the environment, off the machine (URLs, search queries,
      // request headers and bodies, form fields, published issue/PR text).
      egress: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          // The operator's identifiers: email addresses, full names, handles.
          protect: Type.Optional(Type.Array(Type.String())),
          // Also protect values of env vars named like *_API_KEY, *_TOKEN, *SECRET*, *PASSWORD*.
          secrets_from_env: Type.Optional(Type.Boolean({ default: true })),
          // Block a model-written From header naming an email (RFC 9110 says only the user configures it).
          block_from_header: Type.Optional(Type.Boolean({ default: true })),
        }),
      ),
      // Append security events (egress blocks, injected instructions found in tool output) to the reply.
      notify_user: Type.Optional(Type.Boolean({ default: true })),
    }),
  ),

  github: Type.Optional(
    Type.Object({
      default_owner: Type.Optional(Type.String()),
      default_repo: Type.Optional(Type.String()),
    }),
  ),

  searxng: Type.Optional(
    Type.Object({
      url: Type.String(),
    }),
  ),

  // Web Push signing keys. Unset, `egirl api` generates a pair and keeps it in push.db; set, every
  // instance with the same pair can reach the same browser subscription. The private key belongs
  // in .env (EGIRL_VAPID_PRIVATE_KEY) or a file, not here. See src/config/push.ts.
  push: Type.Optional(
    Type.Object({
      vapid_public_key: Type.Optional(Type.String()),
      vapid_private_key: Type.Optional(Type.String()),
      vapid_private_key_file: Type.Optional(Type.String()),
      // `mailto:` or `https:` contact the Web Push spec requires; push services use it to reach
      // whoever runs the sender.
      subject: Type.Optional(Type.String()),
      // Whether a notification carries the text of what is asked (off: a generic line).
      include_text: Type.Optional(Type.Boolean({ default: false })),
    }),
  ),

  // The sandboxed interpreter behind [tools] run_code. Languages come from the built-in table
  // in src/tools/builtin/run-code/languages.ts; the first is the default.
  run_code: Type.Optional(
    Type.Object({
      languages: Type.Optional(Type.Array(Type.String())),
      timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
      memory_mb: Type.Optional(Type.Number({ minimum: 64 })),
      // Interpreter path per language, overriding the PATH lookup.
      binaries: Type.Optional(Type.Record(Type.String(), Type.String())),
    }),
  ),

  // Other egirl instances this one can message over the egirl-peer HTTP
  // protocol (see docs/peers.md). Bearer tokens come from .env, not here:
  // EGIRL_PEER_<NAME>_TOKEN must hold the peer's EGIRL_API_TOKEN.
  peers: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        url: Type.String(),
        timeout_ms: Type.Optional(Type.Number({ default: 120_000 })),
      }),
    ),
  ),

  // Consultant models for the consult tool: bigger-context OpenAI-compatible endpoints the
  // operator can ask for a read-only second opinion (no tool calling involved, which is
  // exactly why a model that is bad at our tool dialects can still be a great consultant).
  // API keys come from .env: EGIRL_CONSULTANT_<NAME>_KEY.
  consultants: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        endpoint: Type.String(),
        model: Type.String(),
        context_length: Type.Optional(Type.Number({ default: 131072 })),
        max_tokens: Type.Optional(Type.Number({ default: 8192 })),
        timeout_ms: Type.Optional(Type.Number({ default: 600_000 })),
        temperature: Type.Optional(Type.Number()),
        // The endpoint accepts image_url content parts; consult then sends attached images.
        vision: Type.Optional(Type.Boolean({ default: false })),
      }),
    ),
  ),

  // Images a person attaches in chat, written into the workspace so a tool can take one by path
  // (src/channels/inbound-image-save.ts). Unset save_dir: nothing is saved.
  inbound_images: Type.Optional(
    Type.Object({
      // Workspace-relative directory, e.g. "uploads"; one that leaves the workspace is refused.
      save_dir: Type.Optional(Type.String()),
      // Most saved images kept; the oldest beyond it are deleted after each save.
      keep: Type.Optional(Type.Integer({ default: 50, minimum: 1 })),
    }),
  ),

  // Image servers that speak the OpenAI Images API (POST /v1/images/generations and /edits), or
  // Google's Gemini generateContent API (Nano Banana) with provider = "gemini".
  // Configuring one gives the agent generate_image, and edit_image when a backend takes edits.
  // Separate from [operator] image_generation, which is Codex's own built-in tool.
  image_gen: Type.Optional(
    Type.Object({
      // Backend used when a call names none; the first backend when unset.
      default: Type.Optional(Type.String()),
      backends: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String(),
            // "openai" (default) or "gemini" (Nano Banana over generateContent).
            provider: Type.Optional(Type.String()),
            // Base URL; egirl appends /v1/images/generations and /v1/images/edits. Required for
            // openai; gemini defaults to https://generativelanguage.googleapis.com.
            endpoint: Type.Optional(Type.String()),
            model: Type.Optional(Type.String()),
            // Shown to the agent in the tool description: what the model is and how to prompt it.
            description: Type.Optional(Type.String()),
            // Name of the environment variable holding a Bearer token, when the server wants one.
            api_key_env: Type.Optional(Type.String()),
            timeout_ms: Type.Optional(Type.Number({ default: 300_000 })),
            edits: Type.Optional(Type.Boolean({ default: true })),
            // How seed / steps / negative_prompt / guidance are sent: "fields" (top-level JSON or
            // form fields) or "sd_cpp" (an <sd_cpp_extra_args> block in the prompt, for sd-server).
            extras: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
  ),

  // Which model drives this instance's sessions. `local` is the llama.cpp loop; `claude` runs
  // each session as a Claude Code session on the user's subscription, `codex` as a Codex
  // app-server thread on the user's ChatGPT login, `antigravity` as Google's Antigravity ACP
  // server on the user's Google sign-in — all with egirl's tools (src/operator).
  // One per instance: this is identity, not routing.
  operator: Type.Optional(
    Type.Object({
      provider: Type.Union(
        [
          Type.Literal('local'),
          Type.Literal('claude'),
          Type.Literal('codex'),
          Type.Literal('antigravity'),
        ],
        {
          default: 'local',
        },
      ),
      // Model override, e.g. "opus" for Claude, a Codex model name, or an Antigravity model id;
      // the harness default when unset.
      model: Type.Optional(Type.String()),
      // Codex or Antigravity: keep the harness's built-in image generation tool on (Codex's
      // image_gen, or Antigravity's Gemini generate_image). Generated images are saved to
      // <workspace>/images/ and attached to the reply.
      image_generation: Type.Optional(Type.Boolean({ default: false })),
      // Antigravity only: path to Google's agy_acp_server binary, and its GEMINI_HOME (default
      // ~/.egirl/antigravity). Falls back to [channels.code_agent] if omitted here.
      antigravity_path: Type.Optional(Type.String()),
      antigravity_home: Type.Optional(Type.String()),
    }),
  ),

  // Shadow tutor (docs/shadow-tutor.md): a stronger OpenAI-compatible model shown every operator
  // turn of a transcribed one-shot run, whose answer is recorded next to the operator's for
  // training data. It never drives. API key from .env: EGIRL_TUTOR_API_KEY.
  tutor: Type.Optional(
    Type.Object({
      endpoint: Type.String(),
      model: Type.String(),
      max_concurrent: Type.Optional(Type.Number({ default: 4 })),
      temperature: Type.Optional(Type.Number()),
      timeout_ms: Type.Optional(Type.Number({ default: 600_000 })),
    }),
  ),

  // `egirl pair` (docs/api.md#pairing-a-device). `link` is a template for the link a device
  // opens, with {url} and {code} filled in; `url` is the API address a device should use, when
  // it isn't http://<channels.api host>:<port> (a reverse proxy, a 0.0.0.0 bind).
  pairing: Type.Optional(
    Type.Object({
      link: Type.Optional(Type.String()),
      url: Type.Optional(Type.String()),
    }),
  ),

  // Who this agent reports to (docs/autonomy-loop.md, Phase 2): "peer:<name>" for an agent
  // supervisor, or "<channel>:<target>" — e.g. "xmpp:you@example.com", "discord:<channelId>",
  // "telegram:<chatId>", "matrix:!room:example.com"
  // — for a human. The report tool is only registered when this is set.
  report: Type.Optional(
    Type.Object({
      to: Type.String(),
      // Default wait on a blocking ask before the agent is told to park and move on.
      ask_timeout_ms: Type.Number({ default: 1_800_000 }),
    }),
  ),

  // The human this instance works for, on a fixed chat address: the message_principal tool
  // (docs/configuration.md#principal). "<channel>:<target>" only, never "peer:"; "discord:dm:<userId>"
  // DMs a user. `fallback` is tried when sending to `to` fails.
  principal: Type.Optional(
    Type.Object({
      to: Type.String(),
      fallback: Type.Optional(Type.String()),
      max_per_hour: Type.Optional(Type.Number({ default: 6, minimum: 1 })),
      // A Discord user id pinged when the message goes to a Discord channel (not a DM).
      mention: Type.Optional(Type.String()),
    }),
  ),

  // Shared Discord rooms the post_to_room tool can start a conversation in
  // (docs/configuration.md#rooms). `to` is "discord:<channel id>"; bad entries are warned about
  // and dropped at load (src/config/rooms.ts), so the fields are loose here.
  rooms: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.Optional(Type.String()),
        to: Type.Optional(Type.String()),
        max_per_hour: Type.Optional(Type.Number({ default: 6 })),
      }),
    ),
  ),

  // The agents and people post_to_room may @mention: name -> Discord user id.
  team: Type.Optional(
    Type.Object({
      members: Type.Optional(Type.Record(Type.String(), Type.String())),
    }),
  ),

  // Web Push (`egirl api`). A notification travels through the browser vendor's push service,
  // so the text of what is asked stays out of it unless this says otherwise.
  // Resolve peers from a Wald agent registry rather than listing them here. Discovery
  // supplies addresses only -- tokens still come from EGIRL_PEER_<NAME>_TOKEN, because the
  // registry stores a reference to where a secret lives, never the secret.
  peer_discovery: Type.Optional(
    Type.Object({
      enabled: Type.Boolean({ default: false }),
      // MCP server name the registry is configured under, in [[mcp.servers]].
      registry: Type.Optional(Type.String({ default: 'wald' })),
      // How this instance announces itself; defaults to the selected instance name.
      self_name: Type.Optional(Type.String()),
      // This instance's own peer endpoint, so others can reach it. Without it the instance
      // discovers peers but does not publish itself.
      self_url: Type.Optional(Type.String()),
      // The registry card. Set, these win over the registry's row; unset, a curated row keeps
      // its own, and a new row takes IDENTITY.md's name and role.
      description: Type.Optional(Type.String()),
      capabilities: Type.Optional(Type.Array(Type.String())),
    }),
  ),

  // The Wald A2A mailbox: hand work to agents that are not up (delegate), and take work
  // handed here. Inbound is polled by a seeded task on this cron schedule -- never pushed.
  mailbox: Type.Optional(
    Type.Object({
      enabled: Type.Boolean({ default: false }),
      // MCP server name Wald is configured under, in [[mcp.servers]].
      registry: Type.Optional(Type.String({ default: 'wald' })),
      schedule: Type.Optional(Type.String({ default: '*/5 * * * *' })),
      // Wald agent slugs whose inbound mailbox requests are acted on, without needing static
      // [[peers]] URLs. Still gated on verified Wald bearer authentication.
      trusted_senders: Type.Optional(Type.Array(Type.String())),
    }),
  ),

  // MCP servers whose tools are exposed to the agent. Either `command` (stdio, spawned) or
  // `url` (streamable HTTP). Tools are namespaced <server>_<tool> so two servers offering the
  // same tool name cannot shadow each other.
  mcp: Type.Optional(
    Type.Object({
      servers: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String(),
            command: Type.Optional(Type.String()),
            args: Type.Optional(Type.Array(Type.String())),
            env: Type.Optional(Type.Record(Type.String(), Type.String())),
            url: Type.Optional(Type.String()),
            headers: Type.Optional(Type.Record(Type.String(), Type.String())),
            timeout_ms: Type.Optional(Type.Number({ default: 30_000 })),
          }),
        ),
      ),
    }),
  ),

  tasks: Type.Optional(
    Type.Object({
      enabled: Type.Boolean({ default: true }),
      tick_interval_ms: Type.Number({ default: 30000 }),
      max_active_tasks: Type.Number({ default: 20 }),
      // Most one-shot `at` tasks (wake-ups and reminders) pending at once.
      max_pending_at: Type.Number({ default: 50 }),
      max_concurrent_tasks: Type.Number({ default: 1 }),
      task_timeout_ms: Type.Number({ default: 1_800_000 }),
      // Post-run self-review for unbounded tasks: a restricted fork (skill/memory tools only)
      // reviews the run digest and patches skills / stores lessons autonomously.
      self_review: Type.Boolean({ default: true }),
      // Skip memory + lesson extraction after a run that succeeded, called only read-only tools
      // and hit no tool errors: a no-op heartbeat has nothing to learn from.
      skip_noop_extraction: Type.Boolean({ default: true }),
      // Deadline extensions for bounded task runs: request_extension, granted by the runner
      // only on evidence of progress. Total extension ≤ task_timeout_ms × max_extension_ratio.
      extensions: Type.Boolean({ default: true }),
      max_extensions: Type.Number({ default: 2 }),
      max_extension_ratio: Type.Number({ default: 1.0 }),
      discovery_enabled: Type.Boolean({ default: true }),
      discovery_interval_ms: Type.Number({ default: 7_200_000 }),
      idle_threshold_ms: Type.Number({ default: 600000 }),
      heartbeat: Type.Optional(
        Type.Object({
          enabled: Type.Boolean({ default: true }),
          schedule: Type.String({ default: '*/30 * * * *' }),
          business_hours: Type.Optional(Type.String()),
        }),
      ),
    }),
  ),

  // Deprecated: the JSONL transcript writer was replaced by the trace store. Still parsed so an
  // existing config keeps loading; the loader warns and ignores it.
  transcript: Type.Optional(
    Type.Object({
      enabled: Type.Optional(Type.Boolean()),
      path: Type.Optional(Type.String()),
    }),
  ),

  // Unified trace store: every turn (including thinking), full tool payloads, aux-model
  // work — SQLite in the workspace, FTS-searchable. Verbose by default: single-user disk
  // is cheap and post-mortems are not.
  tracing: Type.Optional(
    Type.Object({
      verbosity: Type.Union(
        [Type.Literal('off'), Type.Literal('metadata'), Type.Literal('verbose')],
        { default: 'verbose' },
      ),
      retention_days: Type.Number({ default: 14 }),
    }),
  ),

  permission_supervisor: Type.Optional(
    Type.Object({
      mode: Type.Optional(
        Type.Union(
          [
            Type.Literal('bypass'),
            Type.Literal('supervised'),
            Type.Literal('rules_only'),
            Type.Literal('ask_user'),
          ],
          { default: 'supervised' },
        ),
      ),
      default_action: Type.Optional(
        Type.Union([Type.Literal('allow'), Type.Literal('deny'), Type.Literal('ask_user')], {
          default: 'allow',
        }),
      ),
      think_before_deciding: Type.Optional(Type.Boolean({ default: true })),
      min_confidence: Type.Optional(Type.Number({ default: 0.65 })),
      ask_user_below_confidence: Type.Optional(Type.Boolean({ default: false })),
      // Allow read-only tools and commands (Read, Grep, `git diff`, `ls`, ...) without the judge.
      read_only_tier: Type.Optional(Type.Boolean({ default: true })),
      // Off by default: recalled project memories made the judge enforce procedure (a plain
      // `git diff` escalated because a memory about a workflow made it look off-task).
      memory_recall: Type.Optional(Type.Boolean({ default: false })),
      memory_write: Type.Optional(Type.Boolean({ default: false })),
      // Gated requests (policy.ask_user, mode ask_user) wait this long for a human; then
      // on_unanswered: "continue" denies it and the agent carries on, "halt" stops the run
      // (resumable). The judge's own ask_user goes to the operator, not here. `to` is the
      // human who answers on chat ("<channel>:<target>", never "peer:"); defaults to report.to
      // when that is a chat channel.
      escalation: Type.Optional(
        Type.Object({
          to: Type.Optional(Type.String()),
          timeout_ms: Type.Optional(Type.Number({ default: 600000, minimum: 0 })),
          on_unanswered: Type.Optional(
            Type.Union([Type.Literal('continue'), Type.Literal('halt')], { default: 'continue' }),
          ),
        }),
      ),
      policy: Type.Optional(
        Type.Object({
          allow: Type.Optional(Type.Array(Type.String())),
          deny: Type.Optional(Type.Array(Type.String())),
          ask_user: Type.Optional(Type.Array(Type.String())),
        }),
      ),
    }),
  ),

  browser: Type.Optional(
    Type.Object({
      // Consent toggle: browse as the user, with their real logins, by driving
      // a managed snapshot of their default Chromium browser's active profile.
      use_real_profile: Type.Boolean({ default: false }),
      // Override for the real browser binary (default: detected install).
      executable_path: Type.Optional(Type.String()),
    }),
  ),

  tools: Type.Optional(
    Type.Object({
      files: Type.Boolean({ default: true }),
      exec: Type.Boolean({ default: true }),
      // calculate: exact arithmetic, no I/O. Safe on a public instance.
      calculate: Type.Boolean({ default: true }),
      // run_code: a short program in a sandbox (no network, no host files). Needs bwrap (Linux).
      run_code: Type.Boolean({ default: false }),
      process: Type.Boolean({ default: false }),
      git: Type.Boolean({ default: true }),
      memory: Type.Boolean({ default: true }),
      browser: Type.Boolean({ default: false }),
      github: Type.Boolean({ default: false }),
      tasks: Type.Boolean({ default: false }),
      code_agent: Type.Boolean({ default: false }),
      peers: Type.Boolean({ default: true }),
      consult: Type.Boolean({ default: true }),
      // Let consult attach files. Off for an instance serving strangers: the workspace holds
      // every session's conversations.db, and the consultant's answer comes back to the asker.
      consult_files: Type.Boolean({ default: true }),
      web_research: Type.Boolean({ default: true }),
      // Let web_research fetch loopback, private, and link-local addresses. Off for an instance
      // serving strangers, or a visitor can make it read the internal network for them.
      web_research_private: Type.Boolean({ default: true }),
      web_search: Type.Boolean({ default: true }),
      screenshot: Type.Boolean({ default: true }),
      // Search over past conversations — every session's, not just the current one.
      session_search: Type.Boolean({ default: true }),
      // skill_manage and /learn: the agent rewriting its own skills.
      skill_manage: Type.Boolean({ default: true }),
    }),
  ),

  // `egirl switchboard` (docs/switchboard.md): one Discord bot speaking for many agents through
  // webhooks. Tokens are named by env var, never written here.
  switchboard: Type.Optional(
    Type.Object({
      token_env: Type.Optional(Type.String()),
      guild_id: Type.String(),
      new_category_id: Type.String(),
      allowed_users: Type.Optional(Type.Array(Type.String())),
      owner_users: Type.Optional(Type.Array(Type.String())),
      agents: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String({ minLength: 1 }),
            api_url: Type.String({ minLength: 1 }),
            api_token_env: Type.String({ minLength: 1 }),
            display_name: Type.Optional(Type.String()),
            avatar_url: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
  ),

  skills: Type.Object({
    dirs: Type.Array(Type.String(), { default: ['~/.egirl/skills', '{workspace}/skills'] }),
    // The operator skills that ship with egirl (code review, CI triage, landing PRs ...) and
    // their slash commands. Off for an instance strangers talk to, which should offer only
    // its own skills.
    bundled: Type.Boolean({ default: true }),
  }),
}

const BaseConfigSchema = Type.Object(baseProperties)

// Profiles, personas, and instances reuse the top-level config shape — every
// field optional, unknown keys rejected. There is no separate flat syntax.
export const ConfigFragmentSchema = deepPartial(BaseConfigSchema)
export const InstanceFragmentSchema = deepPartial(
  Type.Object({
    ...baseProperties,
    profile: Type.Optional(Type.String()),
    persona: Type.Optional(Type.String()),
  }),
)

export const EgirlConfigSchema = Type.Object({
  ...baseProperties,

  defaults: Type.Optional(
    Type.Object({
      workspace_root: Type.Optional(Type.String()),
      profile: Type.Optional(Type.String()),
      persona: Type.Optional(Type.String()),
      instance: Type.Optional(Type.String()),
    }),
  ),

  profiles: Type.Optional(Type.Record(Type.String(), ConfigFragmentSchema)),
  personas: Type.Optional(Type.Record(Type.String(), ConfigFragmentSchema)),
  instances: Type.Optional(Type.Record(Type.String(), InstanceFragmentSchema)),
})

export type EgirlConfig = Static<typeof EgirlConfigSchema>

/** One image server (OpenAI Images API or Gemini), as generate_image / edit_image use it. */
export interface ImageBackendConfig {
  name: string
  provider: ImageProvider
  /** Base URL with no trailing slash, /v1 or /v1beta; the client appends the API path. */
  endpoint: string
  model?: string
  description?: string
  /** Bearer token (openai) or x-goog-api-key (gemini), read from the env var `api_key_env` names. */
  apiKey?: string
  timeoutMs: number
  /** The backend takes POST /v1/images/edits. */
  edits: boolean
  /**
   * How the extensions (seed, steps, negative_prompt, guidance) travel: `fields` as top-level
   * request fields (the lab spec), `sd_cpp` as an `<sd_cpp_extra_args>` JSON block appended to
   * the prompt (stable-diffusion.cpp's sd-server ignores the top-level ones).
   */
  extras: ImageExtrasMode
}

export const IMAGE_PROVIDERS = ['openai', 'gemini'] as const
export type ImageProvider = (typeof IMAGE_PROVIDERS)[number]

export const IMAGE_EXTRAS_MODES = ['fields', 'sd_cpp'] as const
export type ImageExtrasMode = (typeof IMAGE_EXTRAS_MODES)[number]

// Runtime config with resolved paths and secrets from .env
/** A shared Discord room post_to_room can post in, as validated at load. */
export interface Room {
  /** A slug the agent names it by. */
  name: string
  /** The Discord channel id (a snowflake). */
  channelId: string
  maxPerHour: number
}

export interface RuntimeConfig {
  source: {
    path?: string
    /** egirl.d/*.toml merged over the main config, in load order. */
    fragments?: string[]
    instance?: string
    profile?: string
    persona?: string
    codeAgentUsesClaudeCodeFallback: boolean
    /** the user wrote a [tasks] section but [tools] tasks is false, so all of it is inert */
    tasksConfiguredButGated: boolean
  }
  theme: string
  thinking: {
    level: ThinkingLevel
    budgetTokens?: number
    showThinking: boolean
  }
  cli: {
    /** `[cli] terminal_title`: set the tab title in the interactive terminal. */
    isTerminalTitle: boolean
  }
  workspace: {
    path: string
  }
  local: {
    endpoint: string
    model: string
    /** The window every budget reads: context_length, or what /context set (agent/context-setting). */
    contextLength: number
    /** context_length as configured, kept here while /context overrides contextLength. */
    configuredContextLength?: number
    /** The per-slot n_ctx the server reported at startup (llama.cpp /props); unset when unknown. */
    serverContextLength?: number
    maxConcurrent: number
    cacheSlots: number
    toolFormat: string
    /** Whether to prepend Qwen3's /think soft-switch. Off for non-Qwen models. */
    staleStreamTimeoutMs: number
    /** Sampling temperature. Undefined lets llama.cpp use its own default (0.8). */
    temperature?: number
    /** Bearer token for a keyed llama-server (--api-key). Undefined for the usual open server. */
    apiKey?: string
    /** A hosted OpenAI-compatible API, not a llama-server: name the model, skip llama.cpp fields. */
    isHosted?: boolean
    /** The side work runs on Claude through the Agent SDK, not a llama-server (`providers/claude`). */
    isClaude?: boolean
    /** Subscription side work through an isolated, ephemeral Codex app-server thread. */
    isCodex?: boolean
    /** Subscription side work through an isolated Antigravity ACP session (`providers/antigravity`). */
    isAntigravity?: boolean
    /** No local side-work model (hosted operators with `[local] provider = "none"` or omitted). */
    isNone?: boolean
    /** Resolve `endpoint` through a Witchgrid control plane at startup (see providers/witchgrid). */
    witchgrid?: {
      url: string
      profile: string
      /** The explicitly configured endpoint, used only when the control plane is unreachable. */
      fallbackEndpoint?: string
      /** Bearer for a CP that gates its read surface (WITCHGRID_AUTH_PROTECT_READ). */
      token?: string
    }
    /** Optional smaller model for summarisation and memory extraction. */
    auxiliary?: {
      endpoint: string
      model: string
      maxConcurrent?: number
      temperature?: number
    }
    embeddings?: {
      provider: 'qwen3-vl' | 'llamacpp' | 'openai'
      endpoint: string
      model: string
      dimensions: number
      multimodal: boolean
      apiKey?: string
      baseUrl?: string
    }
  }
  channels: {
    discord?: {
      token: string
      allowedChannels: string[]
      allowedUsers: string[]
      dmUsers?: string[]
      ownerUsers: string[]
      passiveChannels: string[]
      batchWindowMs: number
      wakeWords: string[]
      conversationWindowMs: number
      requireWake: boolean
      attachImagesFrom: string[]
      workspacePath?: string
      builtinPermission: 'everyone' | 'allowed' | 'owner'
      streamReplies: boolean
      reactOnlyReplies: boolean
      threads: boolean
      pins: boolean
      reactions: ReactionSets
      presence?: { enabled: boolean; idleText?: string }
      teamChannels: string[]
      maxBotHops: number
    }
    claudeCode?: {
      permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
      model?: string
      workingDir: string
      maxTurns?: number
    }
    codeAgent?: {
      provider?: CodeAgentProvider
      providers?: CodeAgentProvider[]
      permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto'
      model?: string
      workingDir: string
      maxTurns?: number
      timeoutMs?: number
      idleTimeoutMs?: number
      acpCommand?: string[]
      antigravityPath?: string
      antigravityHome?: string
    }
    xmpp?: {
      service: string
      domain: string
      username: string
      password: string
      resource?: string
      allowedJids: string[]
    }
    telegram?: {
      token: string
      /** Numeric user IDs or @usernames allowed to message (empty = allow all). */
      allowedUsers: string[]
    }
    matrix?: {
      homeserver: string
      accessToken?: string
      username?: string
      password?: string
      allowedUsers: string[]
      allowedRooms: string[]
      autoJoin: boolean
    }
    api?: {
      host: string
      port: number
      bearerToken?: string
      /** EGIRL_RELAY_TOKEN: the token a relay (the switchboard) asserts its callers with. */
      relayToken?: string
      maxSessions?: number
      /** Whether /v1/chat/completions turns may write memories. Recall works either way. */
      openaiExtract: boolean
      /** Whether /v1/chat/completions streams progress as reasoning_content. */
      exposeProgress: boolean
      /** Exact origins allowed cross-origin; empty means no CORS headers at all. */
      corsOrigins: string[]
    }
  }
  conversation: {
    enabled: boolean
    maxAgeDays: number
    maxMessages: number
    compactOnStartup: boolean
    contextCompaction: boolean
    /**
     * Roll over to a fresh window (mechanical handoff record, no summary) when the context
     * fills, instead of summarizing. Unbounded task runs use it regardless. See src/agent/handoff.ts.
     */
    contextRollover: boolean
    /** Turns between consolidation-break nudges (0 = off). See docs/autonomy-loop.md. */
    consolidationInterval: number
    /**
     * Turn cap for a run that sets none of its own: POST /chat (unless the request names one),
     * the chat channels, /v1/chat/completions. Tasks and the CLI session carry their own.
     */
    maxTurns: number
    /**
     * Prefix each message the principal sends with when it arrived (src/agent/turn-stamp.ts).
     * The loader defaults it to true; a config built without it (tests) leaves turns unstamped.
     */
    turnTimestamps?: boolean
  }
  /** Retry budgets for the agent loop's recovery rules. See src/agent/recovery.ts. */
  recovery?: {
    /** Continuations for a truncated (finish_reason: length) response. */
    continuationRetries: number
    /** Cap on each recovery nudge (stranded tool call, empty-after-tools). */
    nudgeRetries: number
    /** Silent retries for a with-no-tools empty response. */
    emptyRetries: number
  }
  memory: {
    /** False turns the whole memory system off; overrides the keys below and tools.memory. */
    enabled: boolean
    proactiveRetrieval: boolean
    scoreThreshold: number
    minMatchQuality: number
    maxResults: number
    maxTokensBudget: number
    autoExtract: boolean
    extractionMinMessages: number
    extractionMaxPerTurn: number
  }
  safety: {
    enabled: boolean
    commandFilter: {
      enabled: boolean
      mode: 'block' | 'allow'
      blockedPatterns: string[]
      extraAllowed: string[]
    }
    pathSandbox: {
      enabled: boolean
      allowedPaths: string[]
    }
    sensitiveFiles: {
      enabled: boolean
      patterns: string[]
    }
    auditLog: {
      enabled: boolean
      path?: string
    }
    permissionRules: {
      allow: string[]
      deny: string[]
    }
    egress: {
      enabled: boolean
      protect: string[]
      secretsFromEnv: boolean
      blockFromHeader: boolean
    }
    notifyUser: boolean
  }
  github?: {
    token: string
    defaultOwner?: string
    defaultRepo?: string
  }
  searxng?: {
    url: string
    apiKey?: string
  }
  /** [switchboard]: `egirl switchboard` (src/switchboard). */
  switchboard?: SwitchboardConfig
  /** Web Push. Unset `vapid` means the pair stored in the workspace's push.db. */
  push?: {
    vapid?: { publicKey: string; privateKey: string }
    subject?: string
    /** [push] include_text: whether a notification carries the text of what is asked. */
    includeText?: boolean
  }
  runCode: {
    languages: string[]
    timeoutMs: number
    memoryMb: number
    binaries: Record<string, string>
  }
  /** The human operating this instance, when named in config. */
  user?: { name?: string }
  peers?: Array<{
    name: string
    url: string
    token?: string
    timeoutMs: number
    /** Came from a registry rather than [[peers]] — see PeerEntry in src/peers/protocol.ts. */
    discovered?: boolean
  }>
  /** Read-only second-opinion models for the consult tool. */
  consultants?: Array<{
    name: string
    endpoint: string
    model: string
    contextLength: number
    maxTokens: number
    timeoutMs: number
    temperature?: number
    apiKey?: string
    vision?: boolean
  }>
  /** `[inbound_images]`: attached images saved into the workspace; unset when save_dir is not. */
  inboundImages?: {
    /** Workspace-relative, forward slashes, inside the workspace (checked at load). */
    saveDir: string
    keep: number
  }
  /** OpenAI-Images-API backends for generate_image / edit_image; unset when none is configured. */
  imageGen?: {
    /** The backend a call that names none goes to (the first one unless configured). */
    defaultBackend: string
    backends: ImageBackendConfig[]
  }
  /** The operator this instance runs on. Unset means the local loop. */
  operator?: {
    provider: 'local' | 'claude' | 'codex' | 'antigravity'
    model?: string
    /** Codex or Antigravity: the harness's built-in image generation tool stays on. */
    imageGeneration?: boolean
    /** Antigravity only: path to agy_acp_server and its GEMINI_HOME. */
    antigravityPath?: string
    antigravityHome?: string
  }
  /** Shadow tutor: labels each transcribed operator turn with a stronger model's answer. */
  tutor?: {
    endpoint: string
    model: string
    maxConcurrent: number
    timeoutMs: number
    temperature?: number
    apiKey?: string
  }
  /** Supervisor target for the report tool ("peer:<name>" or "<channel>:<target>"). */
  report?: {
    to: string
    askTimeoutMs: number
  }
  /** The human the message_principal tool reaches ("<channel>:<target>", never a peer). */
  principal?: {
    to: string
    fallback?: string
    maxPerHour: number
    /** Discord user id to ping on a Discord channel target; validated as a snowflake. */
    mention?: string
  }
  /** Shared Discord rooms post_to_room can post in (src/config/rooms.ts). Absent: no tool. */
  rooms?: Room[]
  /** Who post_to_room may mention, by name: name -> Discord user id. */
  team?: { members: Record<string, string> }
  pairing?: {
    /** Link template for `egirl pair`; `{url}` and `{code}` are replaced, URL-encoded. */
    link?: string
    /** The API URL a paired device should use, when not http://<host>:<port>. */
    url?: string
  }
  peerDiscovery?: {
    enabled: boolean
    registry?: string
    selfName?: string
    selfUrl?: string
    description?: string
    capabilities?: string[]
  }
  mailbox?: {
    enabled: boolean
    registry: string
    schedule: string
    trustedSenders?: string[]
  }
  mcp?: {
    servers: Array<{
      name: string
      command?: string
      args?: string[]
      env?: Record<string, string>
      url?: string
      headers?: Record<string, string>
      timeoutMs?: number
    }>
  }
  tasks: {
    enabled: boolean
    tickIntervalMs: number
    maxActiveTasks: number
    maxPendingAt: number
    maxConcurrentTasks: number
    taskTimeoutMs: number
    /** Post-run self-review pass for unbounded tasks. */
    selfReview: boolean
    /** Skip memory + lesson extraction after a clean read-only run. */
    skipNoopExtraction: boolean
    /** Offer request_extension to bounded task runs. */
    extensions: boolean
    maxExtensions: number
    maxExtensionRatio: number
    discoveryEnabled: boolean
    discoveryIntervalMs: number
    idleThresholdMs: number
    heartbeat: {
      enabled: boolean
      schedule: string
      businessHours?: string
    }
  }
  tracing: {
    verbosity: 'off' | 'metadata' | 'verbose'
    retentionDays: number
  }
  permissionSupervisor: {
    mode: 'bypass' | 'supervised' | 'rules_only' | 'ask_user'
    defaultAction: 'allow' | 'deny' | 'ask_user'
    thinkBeforeDeciding: boolean
    minConfidence: number
    askUserBelowConfidence: boolean
    readOnlyTier: boolean
    memoryRecall: boolean
    memoryWrite: boolean
    escalation: {
      timeoutMs: number
      onUnanswered: 'continue' | 'halt'
      /** Chat target ("<channel>:<target>") that answers gated requests; resolved at load. */
      to?: string
    }
    policy: {
      allow: string[]
      deny: string[]
      askUser: string[]
    }
  }
  browser: {
    /** Consent toggle: drive a snapshot of the user's real Chrome profile with their real binary. */
    useRealProfile: boolean
    /** Override for the real browser binary (default: detected install). */
    executablePath?: string
  }
  tools: {
    files: boolean
    exec: boolean
    calculate: boolean
    runCode: boolean
    process: boolean
    git: boolean
    memory: boolean
    browser: boolean
    github: boolean
    tasks: boolean
    codeAgent: boolean
    peers: boolean
    consult: boolean
    consultFiles: boolean
    webResearch: boolean
    webResearchPrivate: boolean
    webSearch: boolean
    /** true/false = explicit; 'auto' (unset in toml) = only when the endpoint reports vision. */
    screenshot: boolean | 'auto'
    sessionSearch: boolean
    skillManage: boolean
  }
  skills: {
    dirs: string[]
    /** Load the bundled skills too; absent means true. */
    bundled?: boolean
  }
}
