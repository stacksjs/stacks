import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { buddyState } from '@stacksjs/ai'
import { buddyUserScope, clearScopedBuddyHistory } from './buddy-chat'

export default new Action({
  name: 'BuddyChatClearAction',
  description: 'Clears the in-process Buddy chat history.',
  method: 'POST',
  apiResponse: true,

  async handle(request?: RequestInstance) {
    const scope = await buddyUserScope(request)
    clearScopedBuddyHistory(scope, () => buddyState.clearHistory())
    return { success: true }
  },
})
