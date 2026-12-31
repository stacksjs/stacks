import type { CLI } from '@stacksjs/types'
import { run as runAgentCounts } from './docs/agent-counts'
import { run as runArtifacts } from './docs/generated-artifacts'
import { run as runBuddyDocs } from './docs/buddy-commands'
import { run as runCapabilities } from './docs/capabilities'
import { run as runSnippets } from './docs/snippets'
import { run as runDesktopMatrix } from './docs/desktop-matrix'
import { run as runLinks } from './docs/links'
import { run as runNativeSkills } from './docs/native-skills'
import { runTool } from './run-tool'

/**
 * Application style guides and framework documentation freshness tooling.
 * The style guide commands run in any app; commands under `commands/docs/`
 * validate the framework repository's own reference artifacts.
 */
export function docs(buddy: CLI): void {
  buddy
    .command('docs:stories', 'Record browser and native user stories with video, scene screenshots and docs')
    .option('--config <path>', 'Story configuration path', { default: 'config/stories.ts' })
    .option('--out <directory>', 'Generated documentation and media directory')
    .option('--only <ids>', 'Comma-separated story ids')
    .option('--list', 'Validate and list stories without starting drivers', { default: false })
    .option('--check', 'Verify complete recordings, configuration and artifact hashes', { default: false })
    .option('--json', 'Print the story report as JSON', { default: false })
    .example('buddy docs:stories')
    .example('buddy docs:stories --only checkout-ios,checkout-android')
    .example('buddy docs:stories --check')
    .action(async (options: { config?: string, out?: string, only?: string, list?: boolean, check?: boolean, json?: boolean }) => {
      const { recordStories, storyReportFailed } = await import('@stacksjs/docs/stories')
      const only = options.only?.split(',').map(value => value.trim()).filter(Boolean)
      const report = await recordStories({ config: options.config, outDir: options.out, only, list: options.list, check: options.check, // A failure names the scene it stopped at and why, as the story page
        // does. The reason is describeStoryFailure's: a message the framework
        // built from the story's own selectors and labels, or only the kind of
        // error a scene threw, since its text can carry what the scene typed.
        onProgress: (result) => {
          if (options.json) return

          const stopped = result.scenes.find(scene => scene.status === 'failed')
          const reasons = [stopped?.error, result.error].filter(Boolean).join('; then ')
          console.log(`${result.status} ${result.id} (${result.platform})${stopped ? ` at scene ${stopped.id}` : ''}${reasons ? `: ${reasons}` : ''}`)
        },
      })
      if (options.json) console.log(JSON.stringify(report, null, 2))
      else if (options.list) for (const story of report.inventory) console.log(`${story.id} (${story.platform}): ${story.scenes.map(scene => scene.id).join(', ')}`)
      else console.log(`Story documentation: ${report.outDir}/index.md`)
      // Stories --only left out are not-run, not failed (stacksjs/stacks#3631).
      if (!options.list && storyReportFailed(report, { only, check: options.check })) process.exitCode = 1
    })

  buddy
    .command('docs:screenshots', 'Capture and verify an explicit UI inventory with Bun WebView')
    .option('--config <path>', 'Screenshot configuration path', { default: 'config/screenshots.ts' })
    .option('--out <directory>', 'Override the output directory')
    .option('--only <ids>', 'Comma-separated screen ids to capture')
    .option('--viewport <names>', 'Comma-separated configured viewport names')
    .option('--list', 'Validate screen coverage without opening a browser', { default: false })
    .option('--check', 'Verify the complete saved inventory and image hashes', { default: false })
    .option('--publish', 'Rebuild the films and docs page from the saved captures, without a browser', { default: false })
    .option('--json', 'Print the inventory, model plan and capture report as JSON', { default: false })
    .example('buddy docs:screenshots --list')
    .example('buddy docs:screenshots --only welcome,calendar --viewport mobile')
    .action(async (options: { config?: string, out?: string, only?: string, viewport?: string, list?: boolean, check?: boolean, publish?: boolean, json?: boolean }) => {
      const { captureScreenshots, publishScreenshots } = await import('@stacksjs/docs/screenshots')

      if (options.publish) {
        const published = await publishScreenshots({ config: options.config, outDir: options.out })
        if (options.json) console.log(JSON.stringify(published, null, 2))
        else console.log(`${published.films?.length ?? 0} films${published.docsPage ? ` and ${published.docsPage.path}` : ''} rebuilt from ${published.results.filter(result => result.status === 'captured').length} captures.`)
        return
      }

      const report = await captureScreenshots({ config: options.config, outDir: options.out, only: options.only?.split(',').map(value => value.trim()).filter(Boolean), viewports: options.viewport?.split(',').map(value => value.trim()).filter(Boolean), list: options.list, check: options.check, onProgress: result => { if (!options.json) console.log(`${result.status} ${result.id}/${result.profile}/${result.viewport.name}`) } })

      if (options.json) {
        console.log(JSON.stringify(report, null, 2))
        if (report.results.some(result => result.status === 'failed')) process.exitCode = 1
        return
      }

      if (options.list) for (const screen of report.inventory) console.log(`${screen.id}  ${screen.path}${screen.skip ? `  [excluded: ${screen.skip}]` : ''}`)
      if (options.list) for (const model of report.models.models) console.log(`${model.name} (${model.table || 'table inferred'}, key ${model.primaryKey}): ${model.factoryFields.length} factories, seeder count ${model.seederCount ?? 'not declared'}, parents ${model.parents.join(', ') || 'none'}, required overrides ${model.requiredWithoutFactory.join(', ') || 'none'}, sensitive fields ${model.sensitiveFields.join(', ') || 'none'}, states ${model.suggestedStates.join(', ')}`)
      if (options.list && report.models.cycles.length) console.log(`Cyclic model dependencies: ${report.models.cycles.join(', ')}`)
      if (options.list && report.models.externalParents.length) console.log(`Parent fixtures outside this model set: ${report.models.externalParents.join(', ')}`)
      const failed = report.results.filter(result => result.status === 'failed')
      for (const result of failed) console.error(`${result.id}/${result.profile}/${result.viewport.name}: ${result.error}`)
      console.log(options.list ? 'Screenshot configuration and template coverage verified.' : `${report.results.filter(result => result.status === 'captured').length} captures, ${failed.length} failed, ${report.results.filter(result => result.status === 'skipped').length} explained exclusions.`)
      if (failed.length) process.exitCode = 1
    })

  buddy
    .command('docs:style-guide', 'Generate or verify a branded application component style guide')
    .option('--config <path>', 'Style guide configuration path', { default: 'config/style-guide.ts' })
    .option('--check', 'Verify generated application style guide freshness', { default: false })
    .example('buddy docs:style-guide')
    .example('buddy docs:style-guide --check')
    .action(async (options: { config?: string, check?: boolean }) => {
      const { runStyleGuide } = await import('@stacksjs/docs/style-guide')
      const check = Boolean(options.check)
      const result = await runStyleGuide({ config: options.config, check })
      console.log(`${check ? 'Verified' : 'Generated'} style guide: ${result!.components} components, ${result!.stories} stories, ${result!.variants} variants.`)
    })

  buddy
    .command('docs:native-skills', 'Regenerate or verify native skill package coverage and driver evidence')
    .option('--check', 'Verify native skills cover current packages and driver capabilities', { default: false })
    .example('buddy docs:native-skills')
    .example('buddy docs:native-skills --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runNativeSkills, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:buddy', 'Regenerate or verify the Buddy command reference doc')
    .option('--check', 'Verify the Buddy command reference doc is current', { default: false })
    .example('buddy docs:buddy')
    .example('buddy docs:buddy --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runBuddyDocs, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:artifacts', 'Regenerate or verify the generated API artifacts (OpenAPI + types)')
    .option('--check', 'Verify the generated API artifacts are current', { default: false })
    .example('buddy docs:artifacts')
    .example('buddy docs:artifacts --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runArtifacts, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:agent-counts', 'Rewrite or verify the counts in AGENTS.md and the skills state from the tree')
    .option('--check', 'Verify the counts in AGENTS.md and the skills state are current', { default: false })
    .example('buddy docs:agent-counts')
    .example('buddy docs:agent-counts --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runAgentCounts, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:capabilities', 'Regenerate or verify the driver capability matrix in docs/features/capabilities.md')
    .option('--check', 'Verify the published capability matrix matches its registry', { default: false })
    .example('buddy docs:capabilities')
    .example('buddy docs:capabilities --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runCapabilities, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:desktop-matrix', 'Regenerate or verify the desktop support matrix in docs/packages/desktop.md')
    .option('--check', 'Verify the published desktop support matrix matches its source', { default: false })
    .example('buddy docs:desktop-matrix')
    .example('buddy docs:desktop-matrix --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runDesktopMatrix, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:snippets', 'Record or verify documented imports that fail to compile')
    .option('--check', 'Verify no new documented import fails to compile', { default: false })
    .example('buddy docs:snippets')
    .example('buddy docs:snippets --check')
    .action(async (options: { check?: boolean }) => {
      await runTool(runSnippets, options.check ? '--check' : '--write')
    })

  buddy
    .command('docs:links', 'Report or verify internal documentation links')
    .option('--check', 'Verify internal documentation links resolve', { default: false })
    .example('buddy docs:links')
    .example('buddy docs:links --check')
    .action(async (options: { check?: boolean }) => {
      if (options.check)
        await runTool(runLinks, '--check')
      else
        await runTool(runLinks)
    })
}
