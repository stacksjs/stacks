import type { CliOptions } from '@stacksjs/types'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'

const HOSTS_FILE = process.platform === 'win32'
  ? path.join(process.env.windir || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
  : '/etc/hosts'

const SSL_DIR = path.join(os.homedir(), '.stacks', 'ssl')

function assertValidDomain(domain: string): string {
  const trimmed = domain.trim()

  if (
    !trimmed
    || trimmed.length > 253
    || trimmed.includes('..')
    || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(trimmed)
  ) {
    throw new Error(`Invalid domain name: ${domain}`)
  }

  return trimmed
}

function runSudoCommand(
  args: string[],
  sudoPassword: string | undefined,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = sudoPassword
      ? spawn('sudo', ['-S', ...args], { stdio: ['pipe', 'inherit', 'inherit'] })
      : spawn('sudo', args, { stdio: 'inherit' })

    if (sudoPassword && child.stdin) {
      child.stdin.write(`${sudoPassword}\n`)
      child.stdin.end()
    }

    child.on('close', code => resolve(code === 0))
    child.on('error', () => {
      log.error('Failed to run sudo command')
      resolve(false)
    })
  })
}

/**
 * Check if we're running in an interactive terminal
 */
function isInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

/**
 * Get sudo password from environment variable if set
 */
function getSudoPassword(): string | undefined {
  return process.env.SUDO_PASSWORD
}

/**
 * Check if we can run sudo commands (either interactive or have SUDO_PASSWORD)
 */
function canRunSudo(): boolean {
  return isInteractiveTerminal() || !!getSudoPassword()
}

export interface SSLSetupOptions extends CliOptions {
  domain?: string
  skipHosts?: boolean
  skipTrust?: boolean
}

function hostsContainsDomain(hostsContent: string, safeDomain: string): boolean {
  const target = safeDomain.toLowerCase()

  for (const rawLine of hostsContent.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue

    const parts = line.split(/\s+/)
    if (parts.length < 2) continue

    const ip = parts[0]
    if (ip !== '127.0.0.1' && ip !== '::1') continue

    for (let i = 1; i < parts.length; i++) {
      if (parts[i]!.toLowerCase() === target)
        return true
    }
  }

  return false
}

/**
 * Check if a domain is in the hosts file (exact hostname token match, not substring).
 */
export function isDomainInHosts(domain: string): boolean {
  const safeDomain = assertValidDomain(domain)

  try {
    const hostsContent = fs.readFileSync(HOSTS_FILE, 'utf-8')
    return hostsContainsDomain(hostsContent, safeDomain)
  }
  catch {
    // /etc/hosts may not be readable without sudo — pass password via stdin, never argv
    if (process.platform !== 'win32') {
      const sudoPassword = getSudoPassword()

      if (sudoPassword) {
        try {
          const result = execFileSync('sudo', ['-S', 'cat', HOSTS_FILE], {
            input: `${sudoPassword}\n`,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'ignore'],
            timeout: 10_000,
          })
          return hostsContainsDomain(result, safeDomain)
        }
        catch {
          return false
        }
      }
    }

    return false
  }
}

/**
 * Add a domain to the hosts file (requires sudo on Unix)
 */
export async function addDomainToHosts(domain: string, verbose?: boolean): Promise<boolean> {
  const safeDomain = assertValidDomain(domain)

  if (isDomainInHosts(safeDomain)) {
    if (verbose)
      log.info(`${safeDomain} already in hosts file`)
    return true
  }

  const hostsEntry = `\n# Added by Stacks\n127.0.0.1 ${safeDomain}\n::1 ${safeDomain}\n`

  if (process.platform === 'win32') {
    // Windows: need to run as admin
    log.warn('Please add this to your hosts file manually:')
    log.warn(`127.0.0.1 ${safeDomain}`)
    log.warn(`::1 ${safeDomain}`)
    log.warn(`File location: ${HOSTS_FILE}`)
    return false
  }

  // Check if we can run sudo (either interactive or have password)
  if (!canRunSudo()) {
    if (verbose) {
      log.warn(`Cannot add ${safeDomain} to hosts file (non-interactive mode and no SUDO_PASSWORD set)`)
      log.info('Run `buddy setup:ssl` in a terminal or set SUDO_PASSWORD environment variable')
    }

    return false
  }

  const ok = await runSudoCommand(
    ['sh', '-c', 'printf "%s" "$1" >> "$2"', '--', hostsEntry, HOSTS_FILE],
    getSudoPassword(),
  )

  if (ok) {
    if (verbose)
      log.success(`Added ${safeDomain} to hosts file`)
    return true
  }

  if (verbose) {
    log.error(`Failed to add ${safeDomain} to hosts file`)
    log.warn(`Manually add: 127.0.0.1 ${safeDomain}`)
  }

  return false
}

