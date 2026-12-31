import { scopedRequestSnapshot } from '@stacksjs/config'
import { t } from '@stacksjs/i18n'
import { projectConfigHref, projectConfigSections } from './project-config-sections'
import { settingsPanes } from './settings-panes'

function translateSettingsLabel(fallback: string, key: string): string {
  const locale = scopedRequestSnapshot()?.locale
  if (!locale)
    return fallback

  try {
    const label = t(key, undefined, locale)
    return label && label !== key ? label : fallback
  }
  catch {
    return fallback
  }
}

export function resolveSettingsPaneLabels(): Record<string, string> {
  const labels: Record<string, string> = {
    '/settings': translateSettingsLabel('General', 'dashboard.settings.general'),
    '/settings/environment': translateSettingsLabel('Environment Variables', 'dashboard.settings.environmentVariables'),
    '*': translateSettingsLabel('Settings', 'dashboard.settings.title'),
  }

  for (const pane of settingsPanes) {
    if (pane.href === '/settings/environment')
      continue

    labels[pane.href] = translateSettingsLabel(pane.label, `dashboard.settings.${pane.id}`)
  }

  for (const section of projectConfigSections) {
    const href = projectConfigHref(section.id)
    if (href === '/settings')
      continue

    labels[href] = translateSettingsLabel(section.label, `dashboard.settings.config.${section.id}`)
  }

  return labels
}

export function translatedSettingsPanes() {
  return settingsPanes.map(pane => ({
    ...pane,
    label: translateSettingsLabel(pane.label, `dashboard.settings.${pane.id}`),
  }))
}
