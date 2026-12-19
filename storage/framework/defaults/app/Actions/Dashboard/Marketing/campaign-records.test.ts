import { describe, expect, test } from 'bun:test'
import {
  campaignWriteData,
  normalizeCampaigns,
  validateCampaignWriteData,
} from './campaign-records'

describe('campaign records', () => {
  test('uses real list membership and delivery aggregates', () => {
    const result = normalizeCampaigns(
      [{
        id: 3,
        name: 'Release',
        type: 'email',
        status: 'sent',
        email_list_id: 7,
        sent_count: 20,
        currency: 'USD',
      }],
      [{ id: 7, name: 'Product news', status: 'active' }],
      [{ email_list_id: 7, count: 42 }],
      [
        { campaign_id: 3, status: 'sent', count: 18 },
        { campaign_id: 3, status: 'failed', count: 2 },
      ],
      [{ campaign_id: 3, count: 9 }],
      [{ campaign_id: 3, count: 3 }],
    )

    expect(result.records[0]).toMatchObject({
      emailListName: 'Product news',
      audienceSize: 42,
      sentCount: 18,
      failedCount: 2,
      openedCount: 9,
      clickedCount: 3,
      openRate: 50,
    })
    expect(result.summary).toMatchObject({
      total: 1,
      sent: 1,
      recipients: 18,
      failedDeliveries: 2,
    })
  })

  test('maps dashboard input and validates email campaign requirements', () => {
    const data = campaignWriteData({
      name: 'Product release',
      type: 'email',
      status: 'scheduled',
      subject: 'Release notes',
      template: 'product-update',
      emailListId: '4',
      scheduledAt: '2030-01-01 09:00:00',
      fromName: 'Product team',
      fromAddress: 'product@stacksjs.com',
      currency: 'usd',
    })

    expect(data).toMatchObject({
      email_list_id: 4,
      scheduled_at: '2030-01-01 09:00:00',
      from_name: 'Product team',
      from_address: 'product@stacksjs.com',
      currency: 'USD',
    })
    expect(validateCampaignWriteData(data, new Date('2029-01-01T00:00:00'))).toBe('')
    expect(validateCampaignWriteData(
      { ...data, email_list_id: null },
      new Date('2029-01-01T00:00:00'),
    )).toBe('Email campaigns require an email list.')
  })
})

test('rejects list identifiers that would silently select a different audience through coercion', () => {
  for (const emailListId of [true, [4], '0x10', '5e1', '9007199254740993']) {
    const data = campaignWriteData({ name: 'Newsletter', type: 'email', subject: 'Updates', template: 'news', emailListId })
    expect(validateCampaignWriteData(data)).toBe('Email campaigns require an email list.')
  }
})

test('counts recipients after delivery updates and carries failed outcomes into the summary', () => {
  const statuses = ['sent', 'delivered', 'bounced', 'complained', 'undelivered', 'failed']
  const result = normalizeCampaigns(
    [{ id: 4, status: 'sent' }], [], [],
    statuses.map(status => ({ campaign_id: 4, status, count: 1 })),
    [{ campaign_id: 4, count: 2 }], [],
  )
  expect(result.summary).toMatchObject({ recipients: 4, failedDeliveries: 4 })
  expect(result.records[0]).toMatchObject({ sentCount: 4, openRate: 50 })
})

test('preserves recorded engagement without delivery rows and honors an empty live audience', () => {
  const result = normalizeCampaigns(
    [{ id: 4, email_list_id: 2, audience_size: 80, sent_count: 60, open_rate: 70, click_rate: 15 }],
    [{ id: 2, name: 'Weekly' }], [], [], [], [],
  )
  expect(result.records[0]).toMatchObject({ audienceSize: 0, sentCount: 60, openRate: 70, clickRate: 15 })
})

test('rejects invalid currency codes before they can break marketing analytics', () => {
  const data = campaignWriteData({ name: 'Launch', type: 'social', currency: 'U$' })
  expect(validateCampaignWriteData(data)).toContain('three-letter currency')
})

test('an optional audience can be cleared deliberately but malformed updates are rejected', () => {
  const assigned = { name: 'Launch', type: 'multi-channel', email_list_id: 7 }
  expect(campaignWriteData(assigned).email_list_id).toBe(7)
  for (const emailListId of [[7], false, 0, '7.5', '9e1']) {
    const data = campaignWriteData({ ...assigned, emailListId })
    expect(validateCampaignWriteData(data)).toContain('valid email list')
  }
  for (const emailListId of [null, '', '  ']) {
    const data = campaignWriteData({ ...assigned, emailListId })
    expect(data.email_list_id).toBeNull()
    expect(validateCampaignWriteData(data)).toBe('')
  }
})
