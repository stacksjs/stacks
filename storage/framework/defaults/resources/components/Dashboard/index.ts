/**
 * Dashboard Components
 *
 * Export all custom dashboard components for easy importing.
 *
 * Usage:
 * import { StatsCard, Card, Table, ChartCard } from '@/components/Dashboard'
 */

// UI Components
export { default as ActivityTable } from './UI/ActivityTable.stx'
export { default as Avatar } from './UI/Avatar.stx'
export { default as Badge } from './UI/Badge.stx'
export { default as Button } from './UI/Button.stx'
export { default as Card } from './UI/Card.stx'
export { default as ChartCard } from './UI/ChartCard.stx'
export { default as Checkbox } from './UI/Checkbox.stx'
export { default as ConfirmDialog } from './UI/ConfirmDialog.stx'
export { default as CopyButton } from './UI/CopyButton.stx'
export { default as DashboardNavigationCards } from './UI/DashboardNavigationCards.stx'
export { default as Drawer } from './UI/Drawer.stx'
export { default as Dropdown } from './UI/Dropdown.stx'
export { default as DropdownItem } from './UI/DropdownItem.stx'
export { default as EmptyState } from './UI/EmptyState.stx'
export { default as ErrorBanner } from './UI/ErrorBanner.stx'
export { default as Input } from './UI/Input.stx'
export { default as MetricCards } from './UI/MetricCards.stx'
export { default as Modal } from './UI/Modal.stx'
export { default as PageHeader } from './UI/PageHeader.stx'
export { default as PageLayout } from './UI/PageLayout.stx'
export { default as Pagination } from './UI/Pagination.stx'
export { default as QuickLinks } from './UI/QuickLinks.stx'
export { default as SearchFilter } from './UI/SearchFilter.stx'
export { default as Select } from './UI/Select.stx'
export { default as ServiceHealth } from './UI/ServiceHealth.stx'
export { default as StatsCard } from './UI/StatsCard.stx'
export { default as Table } from './UI/Table.stx'
export { default as Tabs } from './UI/Tabs.stx'
export { default as Textarea } from './UI/Textarea.stx'
export { default as Toggle } from './UI/Toggle.stx'
export { default as WindowControls } from './UI/WindowControls.stx'

// Re-export types
export interface CardProps {
  title?: string
  subtitle?: string
  variant?: 'default' | 'elevated' | 'outline' | 'ghost' | 'vibrancy'
  padding?: 'none' | 'sm' | 'md' | 'lg' | 'xl'
  rounded?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl'
  hoverable?: boolean
  clickable?: boolean
}

export interface TableColumn {
  key: string
  label: string
  description?: string
  align?: 'left' | 'center' | 'right'
  sortable?: boolean
  sortKey?: string
  filterable?: boolean
  filterOptions?: string[]
  searchable?: boolean
  type?: 'text' | 'number' | 'currency' | 'date' | 'datetime' | 'boolean' | 'badge'
  badgeClasses?: Record<string, string>
  badgeLabels?: Record<string, string>
  badgeLabelKey?: string
  subtitleKey?: string
  emptyText?: string
  currency?: string
  currencyKey?: string
  width?: string
  class?: string
  hidden?: boolean
  slotted?: boolean
}

export interface TableRowAction {
  action: string
  label: string
  icon?: string
  class?: string
  when?: { key: string, equals: unknown }
}

export interface TableProps {
  columns: TableColumn[]
  data: Record<string, any>[]
  loading?: boolean
  selectable?: boolean
  striped?: boolean
  bordered?: boolean
  compact?: boolean
  stickyHeader?: boolean
  emptyTitle?: string
  emptyDescription?: string
  rowKey?: string
  hoverable?: boolean
  framed?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  filterable?: boolean
  paginated?: boolean
  pageSize?: number
  pageSizeOptions?: number[]
  manualSort?: boolean
  manualPagination?: boolean
  manualSearch?: boolean
  total?: number
  currentPage?: number
  columnToggle?: boolean
  exportable?: boolean
  exportFilename?: string
  stickyFirstColumn?: boolean
  rowActions?: TableRowAction[]
  actionLabelKey?: string
  busyKey?: string
  busyValue?: unknown
}

export interface StatsCardProps {
  title: string
  value: string
  subtitle?: string
  trend?: number
  trendLabel?: string
  icon?: string
  iconBg?: 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'neutral'
  loading?: boolean
}

export interface BadgeProps {
  variant?: 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info'
  size?: 'xs' | 'sm' | 'md' | 'lg'
  rounded?: 'default' | 'full'
  outline?: boolean
  dot?: boolean
}

export interface ConfirmDialogProps {
  isOpen?: boolean
  title?: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'danger' | 'warning'
  busy?: boolean
  disabled?: boolean
  warning?: string
  error?: string
}
