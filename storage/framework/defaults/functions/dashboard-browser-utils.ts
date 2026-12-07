/**
 * Client-side helpers shared by dashboard UI primitives (lazy CSV download
 * with formula-injection neutralization, clipboard copying).
 */

const CSV_FORMULA_PREFIX = /^(?:[\s\0]*[=+\-@]|[\t\r])/

export function escapeDashboardCsvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (CSV_FORMULA_PREFIX.test(text))
    text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function triggerCsvBlobDownload(lines: string[], filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined')
    return
  const blob = new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' })
  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text)
    return false
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    }
    catch {
      // Fall through to legacy selection copy for non-HTTPS local origins.
    }
  }
  if (typeof document === 'undefined')
    return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  }
  catch {
    copied = false
  }
  textarea.remove()
  return copied
}
