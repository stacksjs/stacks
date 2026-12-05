import type { SmsConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **SMS Configuration**
 *
 * This configuration defines your SMS service options.
 * Supports Twilio, Vonage, and AWS Pinpoint providers.
 */
export default {
  enabled: false, // Set to true to enable SMS features

  /**
   * Default SMS provider
   * Options: 'twilio' | 'vonage' | 'pinpoint'
   */
  provider: 'twilio',

  /**
   * Default sender ID or phone number
   */
  from: String(env.SMS_FROM_NUMBER || ''),

  /**
   * Default country code for phone number formatting
   */
  defaultCountryCode: '1',

  /**
   * Message type (affects pricing and delivery)
   */
  messageType: 'TRANSACTIONAL', // TRANSACTIONAL or PROMOTIONAL

  /**
   * Provider-specific configurations
   */
  drivers: {
    twilio: {
      accountSid: String(env.TWILIO_ACCOUNT_SID || ''),
      authToken: String(env.TWILIO_AUTH_TOKEN || ''),
      from: String(env.TWILIO_FROM_NUMBER || ''),
      messagingServiceSid: String(env.TWILIO_MESSAGING_SERVICE_SID || ''),
      verifyServiceSid: String(env.TWILIO_VERIFY_SERVICE_SID || ''),
    },

    vonage: {
      apiKey: String(env.VONAGE_API_KEY || ''),
      apiSecret: String(env.VONAGE_API_SECRET || ''),
      from: String(env.VONAGE_FROM_NUMBER || ''),
      // For JWT authentication (optional)
      // applicationId: env.VONAGE_APPLICATION_ID,
      // privateKey: env.VONAGE_PRIVATE_KEY,
    },

    pinpoint: {
      region: String(env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1'),
      accessKeyId: String(env.AWS_ACCESS_KEY_ID || ''),
      secretAccessKey: String(env.AWS_SECRET_ACCESS_KEY || ''),
      senderId: String(env.SMS_SENDER_ID || ''),
      originationNumber: String(env.SMS_ORIGINATION_NUMBER || ''),
    },
  },

  /**
   * Monthly spending limit (USD)
   */
  maxSpendPerMonth: 100,

  bulk: {
    concurrency: 10,
    delayMs: 100,
  },

  quietHours: {
    enabled: false,
    startHour: 20,
    endHour: 8,
    timezone: 'UTC',
  },

  /**
   * Opt-out handling configuration
   */
  optOut: {
    enabled: true,
    keywords: ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'],
  },

  /**
   * Message templates
   */
  templates: [
    // {
    //   name: 'verification',
    //   body: 'Your verification code is {code}. Valid for 10 minutes.',
    //   variables: ['code'],
    // },
    // {
    //   name: 'welcome',
    //   body: 'Welcome to {appName}! Reply HELP for assistance.',
    //   variables: ['appName'],
    // },
  ],

  /**
   * Two-way messaging configuration
   */
  twoWay: {
    enabled: false,
    // webhookUrl: 'https://your-app.com/api/sms/webhook',
  },
} satisfies SmsConfig
