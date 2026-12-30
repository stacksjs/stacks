/** A channel a notification can be delivered on. */
export type NotificationChannelName = 'email' | 'sms' | 'chat' | 'database' | 'push' | 'broadcast'

export interface NotificationOptions {
  default: 'email' | 'sms' | 'chat' | string

  /**
   * Delivery tracking: every send recorded to `notification_deliveries`, which
   * is what the dashboard's notification pages read (stacksjs/stacks#328).
   *
   * On by default, because the value is in not having to remember to turn it
   * on before the send you needed to explain. `channels` narrows it - a
   * high-volume push channel can be excluded without losing the email trail.
   */
  tracking: {
    enabled: boolean
    /** Record only these channels. Omitted or empty means all of them. */
    channels?: NotificationChannelName[]
    /**
     * Record the rendered body.
     *
     * Off for a project whose notifications carry personal data it would
     * rather not keep a second copy of; the row still records that the
     * message was sent, to whom, and whether it succeeded.
     */
    body: boolean
  }

  email: {
    default:
      | 'emailjs'
      | 'mailgun'
      | 'mailjet'
      | 'mandrill'
      | 'netcore'
      | 'nodemailer'
      | 'postmark'
      | 'postshiba'
      | 'commshq'
      | 'sendgrid'
      | 'ses'
      | string

    from: {
      name: string
      address: string
    }

    drivers: {
      smtp: {
        host: string
        port: number
        secure: boolean
        auth: {
          user: string
          pass: string
        }
      }

      sendgrid: {
        key: string
        senderName: string
      }

      emailjs: {
        host: string
        user: string
        password: string
        port: number
        secure: boolean
      }

      mailgun: {
        key: string
        domain: string
        username: string
      }

      mailjet: {
        key: string
        secret: string
      }

      mandrill: {
        key: string
      }

      netcore: {
        key: string
      }

      nodemailer: {
        host: string
        user: string
        password: string
        port: number
        secure: boolean
      }

      postmark: {
        key: string
      }

      ses: {
        region: string
        key: string
        secret: string
      }
    }
  }

  sms: {
    default: 'twilio' | 'nexmo' | 'gupshup' | 'plivo' | 'sms77' | 'sns' | 'telnyx' | 'termii' | string
    from: string

    drivers: {
      twilio: {
        sid: string
        authToken: string
      }

      nexmo: {
        key: string
        secret: string
      }

      gupshup: {
        user: string
        password: string
      }

      plivo: {
        sid: string
        authToken: string
      }

      sms77: {
        key: string
      }

      sns: {
        region: string
        key: string
        secret: string
      }

      telnyx: {
        key: string
        messageProfileId: string
      }

      termii: {
        key: string
      }
    }
  }

  chat: {
    default: 'slack' | 'msTeams' | 'discord' | string
    from: string

    drivers: {
      slack?: {
        appId: string
        clientId: string
        secret: string
      }

      msTeams?: {
        appId: string
        clientId: string
        secret: string
      }

      // discord?: {}
    }
  }

  /**
   * Outbound customer webhooks (`@stacksjs/notifications/webhooks`,
   * stacksjs/stacks#3573). Every key is optional; `configureWebhooks()`
   * overrides any of them at runtime.
   */
  webhooks?: OutboundWebhookConfig

  /**
   * Where operational alerts go: a failed backup or restore test, an alarm, a
   * budget crossing, a host running out of room. `sendAlert()` from
   * `@stacksjs/notifications` mails `email` and posts to the `discord`
   * webhook, so the people who look after the app hear about it in one place
   * however many apps they run.
   */
  alerts?: AlertsConfig
}

export interface AlertsConfig {
  /** Who is mailed every alert, e.g. `env.ALERTS_EMAIL`. Empty mails nobody. */
  email?: string | string[]
  /** A Discord channel webhook every alert is posted to, e.g. `env.ALERTS_DISCORD_WEBHOOK_URL`. */
  discord?: { webhookUrl?: string }
}

/** One event an app sends to its customers' endpoints. */
export interface WebhookEventDefinition {
  /** What happened, for the people choosing what to subscribe to. */
  description: string
}

export interface OutboundWebhookConfig {
  /**
   * The events this app sends, by name. When declared, an endpoint can only
   * subscribe to these (or `*`), and dispatching any other name throws, so a
   * typo fails where it is made rather than reaching nobody. `webhook.test`,
   * which `sendTestWebhook` sends, is always allowed. Omitted or empty, any
   * well-formed name is accepted.
   *
   * @example { 'batch.completed': { description: 'A batch geocoding job finished.' } }
   */
  events?: Record<string, WebhookEventDefinition>
  /**
   * Days a finished delivery attempt is kept before the scheduler's daily
   * prune deletes it. `false` keeps them until you prune them yourself.
   * @default 30
   */
  retentionDays?: number | false
  /** Attempts per event before it is given up on. @default 8 */
  maxAttempts?: number
  /** Failed attempts in a row after which an endpoint is switched off. @default 30 */
  disableAfterFailures?: number
  /** Give up on a receiver after this long. @default 10_000 */
  timeoutMs?: number
  /** Refused larger: the event body, in bytes. @default 262_144 */
  maxPayloadBytes?: number
  /**
   * Runs when an endpoint is switched off for failing `disableAfterFailures`
   * times in a row (not when its owner disables it), to tell the owner. Set
   * here rather than with `onWebhookEndpointDisabled` because deliveries run
   * in the queue worker, which loads config but not your routes.
   */
  onEndpointDisabled?: (endpoint: { id: string, ownerType: string, ownerId: string, url: string, events: string[], failureCount: number, disabledAt: number | null, disabledReason: string | null }) => Promise<void> | void
}

export type NotificationConfig = Partial<NotificationOptions>
