import type { LogsmithOptions } from '@stacksjs/logsmith'

export default {
  repo: 'https://github.com/stacksjs/stacks',

  // One linked name for people whose commits carry several. Names only: this file
  // is public, and `resolveAuthors` asks GitHub about everyone who is not listed.
  authors: [
    { name: 'Chris Breuer', github: 'chrisbbreuer', aliases: ['Chris'] },
    { name: 'Glenn Michael Torregosa', github: 'glennmichael123', aliases: ['glennmichael123'] },
  ],
  github: { resolveAuthors: true },
} satisfies LogsmithOptions
