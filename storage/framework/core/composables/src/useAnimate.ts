import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseAnimateReturn {
  isSupported: Ref<boolean>
  animate: Ref<Animation | undefined>
  play: () => void
  pause: () => void
  reverse: () => void
  finish: () => void
  cancel: () => void
  pending: Ref<boolean>
  playState: Ref<AnimationPlayState>
  currentTime: Ref<number | null>
}

/**
 * Reactive Web Animations API.
 */
export function useAnimate(
  target: ElementTarget<HTMLElement>,
  keyframes: Keyframe[] | PropertyIndexedKeyframes,
  options?: number | KeyframeAnimationOptions,
): UseAnimateReturn {
  const isSupported = ref(typeof HTMLElement !== 'undefined' && 'animate' in HTMLElement.prototype)
  const animate = ref<Animation | undefined>(undefined)
  const pending = ref(false)
  const playState = ref<AnimationPlayState>('idle') as Ref<AnimationPlayState>
  const currentTime = ref<number | null>(null) as Ref<number | null>

  function syncState(): void {
    if (animate.value) {
      pending.value = animate.value.pending
      playState.value = animate.value.playState
      currentTime.value = animate.value.currentTime as number | null
    }
    else {
      pending.value = false
      playState.value = 'idle'
      currentTime.value = null
    }
  }

  watchElementTarget(
    target,
    (el) => {
      if (!isSupported.value || typeof el.animate !== 'function')
        return

      const anim = el.animate(keyframes, options)
      animate.value = anim
      anim.addEventListener?.('finish', syncState)
      anim.addEventListener?.('cancel', syncState)
      syncState()

      return () => {
        anim.removeEventListener?.('finish', syncState)
        anim.removeEventListener?.('cancel', syncState)
        anim.cancel?.()
        const current = animate.value as (Animation & { __v_raw?: Animation }) | undefined

        if (current === anim || current?.__v_raw === anim) {
          animate.value = undefined
          syncState()
        }
      }
    },
    {
      onNull: () => {
        animate.value = undefined
        syncState()
      },
    },
  )

  function play(): void { animate.value?.play(); syncState() }
  function pause(): void { animate.value?.pause(); syncState() }
  function reverse(): void { animate.value?.reverse(); syncState() }
  function finish(): void { animate.value?.finish(); syncState() }
  function cancel(): void { animate.value?.cancel(); syncState() }

  return { isSupported, animate, play, pause, reverse, finish, cancel, pending, playState, currentTime }
}
