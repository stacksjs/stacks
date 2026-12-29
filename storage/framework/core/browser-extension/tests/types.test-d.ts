import type {
  ChromePublishType,
  ContentScriptRunAt,
  ContentScriptWorld,
  FirefoxAddonsChannel,
  GenerateManifestOptions,
  ManifestScriptFormat,
  PublishDecision,
  PublishSkipReason,
  SafariContentRightsDeclaration,
} from '../src/index'
import { generateManifest, planExtensionPublish } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _runAt: ContentScriptRunAt = 'document_start'
const _world: ContentScriptWorld = 'MAIN'
const _chromePublish: ChromePublishType = 'STAGED_PUBLISH'
const _ffChannel: FirefoxAddonsChannel = 'listed'
const _rights: SafariContentRightsDeclaration = 'DOES_NOT_USE_THIRD_PARTY_CONTENT'
const _fmt: ManifestScriptFormat = 'esm'
const _manifestOpts: GenerateManifestOptions = { version: '1.0.0', target: 'chrome', format: _fmt }

const _manifest = generateManifest({
  name: 'Demo',
  description: 'Demo extension',
  content: [{ entry: 'content.ts', matches: ['https://*/*'], runAt: _runAt, world: _world }],
}, _manifestOpts)

type _ManifestRunAt = Expect<Equal<NonNullable<typeof _manifest.content_scripts>[number]['run_at'], ContentScriptRunAt | undefined>>
type _ManifestWorld = Expect<Equal<NonNullable<typeof _manifest.content_scripts>[number]['world'], ContentScriptWorld | undefined>>

const _decisions = planExtensionPublish({ name: 'Demo', description: 'Demo' })
type _DecisionsReturn = Expect<Equal<typeof _decisions, PublishDecision[]>>

export function checkPublishDecisionDiscrimination(decision: PublishDecision): void {
  if (decision.publish) {
    type _NoReason = Expect<Equal<typeof decision.reason, undefined>>
    type _NoDetail = Expect<Equal<typeof decision.detail, undefined>>
    const _ok: [_NoReason, _NoDetail] = [true, true]
    void _ok
  }
  else {
    type _SkipReason = Expect<Equal<typeof decision.reason, PublishSkipReason>>
    type _SkipDetail = Expect<Equal<typeof decision.detail, string>>
    const _skip: [_SkipReason, _SkipDetail] = [true, true]
    void _skip
  }
}

export function checkExtensionRejections(): void {
  // @ts-expect-error invalid ContentScriptRunAt literal
  const _badRunAt: ContentScriptRunAt = 'document_complete'
  // @ts-expect-error invalid ContentScriptWorld literal
  const _badWorld: ContentScriptWorld = 'PAGE'
  // @ts-expect-error invalid ChromePublishType literal
  const _badChrome: ChromePublishType = 'IMMEDIATE'
  // @ts-expect-error invalid FirefoxAddonsChannel literal
  const _badChannel: FirefoxAddonsChannel = 'beta'
  // @ts-expect-error skipped PublishDecision requires reason and detail
  const _badSkip: PublishDecision = { target: 'chrome', publish: false }
  // @ts-expect-error published decision cannot carry a skip reason
  const _badPub: PublishDecision = { target: 'chrome', publish: true, reason: 'not-configured' }
  void [_badRunAt, _badWorld, _badChrome, _badChannel, _badSkip, _badPub]
}

void [_chromePublish, _ffChannel, _rights]

type _Checks = [_ManifestRunAt, _ManifestWorld, _DecisionsReturn]
export type { _Checks }
