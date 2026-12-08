import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import { showCapturedMail } from './captured-mail'
import { sanitizeInboxHtml } from './sanitize-inbox-html'

export default new Action({
  name: 'CapturedMailShowAction',
  description: 'Returns one outbound email captured by the local log mail driver.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const id = request.getParam('id')
    if (typeof id !== 'string' || !id)
      return response.json({ message: 'Captured email id is required.' }, 422)
    if (!/^disk:[^/\\]+\.html$/.test(id) && !/^mem:\d+:\d+$/.test(id))
      return response.json({ message: 'Captured email id must use the disk or memory format.' }, 422)

    try {
      const message = await showCapturedMail(id)
      if (!message)
        return response.json({ message: 'Captured email not found.' }, 404)
      const sanitized = {
        ...message,
        html: typeof message.html === 'string' ? sanitizeInboxHtml(message.html) : message.html,
      }
      return response.json({ message: sanitized }, { status: 200, headers: { 'Cache-Control': 'private, no-store' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Captured email could not be loaded.', 'CapturedMailShowAction')
    }
  },
})
