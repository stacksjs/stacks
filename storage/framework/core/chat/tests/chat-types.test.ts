import type {
  ChatDriver,
  ChatInteractionContext,
  DiscordAllowedMentionType,
  MetaSendResult,
  SlackBlock,
  SlackBlockElementType,
  SlackBlockType,
  SlackTextType,
  TeamsAdaptiveCard,
  TeamsCardAction,
  TeamsCardActionType,
  TeamsCardElementType,
  TeamsTextColor,
  TeamsTextSize,
  TeamsTextWeight,
} from '../src/index'
import { describe, expect, test } from 'bun:test'
import { discordPayload } from '../src/drivers/discord'
import { escapeSlackText } from '../src/drivers/slack'
import { escapeTeamsMarkdownLinks } from '../src/drivers/teams'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function assertType<T extends true>(_value?: T): void {}

describe('@stacksjs/chat type contracts', () => {
  test('discriminates TeamsCardAction and narrows driver card/block enums', () => {
    const inspectAction = (action: TeamsCardAction): void => {
      if (action.type === 'Action.OpenUrl') {
        assertType<Same<typeof action.url, string>>(true)
        assertType<Same<typeof action.card, undefined>>(true)
        assertType<Same<typeof action.data, undefined>>(true)
      }
      else if (action.type === 'Action.ShowCard') {
        assertType<Same<typeof action.card, TeamsAdaptiveCard>>(true)
        assertType<Same<typeof action.url, undefined>>(true)
      }
      else {
        assertType<Same<typeof action.type, 'Action.Submit'>>(true)
        assertType<Same<typeof action.data, Record<string, unknown> | undefined>>(true)
      }
    }
    void inspectAction

    // @ts-expect-error Action.OpenUrl requires url and rejects card
    const badOpenUrl: TeamsCardAction = { type: 'Action.OpenUrl', title: 'Open' }
    // @ts-expect-error Action.ShowCard requires card
    const badShowCard: TeamsCardAction = { type: 'Action.ShowCard', title: 'Show', url: 'https://example.test' }
    void [badOpenUrl, badShowCard]

    assertType<Same<ChatDriver, 'slack' | 'discord' | 'teams'>>(true)
    assertType<Same<SlackBlockType, 'section' | 'divider' | 'header' | 'context' | 'actions' | 'image'>>(true)
    assertType<Same<SlackTextType, 'plain_text' | 'mrkdwn'>>(true)
    assertType<Same<DiscordAllowedMentionType, 'roles' | 'users' | 'everyone'>>(true)
    assertType<Same<TeamsCardElementType, 'TextBlock' | 'Image' | 'Container' | 'ColumnSet' | 'Column' | 'FactSet' | 'ImageSet'>>(true)
    assertType<Same<TeamsTextSize, 'Small' | 'Default' | 'Medium' | 'Large' | 'ExtraLarge'>>(true)
    assertType<Same<TeamsTextWeight, 'Lighter' | 'Default' | 'Bolder'>>(true)
    assertType<Same<TeamsTextColor, 'Default' | 'Dark' | 'Light' | 'Accent' | 'Good' | 'Warning' | 'Attention'>>(true)
    assertType<Same<TeamsCardActionType, 'Action.OpenUrl' | 'Action.Submit' | 'Action.ShowCard'>>(true)

    const block: SlackBlock = { type: 'section', text: { type: 'mrkdwn', text: 'hi' } }
    const elemType: SlackBlockElementType = 'button'
    void [block, elemType]

    // @ts-expect-error invalid Slack block type
    const badBlock: SlackBlockType = 'carousel'
    // @ts-expect-error invalid Discord mention target
    const badMention: DiscordAllowedMentionType = 'channels'
    void [badBlock, badMention]

    expect(escapeSlackText('a & <b>')).toBe('a &amp; &lt;b&gt;')
    expect(escapeTeamsMarkdownLinks('[click](https://example.test)')).toBe('\\[click\\](https://example.test)')
    expect(discordPayload({ content: 'hello' }).allowed_mentions).toEqual({ parse: ['users', 'roles'] })
  })

  test('discriminates MetaSendResult and ChatInteractionContext', () => {
    const checkMeta = (res: MetaSendResult): void => {
      if (res.outcome === 'accepted') {
        assertType<Same<typeof res.messageId, string>>(true)
        assertType<Same<typeof res.httpStatus, number>>(true)
      }
      else {
        assertType<Same<typeof res.error, string>>(true)
        assertType<Same<typeof res.messageId, undefined>>(true)
      }
    }

    const checkCtx = (ctx: ChatInteractionContext): void => {
      if (ctx.kind === 'command')
        assertType<Same<typeof ctx.command, string>>(true)
      else
        assertType<Same<typeof ctx.actionId, string>>(true)
    }

    void [checkMeta, checkCtx]
    expect(true).toBe(true)
  })
})
