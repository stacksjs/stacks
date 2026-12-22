// noinspection ES6PreferShortImport: IntelliJ IDE hint to avoid warning to use `~/contributors`, will fail on build if changed

/* Texts */
// export const stacksName = 'Stacks'
// export const stacksShortName = 'Stacks'
// export const stacksDescription = 'Rapid application, cloud & library development framework'

/* CDN fonts and styles */
export const googleapis = 'https://fonts.googleapis.com'
export const gstatic = 'https://fonts.gstatic.com'
export const font: string = `${googleapis}/css2?family=Readex+Pro:wght@200;400;600&display=swap`

/* BunPress head */
export const ogUrl = 'https://stacksjs.com/'
export const ogImage: string = `${ogUrl}og.png`

/* GitHub and social links */
export const github = 'https://github.com/stacksjs/stacks'
export const releases = 'https://github.com/stacksjs/stacks/releases'
export const contributing = 'https://github.com/stacksjs/stacks/blob/main/CONTRIBUTING.md'
export const discord = 'https://chat.stacksjs.com'
export const twitter = 'https://twitter.com/stacksjs'

/* Avatar/Image/Sponsors servers */
export const preconnectLinks: string[] = [googleapis, gstatic]
export const preconnectHomeLinks: string[] = [googleapis, gstatic]

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/* PWA runtime caching urlPattern regular expressions */
export const pwaFontsRegex: RegExp = new RegExp(`^${escapeRegex(googleapis)}/.*`, 'i')
export const pwaFontStylesRegex: RegExp = new RegExp(`^${escapeRegex(gstatic)}/.*`, 'i')
export const githubusercontentRegex: RegExp = /^https:\/\/((i\.ibb\.co)|((raw|user-images)\.githubusercontent\.com))\/.*/i
