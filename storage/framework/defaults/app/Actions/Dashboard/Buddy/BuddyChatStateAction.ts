import type { ConfiguredAIOptions } from '@stacksjs/ai'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { buddyState } from '@stacksjs/ai'
import { config } from '@stacksjs/config'
import { buddyProviderStatus, buddyUserScope, getScopedBuddyHistory, publicBuddyHistory } from './buddy-chat'

export default new Action({
  name: 'BuddyChatStateAction',
  description: 'Returns the provider readiness and in-process Buddy chat history.',
  method: 'GET',
  apiResponse: true,

  async handle(request?: RequestInstance) {
    const aiConfig = (config.ai || {}) as ConfiguredAIOptions
    const state = buddyState.getState()
    const scope = await buddyUserScope(request)

    return {
      ...buddyProviderStatus(aiConfig),
      history: publicBuddyHistory(getScopedBuddyHistory(scope, state.conversationHistory)),
      repository: state.repo
        ? {
            name: state.repo.name,
            branch: state.repo.branch,
            path: state.repo.path,
          }
        : null,
    }
  },
})
