---
name: stacks-chat
description: Use for chat messaging and inbox drivers - Slack, Discord, Teams webhooks/bots/blocks, plus reading iMessage/WhatsApp/Slack/Discord inboxes. Covers @stacksjs/chat.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Chat

Native direct messaging accepts an optional `onMessageSent` callback in its
messenger options. It receives `{ message, actorId, recipientId, scope,
participantType }` once for each newly saved message, after an enclosing
transaction commits. Duplicate send retries and rolled-back messages do not
run it. Connect notification jobs there; a callback failure is logged without
turning a saved message into a failed send.

Multi-driver chat messaging with Slack, Discord, and Microsoft Teams support. Each driver supports both webhook and bot token modes, with retry logic and structured message formats.

## Key Paths
- Core package: `storage/framework/core/chat/src/`
- Types: `storage/framework/core/types/src/chat.ts`

## Source Files
```
chat/src/
├── index.ts              # router, configure functions, type re-exports
└── drivers/
    ├── base.ts           # BaseChatDriver abstract class
    ├── slack.ts          # SlackDriver + sendWebhook()
    ├── discord.ts        # DiscordDriver + sendWebhook() + sendEmbed()
    └── teams.ts          # TeamsDriver + sendWebhook() + sendCard()
```

## Router (index.ts)

The main `send()` function routes to the specified driver. Default driver is `'slack'`:

```typescript
import { send, sendToSlack, sendToDiscord, sendToTeams } from '@stacksjs/chat'

// Route to driver (default: 'slack')
await send(message, { driver: 'slack' })
await send(message, { driver: 'discord' })
await send(message, { driver: 'teams' })

// Direct webhook helpers
await sendToSlack(webhookUrl, text, options?)
await sendToDiscord(webhookUrl, content, options?)
await sendToTeams(webhookUrl, text)
```

Settings come from `config/services.ts` by default, read on each send after the
app's config has loaded: `SLACK_WEBHOOK_URL` / `SLACK_BOT_TOKEN`,
`DISCORD_WEBHOOK_URL` / `DISCORD_BOT_TOKEN`, `TEAMS_WEBHOOK_URL`, and each
driver's `*_MAX_RETRIES` / `*_RETRY_TIMEOUT`. A webhook URL from config passes
the same HTTPS and host checks as one given to `configure*()`.

The configure functions override config, for an app that keeps these elsewhere:
```typescript
import { configureSlack, configureDiscord, configureTeams } from '@stacksjs/chat'
configureSlack({ webhookUrl: '...', botToken: '...' })
configureDiscord({ webhookUrl: '...', botToken: '...' })
configureTeams({ webhookUrl: '...' })
```

Exported types: `ChatDriver` (union), `SendOptions`, `SlackConfig`, `SlackMessage`, `SlackBlock`, `SlackAttachment`, `DiscordConfig`, `DiscordMessage`, `DiscordEmbed`, `TeamsConfig`, `TeamsMessage`, `TeamsAdaptiveCard`, `TeamsCardElement`, `TeamsCardAction`

## BaseChatDriver (base.ts)

Abstract base class all drivers extend. Implements `ChatDriver` interface from `@stacksjs/types`:

```typescript
abstract class BaseChatDriver implements ChatDriver {
  public abstract name: string
  protected config: Required<ChatDriverConfig>

  constructor(config?: ChatDriverConfig)  // defaults: maxRetries=3, retryTimeout=1000

  configure(config: ChatDriverConfig): void
  abstract send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult>

  // Protected helpers
  protected validateMessage(message: ChatMessage): boolean  // throws if no `to` or no `content`/`template`
  protected async handleError(error: unknown, message: ChatMessage): Promise<ChatResult>
  protected async handleSuccess(message: ChatMessage, messageId?: string): Promise<ChatResult>
}
```

- `handleError()` logs the error, then calls `message.onError()` if defined, returns `ChatResult` with `success: false`
- `handleSuccess()` calls `message.handle()` first, then `message.onSuccess()` if defined, returns `ChatResult` with `success: true`
- Both handlers merge any partial result from callbacks into the final `ChatResult`