/**
 * Check if SSL certificates exist for a domain
 */
export function sslCertificatesExist(domain: string): boolean {
  const safeDomain = assertValidDomain(domain)
  const certPath = path.join(SSL_DIR, `${safeDomain}.crt`)
  const keyPath = path.join(SSL_DIR, `${safeDomain}.key`)
  const caPath = path.join(SSL_DIR, `${safeDomain}.ca.crt`)

  return fs.existsSync(certPath) && fs.existsSync(keyPath) && fs.existsSync(caPath)
}

/**
 * Check if a certificate is trusted (macOS only for now)
 */
export function isCertificateTrusted(domain: string): boolean {
  const safeDomain = assertValidDomain(domain)

  if (process.platform === 'linux') {
    const installedPath = `/usr/local/share/ca-certificates/stacks/${safeDomain}.ca.crt`
    return fs.existsSync(installedPath)
  }

  if (process.platform !== 'darwin')
    return false

  const certPath = path.join(SSL_DIR, `${safeDomain}.crt`)

  if (!fs.existsSync(certPath))
    return false

  try {
    // Get certificate SHA-256 fingerprint without invoking a shell
    const fingerprint = execFileSync('openssl', ['x509', '-noout', '-fingerprint', '-sha256', '-in', certPath], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const eqIdx = fingerprint.indexOf('=')
    const fingerprintHex = (eqIdx >= 0 ? fingerprint.slice(eqIdx + 1).trim() : '').replace(/:/g, '').toUpperCase()

    if (!fingerprintHex)
      return false

    // `security find-certificate -a -Z` prints the SHA-256 hash of every keychain cert
    const keychainOutput = execFileSync('security', ['find-certificate', '-a', '-Z'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })

    return keychainOutput.toUpperCase().includes(fingerprintHex)
  }
  catch {
    return false
  }
}

/**
 * Trust a certificate on macOS
 */
export async function trustCertificate(domain: string, verbose?: boolean): Promise<boolean> {
  const safeDomain = assertValidDomain(domain)
  const caCertPath = path.join(SSL_DIR, `${safeDomain}.ca.crt`)
  const certPath = path.join(SSL_DIR, `${safeDomain}.crt`)

  if (!fs.existsSync(caCertPath)) {
    log.error(`CA certificate not found: ${caCertPath}`)
    return false
  }

  // First check if already trusted to avoid unnecessary sudo prompts
  if (isCertificateTrusted(safeDomain)) {
    if (verbose)
      log.info('Certificate is already trusted, skipping trust step')
    return true
  }

  // Check if we can run sudo (either interactive or have password)
  if (!canRunSudo()) {
    if (verbose) {
      log.warn('Cannot trust certificate (non-interactive mode and no SUDO_PASSWORD set)')
      log.info('Run `buddy setup:ssl` in a terminal or set SUDO_PASSWORD environment variable')
    }

    return false
  }

  const sudoPassword = getSudoPassword()

  if (process.platform === 'darwin') {
    const ok = await runSudoCommand(
      [
        'sh',
        '-c',
        'security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$1" && security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$2"',
        '--',
        caCertPath,
        certPath,
      ],
      sudoPassword,
    )

    if (ok) {
      // Also add host cert to login keychain (no sudo needed)
      try {
        const loginKeychain = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db')
        execFileSync('security', ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', loginKeychain, certPath], {
          stdio: 'ignore',
        })
      }
      catch {
        // Ignore login keychain errors
      }

      return true
    }

    if (verbose) {
      log.warn('Could not trust certificate automatically')
      log.info(`  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caCertPath}"`)
    }

    return false
  }
  else if (process.platform === 'linux') {
    const ok = await runSudoCommand(
      [
        'sh',
        '-c',
        'mkdir -p /usr/local/share/ca-certificates/stacks && cp -- "$1" /usr/local/share/ca-certificates/stacks/ && update-ca-certificates',
        '--',
        caCertPath,
      ],
      sudoPassword,
    )

    if (ok) {
      log.success('Certificate trusted')
      return true
    }

    log.warn('Could not trust certificate automatically')
    return false
  }
  else if (process.platform === 'win32') {
    log.warn('Please manually trust the certificate in Windows:')
    log.warn(`  1. Double-click: ${caCertPath}`)
    log.warn('  2. Click "Install Certificate"')
    log.warn('  3. Select "Local Machine" and place in "Trusted Root Certification Authorities"')
    return false
  }

  return false
}

