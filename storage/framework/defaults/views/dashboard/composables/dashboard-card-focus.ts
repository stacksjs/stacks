/** Move focus within a card group, leaving selection to the native button. */
export function moveDashboardCardFocus(event: KeyboardEvent): void {
  const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1
    : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : 0
  if (!direction || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented)
    return

  const group = event.currentTarget as HTMLElement | null
  const selected = (event.target as HTMLElement | null)?.closest('button')
  if (!group || !selected)
    return

  const cards = Array.from(group.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const index = cards.indexOf(selected)
  if (index < 0)
    return

  event.preventDefault()
  cards[(index + direction + cards.length) % cards.length]?.focus()
}
