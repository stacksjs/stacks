import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { Campaign } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { campaignWriteData, validateCampaignWriteData } from './campaign-records'
import { marketingModelError, marketingRecordId } from './marketing-response'

export default new Action({
  name: 'CampaignUpdateAction',
  description: 'Updates an editable Campaign record from the dashboard.',
  method: 'PATCH',
  model: Campaign,

  async handle(request: RequestInstance) {
    const id = marketingRecordId(request)
    if (!id)
      return response.json({ message: 'A valid campaign id is required.' }, 400)

    try {
      const campaign = await Campaign.find(id)
      if (!campaign)
        return response.json({ message: 'Campaign not found.' }, 404)

      const currentStatus = String(campaign.get('status') || '')
      if (['sending', 'sent'].includes(currentStatus))
        return response.json({ message: 'Campaigns that entered delivery cannot be edited.' }, 409)

      const incoming = await request.all() as Record<string, unknown>
      const existingInput: Record<string, unknown> = {
        name: campaign.get('name'),
        description: campaign.get('description'),
        type: campaign.get('type'),
        status: campaign.get('status'),
        subject: campaign.get('subject'),
        template: campaign.get('template'),
        text: campaign.get('text'),
        from_name: campaign.get('from_name'),
        from_address: campaign.get('from_address'),
        email_list_id: campaign.get('email_list_id'),
        scheduled_at: campaign.get('scheduled_at'),
        budget: campaign.get('budget'),
        spent: campaign.get('spent'),
        currency: campaign.get('currency'),
        start_date: campaign.get('start_date'),
        end_date: campaign.get('end_date'),
      }
      const mergedInput = { ...existingInput, ...incoming }
      const data = campaignWriteData(
        mergedInput,
        String(config.commerce?.currency || 'USD').toUpperCase(),
      )
      const segmentDefinition = campaign.get('segment_definition') as string | null | undefined
      const validationError = validateCampaignWriteData({ ...data, segment_definition: segmentDefinition ?? null })
      if (validationError)
        return response.json({ message: validationError }, 422)
      if (['sending', 'sent'].includes(data.status))
        return response.json({ message: 'Campaign delivery status is managed by the send pipeline.' }, 422)

      await campaign.update(data)
      return response.json({ id })
    }
    catch (error) {
      return marketingModelError(error, 'Campaign could not be updated.', 'CampaignUpdateAction')
    }
  },
})
