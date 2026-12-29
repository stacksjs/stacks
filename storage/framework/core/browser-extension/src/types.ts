/**
 * Config-driven MV3 browser-extension types.
 *
 * A consuming app declares one `ExtensionConfig` (typically in
 * `config/extension.ts` via `defineExtension`) and the framework derives the
 * manifest, build graph, and packaging from it — no hand-written manifest.json
 * or per-project build script.
 */

/** The browsers an extension ships to through a store. */
export type ExtensionTarget = 'chrome' | 'firefox' | 'safari'
/**
 * Everything `buddy extension:build` can produce: the store targets, plus
 * `webkit` - the extension's rules and content scripts as WebKit
 * content-blocker lists and `WKUserScript`s, for apps that embed WKWebView.
 */
export type BuildTarget = ExtensionTarget | 'webkit'
export type SafariPlatform = 'macos' | 'ios'

export type ContentScriptRunAt = 'document_start' | 'document_end' | 'document_idle'

export type ContentScriptWorld = 'ISOLATED' | 'MAIN'

export type ChromePublishType = 'DEFAULT_PUBLISH' | 'STAGED_PUBLISH'

export type FirefoxAddonsChannel = 'listed' | 'unlisted'

export type SafariContentRightsDeclaration = 'DOES_NOT_USE_THIRD_PARTY_CONTENT' | 'USES_THIRD_PARTY_CONTENT'

/** A content script mapped into the manifest's `content_scripts`. */
export interface ContentScript {
  /** Source entrypoint, bundled to an IIFE classic script. */
  entry: string
  /** Output filename (defaults to the entry basename with `.js`). */
  out?: string
  /** URL match patterns. */
  matches: string[]
  /** @default 'document_idle' */
  runAt?: ContentScriptRunAt
  /** `'MAIN'` runs in the page's own JS context (needed to patch page globals). */
  world?: ContentScriptWorld
  allFrames?: boolean
  matchAboutBlank?: boolean
  excludeMatches?: string[]
}

/**
 * A declarativeNetRequest static ruleset. Either point `path` at a pre-built
 * JSON file, or give `source` — a module whose default export is a function (or
 * value) producing the rules array, which the build compiles to
 * `rules/<id>.json`.
 */
export interface RuleResource {
  id: string
  /** Path (relative to outdir) the manifest references. @default `rules/<id>.json` */
  path?: string
  enabled?: boolean
  /** Module whose default export builds the rules array (compiled at build). */
  source?: string
}

/** An extension page: an stx template + an optional companion script. */
export interface ExtensionPage {
  /** stx template, bundled to `<name>.html`. */
  template: string
  /** Companion script (`.ts`) bundled to `<name>.js` and referenced by the page. */
  script?: string
}

/** stx pages bundled to HTML (popup, options, …). A bare string = template only. */
export interface ExtensionPages {
  popup?: string | ExtensionPage
  options?: string | ExtensionPage
  /** Extra `<name, page>` pages bundled to `<name>.html` (+ `<name>.js`). */
  extra?: Record<string, string | ExtensionPage>
}

/** Overrides merged verbatim into the generated manifest, per target. */
export interface ManifestOverrides {
  permissions?: string[]
  hostPermissions?: string[]
  optionalPermissions?: string[]
  minimumChromeVersion?: string
  /** Firefox `browser_specific_settings.gecko.strict_min_version`. @default '142.0' */
  firefoxMinVersion?: string
  /**
   * Safari `browser_specific_settings.safari.strict_min_version`.
   * @default '18.4' (first Safari with MAIN-world content scripts + match_about_blank)
   */
  safariMinVersion?: string
  contentSecurityPolicy?: string
  webAccessibleResources?: Array<{ resources: string[], matches: string[] }>
  /** Anything else spread into the manifest as-is. */
  extra?: Record<string, unknown>
}

/** A module whose default export (or sole exported function/value) produces rules. */
export interface WebKitRuleSource {
  /** List id, and the group name in the WebKit manifest. */
  id: string
  /** Module path, relative to the project root; `path#name` reads that export. */
  source: string
  /** Whether the extension applies this source by default. @default true */
  enabled?: boolean
}

