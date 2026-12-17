# Discord switchboard

`egirl switchboard` is one Discord bot that speaks for many egirl agents. Each agent gets its
own channel, and its replies are posted through a webhook under the agent's name and avatar.
Agents never hold Discord credentials: the switchboard is the only process with the bot token
and the gateway connection, and it reaches each agent over that agent's HTTP API.

Use it for agents that don't need a bot of their own. Without it, putting an agent on Discord
means a new application in the developer portal, a token, an invite and a channel config. With
it, you add a few lines to `[switchboard]` and restart.

**Status: slice 1 (prototype).** Messages in, streamed replies out, an allow list, and the relay
token that carries who is speaking. See [What's planned](#whats-planned) for what comes next.

## How it works

- **Provisioning.** On start, each configured agent gets a text channel in the `new` category,
  named after the agent, and an application-owned webhook on that channel. Both ids and the
  webhook token are kept in `switchboard.db` in the switchboard's workspace. A restart reuses
  them. A webhook that was deleted is made again in the same channel. A deleted channel is made
  again, with a new webhook. One agent failing to provision is logged and skipped; the rest come
  up.
- **Inbound.** A message in an agent's channel is forwarded to that agent's API as a
  `POST /chat` turn ([api.md](api.md#post-chat)) with `stream: true`. Each channel is one
  conversation: session `switchboard:<channel id>`. The switchboard silently ignores:
  - bots and webhooks, including its own posts;
  - anyone not in `allowed_users`;
  - channels that belong to no agent.

  The bot shows its typing indicator while the agent works.
- **Outbound.** The reply is posted through the channel's webhook, with `username` set to the
  agent's `display_name` (or its `name`), `avatar_url` if set, and `allowed_mentions` empty, so
  a reply never pings anyone. The first piece is posted as soon as the agent writes anything.
  That message is then edited as more text streams in, at most once a second, with a final edit
  when the run ends. A reply over 2000 characters is split into several messages, keeping code
  blocks closed in each one. Text the agent wrote before a tool call is replaced by the final
  answer. If the turn fails, the error is posted as the agent.
- **Identity.** Each turn names the Discord user in `relay_caller`, authenticated by the
  agent's relay token. See [The relay scope](#the-relay-scope).

The bot's reactions, typing and presence show as the switchboard account, not the persona: a
webhook persona isn't a user. For the same reason you can't @mention an agent. You choose an
agent by its channel.

## Config

Run the switchboard as its own instance. Its `egirl.toml` (or instance block) holds:

```toml
[switchboard]
token_env = "EGIRL_SWITCHBOARD_TOKEN"   # env var with the bot token (default)
guild_id = "123456789012345678"
new_category_id = "234567890123456789"  # new agent channels go in this category
allowed_users = ["345678901234567890"]  # Discord user ids; anyone else is ignored
owner_users = ["345678901234567890"]    # treated as the agents' owner

[[switchboard.agents]]
name = "kira"                           # also the channel name (lowercased)
api_url = "http://127.0.0.1:3001"
api_token_env = "KIRA_RELAY_TOKEN"      # env var with that agent's EGIRL_RELAY_TOKEN
display_name = "Kira"                   # webhook username; default: name
avatar_url = "https://example.com/kira.png"
```

| Key | Type | Description |
|-----|------|-------------|
| `token_env` | string | Env var holding the bot token. Default `EGIRL_SWITCHBOARD_TOKEN` |
| `guild_id` | string | The server the agents live in |
| `new_category_id` | string | Category new agent channels are created in |
| `allowed_users` | string[] | Discord user ids whose messages are forwarded. Empty: nobody (the switchboard warns) |
| `owner_users` | string[] | Users the agents treat as their owner (owner-only commands). Owners are always allowed |
| `agents` | table[] | One per agent: `name`, `api_url`, `api_token_env`, optional `display_name` and `avatar_url`. Names must be unique |

Tokens are never written in the config. Only the names of the env vars that hold them go there,
so put the values in `.env`. The switchboard never logs a token. The webhook tokens exist only in
`switchboard.db`, which is created owner-only (mode 600): anyone with that file can post as any
agent.

On each agent, the `[channels.api]` instance it runs must have `EGIRL_RELAY_TOKEN` set to the
same value as the switchboard's `api_token_env` for it.

## Discord setup

1. Create a Discord application and bot (once, for every agent).
2. Under **Bot**, enable the privileged **Message Content** intent.
3. Invite it to the server with these permissions:
   - View Channels
   - Send Messages
   - Read Message History
   - Manage Channels: to create agent channels
   - Manage Webhooks: to create the webhooks it posts through
   - Add Reactions
   - Use Application Commands
4. Create the category for new agents and put its id in `new_category_id`.
5. Put the bot token in the env var `token_env` names. Then run `egirl --instance <switchboard> switchboard`.

Rate limits are per bot and per webhook, so every agent shares one budget. That's fine at lab
scale. Rate-limited calls are retried after the wait Discord asks for.

## The relay scope

Under the switchboard, an agent no longer checks the Discord user id itself. It has to believe
the switchboard when it says "this message is from Nina". So that belief is limited to one
dedicated token:

- **`EGIRL_RELAY_TOKEN`** in the agent's `.env` is the relay token. It must differ from
  `EGIRL_API_TOKEN` (startup fails otherwise).
- It reaches only `POST /chat`, the one route the switchboard calls ([api.md](api.md#scopes)).
  Anything else is `403`, even the routes that need no token, and so it can't answer asks or
  allow a code agent's request. A route is added to it only when the switchboard needs one.
- Only a request with the relay token may send `relay_caller` on `POST /chat`:

  ```json
  { "message": "...", "session_id": "switchboard:123", "stream": true,
    "relay_caller": { "surface": "discord", "user_id": "345678901234567890",
                      "name": "Nina", "allowed": true, "owner": true } }
  ```

  With the admin token, a device token (either scope) or no token, a `relay_caller` is refused
  with `403`, not ignored, so a misconfigured client finds out. A caller with `allowed` and
  `owner` both false is `403` too: a relay forwards only people it admitted.
- A relayed turn is treated like a turn from that person on the agent's own Discord channel.
  Slash commands (`/think`, `/status`, `/context`, `/settings`, `/help` and so on) are answered
  without reaching the model, and are checked against the caller's `allowed`/`owner` standing
  and `[channels.discord] builtin_permission`, exactly as `callerFor` does on Discord.
  `/learn` keeps its `/chat` meaning. Without `relay_caller`, `/chat` behaves as it always has.
- The relay token is recognized even on an API with auth off, and setting it never turns auth on.

The switchboard decides `allowed` (on `allowed_users`) and `owner` (on `owner_users`). The agent
trusts that decision only because the relay token came with it. Anyone with an agent's ordinary
API token still can't claim to be Nina.

The cost is concentration: the switchboard holds every agent's relay token. That's one trusted
process holding many secrets, where before N processes each held a bot token. Run it on a host
you trust, under systemd.

## What's planned

Not in slice 1:

- **Buttons and interactions.** Stop on the live status line, answering `report` asks, and
  approving a code agent's request. Custom ids will be prefixed with the agent, and a click is
  routed to that agent's API.
- **Slash commands** (application commands), registered once: `/halt` and `/resume` in an
  agent's channel act on that agent; `/halt all` in a lab channel halts every agent. The halt
  routes need admin today, and the relay token reaches only `POST /chat`, so it will need its own
  way in.
- **`message_principal`**: a `switchboard:<agent>` target that posts in the agent's channel as
  the agent and pings the principal.
- **DMs.** One bot can't tell which agent a DM is for. Maybe later, with a `/talk <agent>` switch.
- **Wald mapping.** Publishing `agent → channel id` in the agent card (`agent_card.discord`). The
  webhook token stays in `switchboard.db`.
- Images and attachments, and moving agents that already have their own bot.
