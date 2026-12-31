import type { Ref } from '@stacksjs/stx'
import { ref, watch } from '@stacksjs/stx'
import type { MaybeRef } from './_shared'
import { unref } from './_shared'

export interface UseVirtualListOptions {
  /** Height of each item in pixels */
  itemHeight: number
  /** Number of items to overscan above and below the visible area. Default: 5 */
  overscan?: number
}

export interface UseVirtualListItem<T> {
  data: T
  index: number
}

export interface UseVirtualListReturn<T> {
  list: Ref<UseVirtualListItem<T>[]>
  containerProps: {
    onScroll: (e: Event) => void
    style: { overflow: string, position: string }
  }
  wrapperProps: Ref<{ style: { width: string, height: string, marginTop: string } }>
  scrollTo: (index: number) => void
}

/**
 * Virtual list for efficiently rendering large lists.
 */
export function useVirtualList<T>(
  source: MaybeRef<T[]>,
  options: UseVirtualListOptions,
): UseVirtualListReturn<T> {
  const { itemHeight, overscan = 5 } = options
  if (!Number.isFinite(itemHeight) || itemHeight <= 0)
    throw new RangeError(`useVirtualList requires a positive finite itemHeight, got ${itemHeight}`)

  const safeOverscan = Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : 5

  const list = ref<UseVirtualListItem<T>[]>([]) as Ref<UseVirtualListItem<T>[]>
  const containerHeight = ref(0)
  const scrollTop = ref(0)
  const wrapperProps = ref({
    style: { width: '100%', height: '0px', marginTop: '0px' },
  })

  function getItems(): T[] {
    return unref(source) as T[]
  }

  function update(): void {
    const items = getItems()
    const totalHeight = items.length * itemHeight
    const startIndex = Math.max(0, Math.min(items.length, Math.floor(Math.max(0, scrollTop.value) / itemHeight) - safeOverscan))
    const endIndex = Math.min(
      items.length,
      Math.ceil((Math.max(0, scrollTop.value) + Math.max(0, containerHeight.value)) / itemHeight) + safeOverscan,
    )

    const visibleItems: UseVirtualListItem<T>[] = []

    for (let i = startIndex; i < endIndex; i++) {
      const data = items[i]
      if (data === undefined && !(i in items)) continue

      visibleItems.push({ data: data as T, index: i })
    }

    list.value = visibleItems
    wrapperProps.value = {
      style: {
        width: '100%',
        height: `${Math.max(0, totalHeight - startIndex * itemHeight)}px`,
        marginTop: `${startIndex * itemHeight}px`,
      },
    }
  }

  const onScroll = (e: Event): void => {
    const target = e.target as HTMLElement
    scrollTop.value = target.scrollTop
    containerHeight.value = target.clientHeight
    update()
  }

  // Initialize
  update()

  if (typeof source === 'object' && source && 'value' in source && 'subscribe' in source) {
    watch(source as Ref<T[]>, () => update())
  }

  function scrollTo(index: number): void {
    if (!Number.isFinite(index))
      return

    const maxIndex = Math.max(0, getItems().length - 1)
    const clamped = Math.max(0, Math.min(maxIndex, Math.floor(index)))
    scrollTop.value = clamped * itemHeight
    update()
  }

  return {
    list,
    containerProps: {
      onScroll,
      style: { overflow: 'auto', position: 'relative' },
    },
    wrapperProps,
    scrollTo,
  }
}