## ChatMessage Interface (from @stacksjs/types)

```typescript
interface ChatMessage {
  to?: string | string[]               // a bot token's channel or user ID; omit for a webhook
  from?: { id?: string, name?: string, avatar?: string }
  subject?: string                      // title for rich messages
  content?: string                      // plain text content
  template?: string                     // template for rich message rendering
  data?: Record<string, any>           // template data
  attachments?: ChatAttachment[]
  onSuccess?: () => void | Promise<void> | Partial<ChatResult>
  onError?: (error: Error) => void | Promise<void> | Partial<ChatResult>
  handle?: () => void | Promise<void> | Partial<ChatResult>
  [key: string]: any                    // custom platform-specific fields
}
```

## ChatResult Interface (from @stacksjs/types)

```typescript
interface ChatResult {
  success: boolean
  message: string
  provider: string                      // 'slack' | 'discord' | 'teams'
  messageId?: string
  data?: Record<string, any>
}
```

## Retry Logic

All three drivers implement `sendWithRetry()`:
- Retries up to `config.maxRetries` times (default 3)
- Waits `config.retryTimeout` ms between attempts (default 1000ms)
- On final failure, throws the error (caught by the outer `send()` which calls `handleError()`)

## Dependencies
- `@stacksjs/types` -- `ChatMessage`, `ChatResult`, `RenderOptions`, `ChatDriver`, `ChatDriverConfig`
- `@stacksjs/logging` -- `log` for info/warn/error logging

## Disclosed References

Load these reference files only when the task touches their scope:

- [Chat Platform Drivers and Inbox Archive Drivers](references/drivers-and-inboxes.md) - Slack, Discord, Teams payload/webhook/bot details, inbox reading/archiving drivers, and persistent direct messaging (Slack Driver, Discord Driver, Teams Driver, Inbox drivers (reading and archiving), Persistent direct messaging).

## Gotchas
- The default driver for `send()` is `'slack'`, not auto-detected
- Slack and Discord support webhook or bot-token sends; Teams uses its Workflows webhook
- Slack bot token mode uses `https://slack.com/api/chat.postMessage`, not a webhook
- Discord webhook returns `204` on success with no body -- this is handled as success
- Discord bot token mode uses `message.to` as the channel ID
- Teams accepts only Workflows webhook URLs; the retired `webhook.office.com` connectors are refused
- Teams uses `message.to` as fallback webhook URL if `config.webhookUrl` is not set
- Slack supports mrkdwn; Discord embeds and Teams Adaptive Cards use their own provider payloads

## Results and native notification integration

Direct send returns ChatResult, with success false for a handled provider failure;
inspect it before persisting sent state. Awaiting a send only proves the promise
settled. A webhook send needs no `to`; a bot-token send needs the channel in
`to`. notify()'s chat channel sends the body as `content` and `chatRecipient`
as `to`, through `recipient.chatDriver` or `config.notification.chat.default`,
and a failed send is a failed NotifyResult.

Settings resolve per send after app config readiness, with explicit configure
overrides taking precedence. Retained request/config coverage lives under
`storage/framework/core/chat/tests/`; it is distinct from live workspace
delivery evidence. Inbox reads/archive operations use separate provider grants
and optional native controllers; sending credentials do not automatically grant
those operations.
- Block Kit blocks are only built when `message.template` is set (Slack) or when `message.subject`/`message.template` is set (Discord/Teams)
- `validateMessage()` requires both `to` and either `content` or `template`
- The `handle()` callback runs before `onSuccess()` -- both results are merged
- `ChatMessage` supports `onSuccess`, `onError`, and `handle` callbacks that can return partial `ChatResult` objects
- Each driver module exports a pre-instantiated `driver` singleton and both class-based and function-based APIs
- Discord embed default color is `0x5865F2` (Discord blurple), not customizable via the auto-build path
- Teams Adaptive Cards use version `1.4` with the official JSON schema URL
