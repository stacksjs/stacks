import type { ConfiguredAIOptions } from '@stacksjs/ai'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { buddyState, createAIClient } from '@stacksjs/ai'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import { appendScopedBuddyHistory, buddyProviderStatus, buddySystemPrompt, buddyUserScope, getScopedBuddyHistory, publicBuddyHistory } from './buddy-chat'

export default new Action({
  name: 'BuddyChatAction',
  description: 'Answers a framework question with the configured AI provider without modifying files.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const message = String(request.get('message') || '').trim()
    if (message.length < 3)
      return response.json({ message: 'Question must be at least 3 characters.' }, 422)
    if (message.length > 4_000)
      return response.json({ message: 'Question must be 4,000 characters or fewer.' }, 422)

    const aiConfig = (config.ai || {}) as ConfiguredAIOptions
    const { provider, configured, problem } = buddyProviderStatus(aiConfig)
    if (!provider || !configured)
      return response.json({ message: problem }, 503)

    try {
      const scope = await buddyUserScope(request)
      const history = publicBuddyHistory(getScopedBuddyHistory(scope, buddyState.getState().conversationHistory), 20)
      const result = await createAIClient(aiConfig, provider).generate(
        [...history, { role: 'user', content: message }],
        {
          system: buddySystemPrompt(),
          maxTokens: 1_200,
          temperature: 0.2,
        },
      )

      appendScopedBuddyHistory(scope, { role: 'user', content: message }, msg => buddyState.addToHistory(msg))
      appendScopedBuddyHistory(scope, { role: 'assistant', content: result.content }, msg => buddyState.addToHistory(msg))

      return {
        content: result.content,
        provider,
        model: result.model,
        usage: result.usage || null,
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Buddy could not answer the question.', 'BuddyChatAction', 502)
    }
  },
})
