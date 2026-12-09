import { appendFileSync } from 'node:fs'

export type CiServiceName = 'postgres' | 'mysql' | 'redis' | 'dynamodb'

const ALL_SERVICES: readonly CiServiceName[] = ['postgres', 'mysql', 'redis', 'dynamodb']

const versions: Record<CiServiceName, [string, string]> = {
  postgres: ['POSTGRES_SERVICE_VERSION', '17.11'],
  mysql: ['MYSQL_SERVICE_VERSION', '26.7.0'],
  redis: ['REDIS_SERVICE_VERSION', '8.8.0'],
  dynamodb: ['DYNAMODB_SERVICE_VERSION', '3.3.0'],
}

/** Carry the action's private services into every ordinary test invocation. */
export function configureCiServices(
  environment: Record<string, string | undefined>,
  services: readonly CiServiceName[] = ALL_SERVICES,
): Record<string, string> {
  const selected = new Set<CiServiceName>(services)
  const required = (name: string): string => {
    const value = environment[name]
    if (!value || /[\r\n]/.test(value))
      throw new Error(`Missing or invalid native CI service variable: ${name}`)
    return value
  }

  for (const svc of selected) {
    const [name, version] = versions[svc]
    if (required(name) !== version)
      throw new Error(`Native CI service version mismatch: ${name}`)
  }

  const endpoint = (name: string, protocol: string, defaultPort: string, authenticated = true): string => {
    const value = required(name)
    const url = new URL(value)
    if (url.protocol !== protocol || url.hostname !== '127.0.0.1'
      || !/^\d+$/.test(url.port) || Number(url.port) <= 1024 || Number(url.port) > 65535
      || url.port === defaultPort || url.hash || (authenticated && (!url.username || !url.password)))
      throw new Error(`Expected a private native CI service URL: ${name}`)
    return value
  }

  const out: Record<string, string> = {}
  if (selected.has('mysql')) {
    const mysql = endpoint('MYSQL_URL', 'mysql:', '3306')
    if (new URL(mysql).searchParams.get('ssl') !== 'true')
      throw new Error('Native CI MySQL requires TLS')
    out.STACKS_TEST_MYSQL_URL = mysql
  }
  if (selected.has('postgres'))
    out.STACKS_TEST_POSTGRES_URL = endpoint('POSTGRES_URL', 'postgres:', '5432')
  if (selected.has('redis'))
    out.STACKS_TEST_REDIS_URL = endpoint('REDIS_URL', 'redis:', '6379')
  if (selected.has('dynamodb')) {
    const dynamodb = endpoint('DYNAMODB_URL', 'http:', '8000', false)
    const local = new URL(dynamodb)
    if (local.username || local.password || local.pathname !== '/' || local.search)
      throw new Error('Expected a private native CI DynamoDB endpoint')
    const region = required('DYNAMODB_REGION')
    out.AWS_DYNAMODB_ENDPOINT = dynamodb
    out.AWS_ENDPOINT_URL = dynamodb
    out.AWS_REGION = region
    out.AWS_DEFAULT_REGION = region
    out.AWS_ACCESS_KEY_ID = required('DYNAMODB_ACCESS_KEY_ID')
    out.AWS_SECRET_ACCESS_KEY = required('DYNAMODB_SECRET_ACCESS_KEY')
    out.AWS_SESSION_TOKEN = ''
  }

  return out
}

if (import.meta.main) {
  const destination = process.env.GITHUB_ENV
  if (!destination)
    throw new Error('GITHUB_ENV is required to configure native CI services')
  const flagIndex = process.argv.indexOf('--services')
  const requested: CiServiceName[] = flagIndex >= 0 && process.argv[flagIndex + 1]
    ? process.argv[flagIndex + 1]!.split(',').map(s => s.trim()).filter(Boolean) as CiServiceName[]
    : [...ALL_SERVICES]
  for (const svc of requested) {
    if (!ALL_SERVICES.includes(svc))
      throw new Error(`Unknown CI service: ${svc}`)
  }
  const environment = configureCiServices(process.env, requested)
  appendFileSync(destination, Object.entries(environment).map(([name, value]) => `${name}=${value}\n`).join(''))
  console.log(`Configured private CI test services: ${requested.join(', ')}`)
}
