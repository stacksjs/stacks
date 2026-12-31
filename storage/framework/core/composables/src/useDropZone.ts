import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseDropZoneReturn {
  isOverDropZone: Ref<boolean>
  files: Ref<File[] | null>
}

/**
 * Drop zone for drag and drop files.
 * Tracks when files are dragged over the target element and captures dropped files.
 *
 * @param target - The drop zone element (raw element, Ref, or getter)
 * @param onDrop - Optional callback called when files are dropped
 * @returns Reactive isOverDropZone state and dropped files
 */
export function useDropZone(
  target: ElementTarget<HTMLElement>,
  onDrop?: (files: File[] | null) => void,
): UseDropZoneReturn {
  const isOverDropZone = ref(false)
  const files = ref<File[] | null>(null)

  if (typeof window !== 'undefined') {
    watchElementTarget(target, (el) => {
      let dragCounter = 0

      const onDragEnter = (event: DragEvent): void => {
        event.preventDefault()
        dragCounter++
        isOverDropZone.value = true
      }

      const onDragOver = (event: DragEvent): void => {
        event.preventDefault()
        isOverDropZone.value = true
      }

      const onDragLeave = (event: DragEvent): void => {
        event.preventDefault()
        dragCounter--

        if (dragCounter <= 0) {
          dragCounter = 0
          isOverDropZone.value = false
        }
      }

      const onDropHandler = (event: DragEvent): void => {
        event.preventDefault()
        dragCounter = 0
        isOverDropZone.value = false

        const droppedFiles = event.dataTransfer?.files
        if (droppedFiles && droppedFiles.length > 0)
          files.value = Array.from(droppedFiles)
        else
          files.value = null

        if (onDrop)
          onDrop(files.value)
      }

      el.addEventListener('dragenter', onDragEnter)
      el.addEventListener('dragover', onDragOver)
      el.addEventListener('dragleave', onDragLeave)
      el.addEventListener('drop', onDropHandler)

      return () => {
        el.removeEventListener('dragenter', onDragEnter)
        el.removeEventListener('dragover', onDragOver)
        el.removeEventListener('dragleave', onDragLeave)
        el.removeEventListener('drop', onDropHandler)
        dragCounter = 0
        isOverDropZone.value = false
      }
    })
  }

  return { isOverDropZone, files }
}