/** The `webkit` build target: `dist-webkit/` for apps that embed WKWebView. */
export interface WebKitOptions {
  /**
   * Rules per compiled list. WebKit refuses lists over 150,000 rules; smaller
   * lists compile faster.
   * @default 50000
   */
  maxRulesPerList?: number
  /**
   * DNR rules the extension adds at runtime with `updateDynamicRules`, built
   * here from their defaults (each module returns a DNR rule array). The
   * static `rules` rulesets are always included.
   */
  dynamicRules?: WebKitRuleSource[]
  /**
   * Cosmetic hiding: each module returns `WebKitCosmeticRule[]`
   * (`{ selector, domains?, excludedDomains? }`), emitted as
   * `css-display-none` lists. DNR itself has no cosmetic rules.
   */
  cosmetic?: WebKitRuleSource[]
  /** Selectors joined into one `css-display-none` rule. @default 100 */
  selectorsPerRule?: number
  /**
   * The `window.webkit.messageHandlers` name isolated-world scripts message
   * for `chrome.runtime` and `chrome.storage`.
   * @default the extension name as a slug, e.g. `very-good-adblock`
   */
  messageHandler?: string
  /** Content scripts to leave out, by output name without `.js` (e.g. `content`). */
  excludeScripts?: string[]
}

/** Context passed to build hooks. */
export interface BuildContext {
  config: ExtensionConfig
  target: BuildTarget
  /** Absolute output directory. */
  outdir: string
  version: string
  cwd: string
}

export interface ChromeWebStoreConfig {
  /** Publisher identifier from the Chrome Web Store Developer Dashboard. */
  publisherId: string
  /** Existing Chrome Web Store item/extension identifier. */
  itemId: string
  /** Publish immediately after approval or leave staged. @default DEFAULT_PUBLISH */
  publishType?: ChromePublishType
  /** Initial percentage rollout. @default the dashboard's current setting */
  deployPercentage?: number
  /** Request expedited review for an eligible DNR-only update. @default false */
  skipReview?: boolean
}

export interface FirefoxAddonsConfig {
  /** AMO publication channel. @default listed */
  channel?: FirefoxAddonsChannel
  /** SPDX-style AMO license slug used for a new listing, for example MIT. */
  license?: string
  /** AMO Firefox category slugs used for a new listing. */
  categories?: string[]
  /** Localized listing homepage. */
  homepage?: string
  /** Localized support email. */
  supportEmail?: string
  /** Whether the extension requires payment. @default false */
  requiresPayment?: boolean
  /** Directory for signed XPI and submission artifacts. @default web-ext-artifacts */
  artifactsDir?: string
  /**
   * Listing screenshots, in the order they should appear.
   *
   * AMO is the one store of the three whose API will take these — Apple's does
   * too, Chrome's does not — so a listing that is otherwise generated ends up
   * showing whatever someone dragged into the Developer Hub once. Declared
   * here, they are synchronized with the add-on on publish.
   */
  screenshots?: string[]
  /** Caption shown under each screenshot, matched by index. */
  screenshotCaptions?: string[]
}

export type SafariScreenshotDisplayType = 'APP_DESKTOP' | 'APP_IPHONE_67' | 'APP_IPAD_PRO_3GEN_129'
export type SafariAppStoreReleaseType = 'MANUAL' | 'AFTER_APPROVAL' | 'SCHEDULED'
export type SafariAgeRatingFrequency = 'NONE' | 'INFREQUENT_OR_MILD' | 'FREQUENT_OR_INTENSE'

export interface SafariAppStoreReviewContact {
  firstName: string
  lastName: string
  phone: string
  email: string
  /** Instructions that help App Review find and exercise the extension. */
  notes?: string
}

/** App Store age-rating answers. Omitted answers default to no content. */
export interface SafariAppStoreAgeRating {
  advertising?: boolean
  alcoholTobaccoOrDrugUseOrReferences?: SafariAgeRatingFrequency
  contests?: SafariAgeRatingFrequency
  gambling?: boolean
  gamblingSimulated?: SafariAgeRatingFrequency
  gunsOrOtherWeapons?: SafariAgeRatingFrequency
  healthOrWellnessTopics?: boolean
  lootBox?: boolean
  medicalOrTreatmentInformation?: SafariAgeRatingFrequency
  messagingAndChat?: boolean
  parentalControls?: boolean
  profanityOrCrudeHumor?: SafariAgeRatingFrequency
  ageAssurance?: boolean
  sexualContentGraphicAndNudity?: SafariAgeRatingFrequency
  sexualContentOrNudity?: SafariAgeRatingFrequency
  socialMedia?: boolean
  socialMediaAgeRestricted?: boolean
  horrorOrFearThemes?: SafariAgeRatingFrequency
  matureOrSuggestiveThemes?: SafariAgeRatingFrequency
  unrestrictedWebAccess?: boolean
  userGeneratedContent?: boolean
  violenceCartoonOrFantasy?: SafariAgeRatingFrequency
  violenceRealisticProlongedGraphicOrSadistic?: SafariAgeRatingFrequency
  violenceRealistic?: SafariAgeRatingFrequency
}

