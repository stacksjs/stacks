import type { NotificationConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Notification Configuration**
 *
 * This configuration defines all of your notification options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  default: 'email',

  /**
   * **Delivery Tracking**
   *
   * Every send is recorded to `notification_deliveries` - channel, recipient,
   * subject, status and any error - which is what the dashboard's notification
   * pages read. On by default: the value is in not having to remember to
   * enable it before the send you needed to explain.
   *
   * `channels` narrows it. Omitted or empty means every channel, so a
   * high-volume push channel can be excluded without losing the email trail:
   *
   *   tracking: { enabled: true, channels: ['email', 'sms'], body: true }
   *
   * `body: false` keeps the row but not the rendered message, for a project
   * whose notifications carry personal data it would rather not store twice.
   */
  tracking: {
    enabled: true,
    body: true,
  },

  /**
   * **Outbound Webhooks**
   *
   * The events your app sends to its customers' endpoints with
   * `dispatchWebhook()` from `@stacksjs/notifications/webhooks`. Declaring
   * them makes the list the only names an endpoint can subscribe to and a
   * dispatch can send, so a misspelt event fails where it is written instead
   * of silently reaching nobody. Left empty, any well-formed name works.
   *
   *   events: {
   *     'invoice.paid': { description: 'An invoice was paid in full.' },
   *   },
   *
   * Finished delivery attempts are pruned daily after `retentionDays`.
   */
  webhooks: {
    events: {},
    retentionDays: 30,
  },

  /**
   * **Alerts**
   *
   * Where operational alerts go: a failed backup or restore test, an alarm,
   * a budget crossing. `sendAlert()` from `@stacksjs/notifications` mails
   * `email` and posts to the `discord` webhook; the framework's own scheduled
   * backups and restore tests use it when they fail. Leave both empty and an
   * alert is only logged.
   */
  alerts: {
    email: env.ALERTS_EMAIL || '',
    discord: { webhookUrl: env.ALERTS_DISCORD_WEBHOOK_URL || '' },
  },
} satisfies NotificationConfig
