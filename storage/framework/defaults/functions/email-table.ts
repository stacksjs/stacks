/**
 * Outlook's Word renderer needs HTML spacing and alignment attributes
 * alongside inline CSS. Keep these fragments static, even for a prop-driven
 * alignment, because email templates insert them as unescaped markup.
 */
export const emailTableAttributes = 'role="presentation" cellpadding="0" cellspacing="0"'

export function emailCellAlignment(align: string): string {
  if (align === 'left')
    return 'align="left"'

  if (align === 'right')
    return 'align="right"'

  return 'align="center"'
}
