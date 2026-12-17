import process from 'node:process'
import { log } from '@stacksjs/cli'
import { projectPath, storagePath } from '@stacksjs/path'
import { buildNativeApplication, formatNativeBuildSummary, parseNativeBuildTargets } from './native-app'

process.exitCode = 1

const rawTargets = process.env.STACKS_NATIVE_TARGETS
const targets = rawTargets ? parseNativeBuildTargets(rawTargets) : undefined
const verifyOffline = process.env.STACKS_NATIVE_VERIFY_OFFLINE !== '0'
const requireNoWebView = process.env.STACKS_NATIVE_ALLOW_WEBVIEW !== '1'
const receiptPath = process.env.STACKS_NATIVE_RECEIPT_PATH || storagePath('framework/native-build-receipt.json')
const compileAndroid = process.env.STACKS_ANDROID_SKIP_GRADLE !== '1'
const generateIosProject = process.env.STACKS_IOS_SKIP_XCODEGEN !== '1'
const jsonOutput = process.env.STACKS_NATIVE_JSON === '1'

const receipt = await buildNativeApplication({
  root: projectPath(),
  targets,
  verifyOffline,
  requireNoWebView,
  receiptPath,
  compileAndroid,
  generateIosProject,
})

if (jsonOutput)
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
else
  await log.info(formatNativeBuildSummary(receipt))

if (receipt.status !== 'succeeded') {
  await log.error(receipt.error ?? 'Native application build failed')
  await log.flush()
  process.exitCode = 1
}
else {
  await log.success(`Native build receipt written to ${receiptPath}`)
  await log.flush()
  process.exitCode = 0
}
