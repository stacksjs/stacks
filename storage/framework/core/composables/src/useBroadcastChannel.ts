import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface UseBroadcastChannelReturn<T = unknown, TPost = T> {
  isSupported: Ref<boolean>
  channel: Ref<BroadcastChannel | undefined>
  data: Ref<T | null>
  error: Ref<MessageEvent | null>
  post: (data: TPost) => void
  close: () => void
  isClosed: Ref<boolean>
}

/**
 * Reactive BroadcastChannel API for cross-tab communication.
 */
export function useBroadcastChannel<T = unknown, TPost = T>(name: string): UseBroadcastChannelReturn<T, TPost> {
  const isSupported = ref(typeof BroadcastChannel !== 'undefined')
  const channel = ref<BroadcastChannel | undefined>(undefined)
  const data = ref<T | null>(null)
  const error = ref<MessageEvent | null>(null)
  const isClosed = ref(false)

  if (isSupported.value) {
    const bc = new BroadcastChannel(name)
    channel.value = bc

    bc.onmessage = (e: MessageEvent) => {
      data.value = e.data as T
    }

    bc.onmessageerror = (e: MessageEvent) => {
      error.value = e
    }

    try {
      onUnmounted(() => {
        bc.close()
        isClosed.value = true
      })
    }
    catch {
      // Not in a component context
    }
  }

  function post(message: TPost): void {
    if (channel.value && !isClosed.value)
      channel.value.postMessage(message)
  }

  function close(): void {
    if (channel.value && !isClosed.value) {
      channel.value.close()
      isClosed.value = true
    }
  }

  return { isSupported, channel, data, error, post, close, isClosed }
}
