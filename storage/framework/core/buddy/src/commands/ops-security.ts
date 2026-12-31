import type { CLI } from '@stacksjs/types'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

function resolveWithinRoot(root: string, target: string): string | null {
  const abs = resolve(root, target)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || rel.startsWith('/'))
    return null

  return abs
}

export function opsSecurity(buddy: CLI): void {
  buddy
    .command('ops:fim-audit', 'Verify File Integrity Monitor (FIM) SHA-256 baseline for critical project files')
    .option('--files <paths>', 'Comma-separated relative file paths to hash (defaults to package.json,bun.lock,config/security.ts)')
    .option('--baseline <path>', 'Path to baseline JSON manifest to compare against')
    .option('--write-baseline <path>', 'Write current SHA-256 baseline manifest to disk')
    .option('--json', 'Output JSON report', { default: false })
    .action(async (options: { files?: string, baseline?: string, writeBaseline?: string, json?: boolean }) => {
      const { buildFimBaseline, verifyFimBaseline } = await import('@stacksjs/security')
      const root = projectPath()
      const explicitFiles = Boolean(options.files)
      const relPaths = (options.files ? String(options.files).split(',') : ['package.json', 'bun.lock', 'config/security.ts', 'config/server.ts'])
        .map(s => s.trim())
        .filter(Boolean)

      const filesMap: Record<string, Buffer> = {}
      const missingFiles: string[] = []

      for (const rel of relPaths) {
        const abs = resolveWithinRoot(root, rel)

        if (!abs) {
          await log.error(`[ops:fim-audit] Refusing path outside project root: ${rel}`)
          process.exit(ExitCode.FatalError)
        }

        if (existsSync(abs)) {
          filesMap[rel] = readFileSync(abs)
        }
        else if (explicitFiles) {
          missingFiles.push(rel)
        }
      }

      if (missingFiles.length > 0) {
        const report = { ok: false, error: 'missing_files', missingFiles }

        if (options.json) {
          // eslint-disable-next-line no-console
          console.log(JSON.stringify(report, null, 2))
        }
        else {
          await log.error(`[ops:fim-audit] Missing explicitly requested file(s): ${missingFiles.join(', ')}`)
        }

        process.exit(ExitCode.FatalError)
      }

      const current = buildFimBaseline(filesMap)

      if (options.writeBaseline) {
        const writeAbs = resolveWithinRoot(root, String(options.writeBaseline))

        if (!writeAbs) {
          await log.error(`[ops:fim-audit] Refusing --write-baseline outside project root`)
          process.exit(ExitCode.FatalError)
        }

        writeFileSync(writeAbs, JSON.stringify(current, null, 2), 'utf8')
      }

      let report: unknown = { ok: true, filesChecked: current.fileCount, baseline: current }
      let failed = false

      if (options.baseline) {
        const baselinePath = resolveWithinRoot(root, String(options.baseline))

        if (!baselinePath || !existsSync(baselinePath)) {
          await log.error(`[ops:fim-audit] Baseline manifest not found: ${options.baseline}`)
          process.exit(ExitCode.FatalError)
        }

        const expected = JSON.parse(readFileSync(baselinePath, 'utf8')) as ReturnType<typeof buildFimBaseline>
        const diff = verifyFimBaseline(expected, filesMap)
        failed = !diff.intact
        report = { ok: diff.intact, ...diff }
      }

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(report, null, 2))
      }
      else {
        await log.info(`[ops:fim-audit] Checked ${current.fileCount} file(s); status=${failed ? 'DRIFT' : 'OK'}`)
      }

      process.exit(failed ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('ops:sbom-export', 'Generate a CycloneDX 1.5 Software Bill of Materials (SBOM) from package.json')
    .option('--out <path>', 'Optional file path to write CycloneDX JSON')
    .action(async (options: { out?: string }) => {
      const { buildCycloneDxSbom } = await import('@stacksjs/security')
      const root = projectPath()
      const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
        name?: string
        version?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const sbom = buildCycloneDxSbom({
        name: pkg.name ?? 'stacks-app',
        version: pkg.version ?? '0.0.0',
        dependencies: pkg.dependencies,
        devDependencies: pkg.devDependencies,
      }, { includeDev: true })
      const json = JSON.stringify(sbom, null, 2)

      if (options.out) {
        const outAbs = resolveWithinRoot(root, String(options.out))

        if (!outAbs) {
          await log.error('[ops:sbom-export] Refusing --out outside project root')
          process.exit(ExitCode.FatalError)
        }

        writeFileSync(outAbs, json, 'utf8')
        await log.info(`[ops:sbom-export] Wrote CycloneDX 1.5 SBOM (${sbom.components.length} components) to ${options.out}`)
      }
      else {
        // eslint-disable-next-line no-console
        console.log(json)
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('ops:deps-audit', 'Audit package.json dependencies against Stacks dependency supply-chain policy')
    .option('--json', 'Output JSON report', { default: false })
    .action(async (options: { json?: boolean }) => {
      const { auditDependencyPolicy } = await import('@stacksjs/security')
      const root = projectPath()
      const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const deps: Record<string, string> = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
      const result = auditDependencyPolicy(deps)

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(result, null, 2))
      }
      else {
        await log.info(`[ops:deps-audit] Evaluated ${result.checkedCount} dependencies; compliant=${result.compliant}, violations=${result.violations.length}`)
      }

      process.exit(result.compliant ? ExitCode.Success : ExitCode.FatalError)
    })

  buddy
    .command('ops:sunset-audit', 'Inspect RFC 8594 API/policy deprecation sunset windows')
    .option('--policy <path>', 'JSON file containing an array of { id, deprecateAtIso, sunsetAtIso } entries')
    .option('--json', 'Output JSON report', { default: false })
    .action(async (options: { policy?: string, json?: boolean }) => {
      const { evaluatePolicySunset } = await import('@stacksjs/security')
      const root = projectPath()
      let entries: Array<{ id?: string, policyId?: string, title?: string, deprecateAtIso?: string, deprecationAt?: string, sunsetAtIso?: string, sunsetAt?: string }> = []

      if (options.policy) {
        const policyPath = resolveWithinRoot(root, String(options.policy))

        if (!policyPath || !existsSync(policyPath)) {
          await log.error(`[ops:sunset-audit] Policy file not found: ${options.policy}`)
          process.exit(ExitCode.FatalError)
        }

        entries = JSON.parse(readFileSync(policyPath, 'utf8')) as typeof entries
      }

      const nowMs = Date.now()
      const results = entries.map((e) => {
        const policyId = e.policyId ?? e.id ?? 'unnamed-policy'
        return evaluatePolicySunset({
          policyId,
          title: e.title ?? policyId,
          deprecationAt: e.deprecationAt ?? e.deprecateAtIso,
          sunsetAt: e.sunsetAt ?? e.sunsetAtIso ?? '',
        }, nowMs)
      })
      const breached = results.some(r => r.phase === 'sunset' || r.phase === 'enforce_block')

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ ok: !breached, checked: results.length, results }, null, 2))
      }
      else {
        await log.info(`[ops:sunset-audit] Checked ${results.length} sunset policy entries; breached=${breached}`)
      }

      process.exit(breached ? ExitCode.FatalError : ExitCode.Success)
    })
}
