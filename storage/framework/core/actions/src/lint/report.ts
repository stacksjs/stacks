import type { LintRunResult } from 'pickier'
import { relative } from 'node:path'

type LintIssue = LintRunResult['issues'][number]

/** Warnings printed one by one before a run is summed up by rule instead. */
const LISTED_WARNINGS = 40
/** Errors are what failed the run, so they are only cut when nobody could read them all. */
const LISTED_ERRORS = 200
const LISTED_RULES = 15

/**
 * The lint result for a reader that is not a terminal: a coding agent, a CI
 * log, a pipe.
 *
 * Pickier's own report draws every finding with its source around it. That is
 * the right view for a person scrolling a terminal and 40 MB for this
 * repository, where some 50,000 formatting warnings bury the errors that
 * decide the exit code. Here an error is one line, always, and first. Warnings
 * are one line each while there are few, and counts by rule once there are many.
 */
export function compactLintReport(result: LintRunResult, cwd: string, options: { warningsFail?: boolean } = {}): string {
  const errors = result.issues.filter(issue => issue.severity === 'error')
  const warnings = result.issues.filter(issue => issue.severity !== 'error')
  const lines = errors.slice(0, LISTED_ERRORS).map(issue => describe(issue, cwd))
  if (errors.length > LISTED_ERRORS)
    lines.push(`... and ${errors.length - LISTED_ERRORS} more errors`)

  if (warnings.length <= LISTED_WARNINGS) {
    lines.push(...warnings.map(issue => describe(issue, cwd)))
  }
  else {
    lines.push(`${warnings.length} warnings${options.warningsFail ? '' : ' (they do not fail this run)'}, by rule:`)
    const rules = byRule(warnings, cwd)
    lines.push(...rules.slice(0, LISTED_RULES).map(rule => `  ${String(rule.count).padStart(6)}  ${rule.id}  (${rule.files} files, first ${rule.first})`))
    if (rules.length > LISTED_RULES)
      lines.push(`  ... and ${rules.length - LISTED_RULES} more rules`)
    lines.push('Name paths to list them (`buddy lint <paths>`), or pass --verbose for every finding with its source.')
  }

  lines.push(`Scanned ${result.coverage.scanned} files, found ${result.errors} errors and ${result.warnings} warnings.`)

  return lines.join('\n')
}

function location(issue: LintIssue, cwd: string): string {
  return `${relative(cwd, issue.filePath).split('\\').join('/')}:${issue.line}:${issue.column}`
}

function describe(issue: LintIssue, cwd: string): string {
  return `${location(issue, cwd)} ${issue.severity} ${issue.ruleId}: ${issue.message.split('\n')[0]}`
}

function byRule(issues: readonly LintIssue[], cwd: string): { id: string, count: number, files: number, first: string }[] {
  const rules = new Map<string, { count: number, files: Set<string>, first: LintIssue }>()

  for (const issue of issues) {
    const rule = rules.get(issue.ruleId)

    if (rule) {
      rule.count++
      rule.files.add(issue.filePath)
    }
    else {
      rules.set(issue.ruleId, { count: 1, files: new Set([issue.filePath]), first: issue })
    }
  }

  return [...rules]
    .map(([id, rule]) => ({ id, count: rule.count, files: rule.files.size, first: location(rule.first, cwd) }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
}