/**
 * Generate SSL certificates for a domain using rpx
 */
export async function generateCertificates(domain: string, verbose?: boolean): Promise<boolean> {
  try {
    const safeDomain = assertValidDomain(domain)
    const tlsxModule = await import('@stacksjs/tlsx')
    const { generateCertificate, createRootCA } = tlsxModule
    // (tlsx exposes no `httpsConfig`; the binding it was read into was never
    // used, so the read is gone rather than being cast into existence.)

    // Ensure SSL directory exists
    if (!fs.existsSync(SSL_DIR)) {
      fs.mkdirSync(SSL_DIR, { recursive: true })
    }

    const config = {
      domain: safeDomain,
      hostCertCN: safeDomain,
      basePath: SSL_DIR,
      caCertPath: path.join(SSL_DIR, `${safeDomain}.ca.crt`),
      certPath: path.join(SSL_DIR, `${safeDomain}.crt`),
      keyPath: path.join(SSL_DIR, `${safeDomain}.key`),
      altNameIPs: ['127.0.0.1', '::1'],
      altNameURIs: ['localhost', safeDomain],
      organizationName: 'Stacks Development',
      countryName: 'US',
      stateName: 'California',
      localityName: 'Playa Vista',
      commonName: safeDomain,
      validityDays: 825,
      verbose: verbose || false,
      subjectAltNames: [
        { type: 2, value: safeDomain },
        ...(safeDomain.split('.').length >= 3
          ? [{ type: 2, value: `*.${safeDomain.split('.').slice(1).join('.')}` }]
          : [{ type: 2, value: `*.${safeDomain}` }]),
        { type: 2, value: 'localhost' },
        { type: 2, value: '*.localhost' },
      ],
    }

    if (verbose)
      log.info('Generating Root CA certificate...')

    const caCert = await createRootCA(config)

    if (verbose)
      log.info(`Generating host certificate for ${domain}...`)

    const hostCert = await generateCertificate({
      ...config,
      rootCA: {
        certificate: caCert.certificate,
        privateKey: caCert.privateKey,
      },
    })

    // Save certificates (restrict private key to owner-only permissions)
    fs.writeFileSync(config.caCertPath, caCert.certificate)
    fs.writeFileSync(config.certPath, hostCert.certificate)
    fs.writeFileSync(config.keyPath, hostCert.privateKey, { mode: 0o600 })

    if (verbose)
      log.success(`SSL certificates generated for ${domain}`)
    return true
  }
  catch (error) {
    log.error(`Failed to generate certificates: ${error}`)
    return false
  }
}

/**
 * Complete SSL setup for development
 */
export async function setupSSL(options: SSLSetupOptions = {}): Promise<boolean> {
  const rawUrl = options.domain || process.env.APP_URL || 'stacks.localhost'
  let domain = rawUrl

  try {
    domain = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`).hostname
  }
  catch {
    domain = rawUrl.replace(/^https?:\/\//i, '').split(/[/:?#]/)[0] || 'stacks.localhost'
  }

  // Skip if domain is localhost
  if (domain === 'localhost' || domain.startsWith('localhost:')) {
    log.info('Skipping SSL setup for localhost')
    return true
  }

  let success = true

  // 1. Add to hosts file
  if (!options.skipHosts) {
    const hostsResult = await addDomainToHosts(domain, options.verbose)

    if (!hostsResult && options.verbose) {
      log.warn('Hosts file not updated - you may need to add the entry manually')
    }
  }

  // 2. Generate certificates if needed
  if (!sslCertificatesExist(domain)) {
    if (options.verbose)
      log.info('Generating SSL certificates...')
    const certResult = await generateCertificates(domain, options.verbose)

    if (!certResult) {
      log.error('Failed to generate SSL certificates')
      return false
    }
  }

  // 3. Trust certificates if needed
  if (!options.skipTrust && !isCertificateTrusted(domain)) {
    const trustResult = await trustCertificate(domain, options.verbose)

    if (!trustResult) {
      log.warn('Certificate not trusted - you may see browser warnings')
      success = false
    }
  }

  return success
}

/**
 * Check if SSL setup is complete for a domain
 */
export function isSSLSetupComplete(domain: string): boolean {
  return isDomainInHosts(domain) && sslCertificatesExist(domain)
}
