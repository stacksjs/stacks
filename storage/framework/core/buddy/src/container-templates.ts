import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

export type ContainerTarget = 'all' | 'docker' | 'compose' | 'fly' | 'railway'

export const VALID_CONTAINER_TARGETS: readonly ContainerTarget[] = ['all', 'docker', 'compose', 'fly', 'railway'] as const

export function isContainerTarget(value: string): value is ContainerTarget {
  return (VALID_CONTAINER_TARGETS as readonly string[]).includes(value)
}

export interface ContainerTemplateOptions {
  readonly appName?: string
  readonly port?: number
  readonly bunVersion?: string
  readonly healthcheckPath?: string
  readonly region?: string
  readonly includePostgres?: boolean
  readonly includeRedis?: boolean
}

export interface GenerateContainerFilesOptions extends ContainerTemplateOptions {
  readonly cwd?: string
  readonly outputDir?: string
  readonly target?: ContainerTarget
  readonly force?: boolean
}

export interface GeneratedContainerFile {
  readonly filename: string
  readonly path: string
  readonly status: 'written' | 'skipped'
  readonly content: string
}

export interface GenerateContainerFilesResult {
  readonly target: ContainerTarget
  readonly outputDir: string
  readonly written: readonly string[]
  readonly skipped: readonly string[]
  readonly files: readonly GeneratedContainerFile[]
}

function sanitizeAppName(raw?: string): string {
  const normalized = (raw ?? 'stacks-app')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized || 'stacks-app'
}

/**
 * Multi-stage production Dockerfile built on `oven/bun`.
 */
export function renderDockerfile(options: ContainerTemplateOptions = {}): string {
  const bunTag = options.bunVersion ?? '1-alpine'
  const port = options.port ?? 3000
  const healthPath = options.healthcheckPath ?? '/up'

  return `# syntax=docker/dockerfile:1

# --- Stage 1: Install production & build dependencies ---
FROM oven/bun:${bunTag} AS deps
WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# --- Stage 2: Build application assets ---
FROM oven/bun:${bunTag} AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production
RUN bun run build

# --- Stage 3: Minimal production runtime ---
FROM oven/bun:${bunTag} AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV APP_ENV=production
ENV PORT=${port}

COPY --from=builder --chown=bun:bun /app/package.json ./package.json
COPY --from=builder --chown=bun:bun /app/buddy ./buddy
COPY --from=builder --chown=bun:bun /app/bunfig.toml ./bunfig.toml
COPY --from=builder --chown=bun:bun /app/node_modules ./node_modules
COPY --from=builder --chown=bun:bun /app/app ./app
COPY --from=builder --chown=bun:bun /app/config ./config
COPY --from=builder --chown=bun:bun /app/routes ./routes
COPY --from=builder --chown=bun:bun /app/resources ./resources
COPY --from=builder --chown=bun:bun /app/database ./database
COPY --from=builder --chown=bun:bun /app/public ./public
COPY --from=builder --chown=bun:bun /app/storage ./storage

USER bun

EXPOSE ${port}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \\
  CMD bun -e "fetch('http://127.0.0.1:${port}${healthPath}').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["./buddy", "serve"]
`
}

/**
 * Production & local-stack `docker-compose.yml` with `/up` healthcheck and
 * optional Postgres + Redis services.
 */
export function renderDockerCompose(options: ContainerTemplateOptions = {}): string {
  const appName = sanitizeAppName(options.appName)
  const port = options.port ?? 3000
  const healthPath = options.healthcheckPath ?? '/up'
  const includePostgres = options.includePostgres !== false
  const includeRedis = options.includeRedis !== false

  const dependsOn: string[] = []
  const envLines: string[] = [
    '      APP_ENV: ${APP_ENV:-production}',
    `      PORT: ${port}`,
    '      APP_KEY: ${APP_KEY:?APP_KEY is required}',
    '      APP_URL: ${APP_URL:-http://localhost:' + port + '}',
  ]

  if (includePostgres) {
    dependsOn.push('      postgres:\n        condition: service_healthy')
    envLines.push(
      '      DB_CONNECTION: ${DB_CONNECTION:-postgres}',
      '      DB_HOST: postgres',
      '      DB_PORT: 5432',
      `      DB_DATABASE: \${DB_DATABASE:-${appName.replaceAll('-', '_')}}`,
      '      DB_USERNAME: ${DB_USERNAME:-stacks}',
      '      DB_PASSWORD: ${DB_PASSWORD:-stacks}',
    )
  }

  if (includeRedis) {
    dependsOn.push('      redis:\n        condition: service_healthy')
    envLines.push(
      '      CACHE_DRIVER: ${CACHE_DRIVER:-redis}',
      '      REDIS_HOST: redis',
      '      REDIS_PORT: 6379',
    )
  }

  const sections: string[] = [
    'services:',
    '  app:',
    '    build:',
    '      context: .',
    '      dockerfile: Dockerfile',
    `    container_name: ${appName}`,
    '    restart: unless-stopped',
    '    ports:',
    `      - "\${PORT:-${port}}:${port}"`,
    '    environment:',
    ...envLines,
    '    healthcheck:',
    `      test: ["CMD", "bun", "-e", "fetch('http://127.0.0.1:${port}${healthPath}').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]`,
    '      interval: 15s',
    '      timeout: 5s',
    '      retries: 3',
    '      start_period: 15s',
  ]

  if (dependsOn.length > 0) {
    sections.push('    depends_on:', ...dependsOn)
  }

  const volumes: string[] = []

  if (includePostgres) {
    volumes.push('  postgres_data:')
    sections.push(
      '',
      '  postgres:',
      '    image: postgres:16-alpine',
      '    restart: unless-stopped',
      '    environment:',
      `      POSTGRES_DB: \${DB_DATABASE:-${appName.replaceAll('-', '_')}}`,
      '      POSTGRES_USER: ${DB_USERNAME:-stacks}',
      '      POSTGRES_PASSWORD: ${DB_PASSWORD:-stacks}',
      '    volumes:',
      '      - postgres_data:/var/lib/postgresql/data',
      '    healthcheck:',
      '      test: ["CMD-SHELL", "pg_isready -U ${DB_USERNAME:-stacks}"]',
      '      interval: 10s',
      '      timeout: 5s',
      '      retries: 5',
    )
  }

  if (includeRedis) {
    volumes.push('  redis_data:')
    sections.push(
      '',
      '  redis:',
      '    image: redis:7-alpine',
      '    restart: unless-stopped',
      '    command: ["redis-server", "--appendonly", "yes"]',
      '    volumes:',
      '      - redis_data:/data',
      '    healthcheck:',
      '      test: ["CMD", "redis-cli", "ping"]',
      '      interval: 10s',
      '      timeout: 5s',
      '      retries: 5',
    )
  }

  if (volumes.length > 0) {
    sections.push('', 'volumes:', ...volumes)
  }

  return `${sections.join('\n')}\n`
}

