import type { EmailTemplateReference } from './mailable'

export interface Message {
  name: string
  subject: string
  /** Single recipient or batch — the driver fans out a single envelope. */
  to: string | readonly string[]
  from?: {
    name: string
    address: string
  }
  template: EmailTemplateReference
  handle?: () => Promise<{ message: string }> // optional because it may be a simple template
  onError?: (error: Error) => Promise<{ message: string }>
  onSuccess?: () => void
}

export interface SendEmailParams {
  Source: string
  Destination: {
    ToAddresses: string[]
  }
  Message: {
    Body: {
      Html: {
        Charset: 'UTF-8'
        Data: string
      }
    }
    Subject: {
      Charset: 'UTF-8'
      Data: string
    }
  }
}

export interface EmailParams {
  to: string
  from: string
  subject: string
  html: string
}
