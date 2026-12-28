---
title: An Admin Panel for Your Client
description: Reduce the dashboard to the pages one business needs, give it their name and colors, and publish it with buddy deploy.
---

# An admin panel for your client

The dashboard has a page for every part of the framework. A small business needs three or four of them. List those pages in `config/dashboard.ts`, add the business's name, logo and colors, and `buddy deploy` publishes the result at an address of its own.

```ts
import type { DashboardConfig } from '@stacksjs/types'

export default {
  enabled: true,

  pages: [
    '/models/inquiry',
    { href: '/content/blog', label: 'Articles', icon: 'i-hugeicons-quill-write-02' },
    { href: '/data/subscribers', label: 'Mailing list' },
  ],

  brand: {
    name: 'Acme Law',
    logo: '/images/acme-dark.svg',
    logoDark: '/images/acme-light.svg',
  },

  deploy: {
    domain: 'admin.acme.com',
    port: 3489,
    apiPort: 3490,
  },
} satisfies DashboardConfig
```

## Choose the pages

`pages` is the whole panel, in sidebar order. Beside the pages you list, a visitor gets a home page and their own account and appearance settings. Every other built-in page answers as if it did not exist, and the model API answers for the listed models only.

An entry is a path, or an object with a path and any of these:

| Field | What it does |
| --- | --- |
| `href` | The page's path. `/models/inquiry` is the list of an app's `Inquiry` model. |
| `label` | What the sidebar and the home page call it. Defaults to the model's or the built-in page's name. |
| `icon` | An Iconify class, such as `i-hugeicons-mail-01`. |
| `roles` | The roles that see the row. This hides the row. To close the page itself, set `dashboard.roles` on the model. |

The home page shows how many records each listed model has and its newest ones, and a link to each other page. An app's own pages in `resources/views/dashboard/` can be listed too.

Leave `pages` out for the full dashboard, where `sections` decides what is shown.

## Describe a model in the client's words

What a list and a record show comes from the model's `dashboard` block. This model can be read and not changed, and has one button:

```ts
import { defineModel } from '@stacksjs/orm'

export default defineModel({
  name: 'Inquiry',
  table: 'inquiries',

  dashboard: {
    label: 'Inquiries',
    singular: 'Inquiry',
    columns: ['name', 'email', 'status', 'created_at'],
    filters: ['status'],
    writes: [],
    fields: {
      status: { label: 'Reached the office', values: { sent: 'Yes', failed: 'No' } },
    },
    actions: [
      {
        name: 'resend',
        action: 'Actions/ResendInquiryAction',
        label: 'Send again',
        confirm: 'This sends the inquiry to the office inbox.',
        when: { status: ['failed'] },
      },
    ],
  },

  attributes: {
    name: { fillable: true },
    email: { fillable: true },
    status: { fillable: true },
  },
} as const)
```

`fields` names each field, and `values` names what a field may hold, so a list shows words instead of what the database stores. `singular` is the word for one record, in headings and messages. Set it when the model's own name is not what the client calls it.

## Add the brand

`brand.name` replaces the framework's name in page titles. `logo` and `logoDark` are images in `public/`, for light and dark surfaces, and appear above the sidebar and the sign-in form.

`brand.theme` sets the panel's colors until a person picks others. Design one in **Settings > Appearance** on your local dashboard, choose **Export theme**, and paste the JSON as the value. [Dashboard themes](/dashboard/themes) lists every field. A theme that is missing a color stops the panel from starting, and the message names the field.

## Publish it

With `deploy` set, `buddy deploy` adds two processes beside the public site: the panel at `domain`, and the API that serves it, which only the server itself can reach. Both use the public site's environment and database. Declare nothing about them in `config/cloud.ts`.

- `port` and `apiPort` must be free on the server. `buddy deploy` refuses a port or a domain another site in `config/cloud.ts` uses.
- Point the domain at the server before the first deploy, as for any site. `buddy deploy` creates the record when it manages the zone.
- The panel has its own sign-in, so `buddy protect` does not put the site's password in front of it. Search engines are told not to index it.
- The panel is given up to 640 MB of memory and its API up to 384 MB. Set `memoryHigh` and `memoryMax`, and the same under `api`, to change that.

Then create the first account. On the server, in the release's folder:

```bash
buddy admin:setup
```

Send the printed link to the person who runs the panel. It works once, for one hour, and lets them choose their own password. See [onboarding](/dashboard/onboarding).

## Keep articles written in the panel

A post is a markdown file, and a deploy replaces the app's files. Set `STACKS_BLOG_CONTENT_DIR` to a folder outside the release on every site in `config/cloud.ts`, so that a post written in the panel appears on the site at once and is still there after the next deploy:

```ts
const articles = '/var/lib/acme/blog'

export const preStart = [
  // The first deploy starts the folder with the posts in the repository.
  `[ -d ${articles} ] || { mkdir -p ${articles} && cp content/blog/*.md ${articles}/; }`,
]

export const env = { STACKS_BLOG_CONTENT_DIR: articles }
```

From then on the folder on the server is the original. Include it in your backups.