/**
 * Fly.io deployment manifest targeting the generated Dockerfile.
 */
export function renderFlyToml(options: ContainerTemplateOptions = {}): string {
  const appName = sanitizeAppName(options.appName)
  const port = options.port ?? 3000
  const region = options.region ?? 'iad'
  const healthPath = options.healthcheckPath ?? '/up'

  return `app = "${appName}"
primary_region = "${region}"

[build]
  dockerfile = "Dockerfile"

[env]
  APP_ENV = "production"
  NODE_ENV = "production"
  PORT = "${port}"

[http_service]
  internal_port = ${port}
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 1
  processes = ["app"]

  [[http_service.checks]]
    grace_period = "15s"
    interval = "30s"
    method = "GET"
    timeout = "5s"
    path = "${healthPath}"

[[vm]]
  memory = "512mb"
  cpu_kind = "shared"
  cpus = 1
`
}

/**
 * Railway deployment manifest targeting the generated Dockerfile.
 */
export function renderRailwayToml(options: ContainerTemplateOptions = {}): string {
  const healthPath = options.healthcheckPath ?? '/up'

  return `$schema = "https://railway.com/railway.schema.json"

[build]
builder = "DOCKERFILE"
dockerfilePath = "Dockerfile"

[deploy]
healthcheckPath = "${healthPath}"
healthcheckTimeout = 30
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 5
`
}

/**
 * Generate container and PaaS deployment manifests to disk.
 * Existing files are preserved unless `force: true` is supplied.
 */
export function generateContainerFiles(options: GenerateContainerFilesOptions = {}): GenerateContainerFilesResult {
  const target = options.target ?? 'all'
  if (!isContainerTarget(target))
    throw new Error(`Invalid container target "${String(target)}". Expected one of: ${VALID_CONTAINER_TARGETS.join(', ')}`)

  const cwd = options.cwd ?? process.cwd()
  const rawOutput = options.outputDir?.trim()
  const outputDir = rawOutput
    ? (isAbsolute(rawOutput) ? rawOutput : resolve(cwd, rawOutput))
    : cwd

  const planned: Array<{ filename: string, content: string }> = []

  if (target === 'all' || target === 'docker')
    planned.push({ filename: 'Dockerfile', content: renderDockerfile(options) })
  if (target === 'all' || target === 'compose')
    planned.push({ filename: 'docker-compose.yml', content: renderDockerCompose(options) })
  if (target === 'all' || target === 'fly')
    planned.push({ filename: 'fly.toml', content: renderFlyToml(options) })
  if (target === 'all' || target === 'railway')
    planned.push({ filename: 'railway.toml', content: renderRailwayToml(options) })

  mkdirSync(outputDir, { recursive: true })

  const written: string[] = []
  const skipped: string[] = []
  const files: GeneratedContainerFile[] = []

  for (const item of planned) {
    const filePath = join(outputDir, item.filename)

    if (existsSync(filePath) && !options.force) {
      skipped.push(filePath)
      files.push({ filename: item.filename, path: filePath, status: 'skipped', content: item.content })
      continue
    }

    writeFileSync(filePath, item.content, 'utf8')
    written.push(filePath)
    files.push({ filename: item.filename, path: filePath, status: 'written', content: item.content })
  }

  return {
    target,
    outputDir,
    written,
    skipped,
    files,
  }
}
