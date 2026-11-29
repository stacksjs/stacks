import type { Collector } from '../collectors'
import type { MessageEntry } from '../types'

export const messagesCollector: Collector = {
  name: 'messages',
  label: 'Messages',
  collect(collection) {
    const messages = collection.list<MessageEntry>('messages')
    return messages.length > 0 ? messages : undefined
  },
}
