import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'
import { env } from '@stacksjs/env'

const APP_SLUG = '__APP_SLUG__'
const APP_DOMAIN = env.APP_DOMAIN || undefined

/**
 * Safe application cloud defaults.
 *
 * Set APP_DOMAIN and provider credentials before the first deploy. Use
 * `cloud.attachTo` only when this app is intentionally joining a server owned
 * by another ts-cloud project.
 */
export const tsCloud: TsCloudConfig = {
  project: {
    name: APP_SLUG,
    slug: APP_SLUG,
    region: 'us-east-1',
  },

  stateDir: 'storage/cloud',

  // Deploy to one EC2 instance on AWS (server mode). The instance is created
  // through ts-cloud's AWS driver and the project's sites are shipped to it
  // like any other box. Deploys reach it over SSM rather than SSH, so it needs
  // an instance profile granting AmazonSSMManagedInstanceCore (see
  // `iamInstanceProfile` below).
  //
  // Credentials come from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in
  // .env.production (or AWS_PROFILE / ~/.aws/credentials locally). The region
  // is `project.region` above.
  //
  // Not production-ready until the AWS driver work in stacksjs/ts-cloud
  // #250-#258 has shipped: check the release notes of @stacksjs/ts-cloud.
  cloud: {
    provider: 'aws',
  },

  mode: 'server',

  environments: {
    production: {
      type: 'production',
      deployBranch: 'main',
      region: 'us-east-1',
      variables: {
        APP_ENV: 'production',
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },
    },
  },

  infrastructure: {
    compute: {
      instances: 1,
      server: {
        // Any EC2 instance type. Graviton (`m7g`, `t4g`, ...) types need an
        // arm64 image; see stacksjs/ts-cloud#250.
        instanceType: 't3.small',
        // An IAM instance profile with the AmazonSSMManagedInstanceCore policy.
        // Deploys send every command over SSM, so the box is unreachable without it.
        iamInstanceProfile: `${APP_SLUG}-ssm`,
      },
      // Root volume. Read by the AWS driver once stacksjs/ts-cloud#252 ships.
      disk: {
        size: 20,
        type: 'ssd',
        encrypted: true,
      },
      webServer: 'rpx',
      proxy: {
        engine: 'rpx',
        onDemandTls: true,
      },
    },
  },

  sites: {
    main: {
      root: '.',
      path: '/',
      domain: APP_DOMAIN,
      start: 'bun node_modules/@stacksjs/buddy/dist/serve-entry.js',
      port: 3000,
      preStart: [
        'bun install --frozen-lockfile',
        'bun node_modules/@stacksjs/buddy/dist/cli.js migrate',
      ],
      env: {
        APP_ENV: 'production',
        NODE_ENV: 'production',
        PORT_API: '3008',
        API_URL: 'http://127.0.0.1:3008',
      },
    },

    api: {
      root: '.',
      start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js',
      port: 3008,
      preStart: ['bun install --frozen-lockfile'],
      env: {
        HOST: '127.0.0.1',
        APP_ENV: 'production',
        NODE_ENV: 'production',
      },
    },
  },
}

const config: CloudConfig = {}

export default config
