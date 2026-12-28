---
title: Password Protection
description: How to put a password in front of any deployed environment, production included - what asks for it, how people and tools get past it, what stays reachable, and which deploys are refused.
---
# Password Protection

Any environment can ask for a password before it serves anything: staging, a `qa` box, a preview, a deployed `development`, or production before launch.

```bash
buddy protect staging
buddy deploy staging
```

The first command writes `APP_ACCESS_PASSWORD` to `.env.staging`, encrypted, and prints the password when it generated one. The second carries it to the server. Nothing the app serves is readable without it: pages, files in `public/`, the API, and the sites the deploy publishes next to them.

It protects an address, not an account. Signing in to the app works as it did, behind it.

## Commands

| Command | What it does |
| --- | --- |
| `buddy protect` | Lists each environment and whether it has a password |
| `buddy protect <environment>` | Asks for a password, or generates one when you leave it empty |
| `buddy protect <environment> --stdin < password.txt` | Reads it from a file or pipe, so it stays out of your shell history |
| `buddy protect <environment> --off` | Removes it |
| `buddy protect:link <environment>` | Prints a link that opens the environment until it expires |

A change applies on the next deploy, or on a restart for your own machine. A new password signs everyone out.

## Getting in

| Who | How |
| --- | --- |
| A person | The password page. It sets a signed cookie that lasts a week |
| Someone you want to show one thing | `buddy protect:link staging --expires 12h --path /pricing` |
| `curl` and tools that speak HTTP Basic | `curl -u team:<password> https://staging.example.com/` |
| A native app or an API client | The `X-Stacks-Access` header, holding the password. `Authorization` stays free for its own token |
| An office or a CI runner | Its address in `APP_ACCESS_ALLOW_IPS` |

Any user name works for HTTP Basic unless you set one with `--username`. Ten wrong passwords from one address within five minutes and it has to wait.

A link is signed with the environment's password and `APP_KEY`. It holds neither, and changing either ends every link at once.

## Your own page

The password page is plain on purpose. To show a branded one instead, such as a coming soon page before launch, name one of your pages:

```ts
// config/security.ts
export default {
  passwordProtection: {
    page: '/coming-soon',
    allow: ['/fonts/*', '/images/logo.svg', '/favicon.svg'],
  },
}
```

```html
<!-- resources/views/coming-soon.stx -->
<h1>Coming soon</h1>
<AccessForm outcome="{{ query._access }}" to="{{ query._access_to }}" />
```

Every address sends a visitor without the password to that page. The right password takes them on to the page they asked for, and a wrong one brings them back with a message. `<AccessForm />` is a plain form with no script, and takes its colours from CSS variables.

Only the page itself is open. List what it loads in `allow`, by the names the files have in `public/`, and nothing more: `/images/*` would open every picture on the site. An app without a `coming-soon.stx` of its own gets the framework's, which shows the form too.

The API answers as before. If no usable password is set, visitors get the plain page and a 503, because a form there could not let anyone in.

## Settings

The password belongs in the environment's env file. The rest can go in `config/security.ts`, for every environment at once:

```ts
// config/security.ts
export default {
  passwordProtection: {
    required: ['staging', 'development'],
    allow: ['/webhooks/shipping', '/open/*'],
    lifetime: 60 * 60 * 24,
    message: 'Ask in #product for the password.',
  },
}
```

| Setting | Env key | Meaning |
| --- | --- | --- |
| `password` | `APP_ACCESS_PASSWORD` | The password. Set it in the env file, not here |
| `username` | `APP_ACCESS_USERNAME` | The user name HTTP Basic must send. Any when unset |
| `required` | | `true`, or the environments that may not run without a password |
| `allow` | `APP_ACCESS_ALLOW` | Paths that need none. End one with `/*` for everything under it |
| `allowIps` | `APP_ACCESS_ALLOW_IPS` | Addresses or ranges that need none |
| `lifetime` | | Seconds the cookie lasts. A week by default |
| `message` | | A line on the password page |
| `page` | | One of your own pages to show instead of it: see [Your own page](#your-own-page) |
| `cookieDomain` | `APP_ACCESS_COOKIE_DOMAIN` | `.example.com` to unlock every subdomain at once |

`required` is the one to set if an open staging site would be a problem. Without a password the deploy is refused, and a server that starts anyway answers 503 to everything. The same happens when the password is there and the server has no key to decrypt it.

## What stays reachable

Some requests come from machines that cannot be given a password, and check a signature or a token of their own:

- `/up`, the health check
- payment, email and newsletter webhooks
- the unsubscribe links in emails already sent
- `/.well-known/acme-challenge/`, for certificates

Webhooks of your own go in `allow`. `/robots.txt` answers too, and tells crawlers to stay out.

Responses are marked `private` and `noindex`, so neither a CDN nor a search engine keeps a copy. A CDN in front of the site still answers from its own cache for what it stored before you added the password, so purge it once.

## What the deploy does with each site

| Site in `config/cloud.ts` | Who asks |
| --- | --- |
| Runs the Stacks server | The app: page, cookie, links and headers as above |
| Built static files, PHP, or `proxyTo` | The gateway, over HTTP Basic with the same password |
| Published to a bucket | Nobody can. The deploy is refused |
| A redirect | Nothing to protect |

Leave one site public with `auth: { enabled: false }`. A site that runs a server of its own does not know about the password: after the release, the deploy requests every protected address without it and warns about each one that answered.

A serverless AWS deploy publishes pages to S3 and CloudFront, which cannot ask, so a protected environment is refused there. Use server mode.

Behind Cloudflare (`compute.proxy.cdn` in `config/cloud.ts`), the deploy turns the edge cache off while the environment has a password: the edge keeps one copy of a file for everyone, with or without the password. Your cache settings apply again on the first deploy after `--off`.

If a site has a `healthCheck.path`, that path is left open for the deploy's own check. `/` becomes `/up`, so the home page stays closed.

## WebSockets

A realtime server is a process of its own, and does not ask by itself. Give it the same check where you start it:

```ts
import { setWsAuthenticator } from '@stacksjs/realtime'
import { passwordProtection } from '@stacksjs/router'

setWsAuthenticator(async (request) => {
  const refused = await passwordProtection()?.onRequest(request)
  return refused ? { ok: false, status: 401, message: 'Password required' } : { ok: true }
})
```

## Search engines, without a password

An environment that is not production tells search engines not to list it, password or not: every response carries `X-Robots-Tag: noindex, nofollow`. Set `seo.index` in `config/app.ts` to decide it yourself.