/** Metadata and assets managed through the official App Store Connect API. */
export interface SafariAppStoreConfig {
  /** Metadata locale. @default the app's primary locale */
  locale?: string
  subtitle: string
  privacyPolicyUrl: string
  description: string
  keywords: string
  supportUrl: string
  marketingUrl?: string
  promotionalText?: string
  whatsNew?: string
  copyright: string
  /** App Store category identifier, for example UTILITIES. */
  primaryCategory: string
  /** Whether the app displays or accesses third-party content. */
  contentRightsDeclaration: SafariContentRightsDeclaration
  /** Customer price in the base territory. Use '0' for a free app. */
  price: string
  /** ISO 3166-1 alpha-3 base territory. @default USA */
  baseTerritory?: string
  /** Automatically release once App Review approves the version. @default AFTER_APPROVAL */
  releaseType?: SafariAppStoreReleaseType
  /** Make the app available in every current and future territory. @default true */
  availableInNewTerritories?: boolean
  /** Declare that the app does not use the advertising identifier. @default false */
  usesIdfa?: boolean
  /** Export-compliance answer applied to uploaded builds. @default false */
  usesNonExemptEncryption?: boolean
  ageRating?: SafariAppStoreAgeRating
  reviewContact: SafariAppStoreReviewContact
  /** Screenshot files keyed by Apple's display type. Paths are relative to the project root. */
  screenshots: Partial<Record<SafariScreenshotDisplayType, string[]>>
  /** Submit complete versions to App Review after upload. @default false */
  submitForReview?: boolean
}

export interface ExtensionConfig {
  /** Display name (`manifest.name`). */
  name: string
  description: string
  /** Firefox add-on id (`browser_specific_settings.gecko.id`). Required to ship on Firefox. */
  geckoId?: string
  /** Chrome Web Store API v2 publication settings. */
  chromeWebStore?: ChromeWebStoreConfig
  /** Mozilla Add-ons (AMO) v5 publication settings. */
  firefoxAddons?: FirefoxAddonsConfig
  /**
   * Base bundle identifier of the Safari container app
   * (`extension:safari:init`); the appex uses `<safariBundleId>.Extension`.
   */
  safariBundleId?: string
  /** Apple Developer team used to sign and publish the Safari container app. */
  safariTeamId?: string
  /** Apple platforms packaged for Safari. iOS also covers iPadOS. @default ['macos'] */
  safariPlatforms?: SafariPlatform[]
  /** macOS App Store category UTI, for example public.app-category.utilities. */
  safariAppCategory?: string
  /** App Store listing metadata, screenshots, compliance, and review automation. */
  safariAppStore?: SafariAppStoreConfig
  /**
   * Build-output files to keep out of the Safari appex Resources when syncing
   * (e.g. marketing-site pages that are built into dist but are not part of
   * the extension). Paths relative to the outdir.
   */
  safariExclude?: string[]
  /** Targets to build. @default ['chrome', 'firefox'] */
  targets?: BuildTarget[]
  /** The `webkit` target's options (`buddy extension:build --target webkit`). */
  webkit?: WebKitOptions

  /** Background service worker / event page entry. */
  background?: string
  /** Content scripts. */
  content?: ContentScript[]
  /** stx pages (popup/options/extra). */
  pages?: ExtensionPages
  /** `<size, path>` icons (paths relative to outdir, sourced from `public`). */
  icons?: Record<number, string>
  /** Neutral browser-toolbar icons (`action.default_icon`), separate from store/app branding. */
  actionIcons?: Record<number, string>
  /** Directory of static assets copied verbatim into the build (icons, stubs, …). */
  public?: string
  /** Extra `<destInOutdir, srcPath>` files copied into the build (e.g. shared CSS). */
  assets?: Record<string, string>
  /** declarativeNetRequest static rulesets. */
  rules?: RuleResource[]

  manifest?: ManifestOverrides

  /** Per-target output dir. @default chrome→`dist`, firefox→`dist-firefox`, safari→`dist-safari`, webkit→`dist-webkit` */
  outdir?: Partial<Record<BuildTarget, string>> | string

  /** Hooks for app-specific post-processing the generic build can't express. */
  hooks?: {
    /** Runs after everything is built + written (before packaging). */
    postBuild?: (ctx: BuildContext) => void | Promise<void>
  }
}

export interface BuildOptions {
  /** Which target to build. @default 'chrome' */
  target?: BuildTarget
  /** Extension version (usually the app's package.json version). */
  version: string
  /** Override the config's outdir. */
  outdir?: string
  /** Minify bundled scripts. @default true */
  minify?: boolean
  /** Project root the config paths are resolved against. @default process.cwd() */
  cwd?: string
}
