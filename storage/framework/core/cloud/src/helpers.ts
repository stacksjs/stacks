import type { CountryCode } from '@stacksjs/ts-cloud'
import type { Result } from '@stacksjs/error-handling'
import type { ContactInfo } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import process from 'node:process'
import {
  AWSClient,
  AWSCloudFormationClient as CloudFormationClient,
  CloudWatchLogsClient,
  EC2Client,
  IAMClient,
  LambdaClient,
  Route53DomainsClient,
  S3Client,
  SSMClient,
} from '@stacksjs/ts-cloud'
import { config } from '@stacksjs/config'
import { declaredEnvironmentName, withDeployedEnvironmentNames } from '@stacksjs/env/environment-names'
import { err, handleError, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { path as p } from '@stacksjs/path'
import { slug } from '@stacksjs/strings'

/**
 * The part of `config/cloud.ts`'s `tsCloud` export this package reads: what
 * names the stack, where it lives, and whether it declares a jump box.
 *
 * `buddy deploy` hands the whole `tsCloud` object to ts-cloud's
 * `InfrastructureGenerator`; this is a structural slice of it, so a test can
 * pass a literal.
 */
export interface CloudStackConfig {
  project?: { name?: string, region?: string }
  environments?: Partial<Record<string, { region?: string } | undefined>>
  infrastructure?: { jumpBox?: boolean | { enabled?: boolean } }
}

/**
 * The `tsCloud` export of the app's `config/cloud.ts`, which is what
 * `buddy deploy` generates the stack from. An app without the file deploys
 * with ts-cloud's defaults, so it reads as empty; a file that fails to load
 * is an error, not an empty config.
 */
export async function loadCloudStackConfig(): Promise<CloudStackConfig> {
  const file = p.projectPath('config/cloud.ts')
  if (!existsSync(file))
    return {}

  const mod = await import(file)
  return withDeployedEnvironmentNames((mod.tsCloud ?? {}) as CloudStackConfig)
}

/**
 * The environment a deploy targets, resolved the way `buddy deploy` and
 * `cloud:remove` resolve it.
 */
export function cloudEnvironment(): string {
  return process.env.APP_ENV || process.env.NODE_ENV || 'production'
}

/** An `APP_ENV` that describes the machine a command runs on, not a deployment. */
const MACHINE_ENVIRONMENTS = new Set(['local', 'dev', 'development', 'test', 'testing'])

/**
 * The environment whose stack a command means when it names none: `APP_ENV`,
 * and production from a developer's machine, which has no stack of its own.
 */
function currentStackEnvironment(): string {
  const environment = cloudEnvironment().trim().toLowerCase()
  return MACHINE_ENVIRONMENTS.has(environment) ? 'production' : environment
}

function stackNameFor(projectName: string, environment: string, cloud: CloudStackConfig): string {
  const name = declaredEnvironmentName(environment, Object.keys(cloud.environments ?? {}))
  return name === 'production' ? `${projectName}-cloud` : `${projectName}-${name}-cloud`
}

/**
 * The CloudFormation stack an environment's AWS resources belong to: the one
 * `buddy deploy` creates and `cloud:remove` deletes.
 *
 * Production's is `<project.name>-cloud`, the name it has always had. Every
 * other environment's carries its name, `<project.name>-staging-cloud`: they
 * all shared production's, so deploying staging replaced production's
 * resources and removing it deleted them.
 *
 * Both of those now ask this function, so the name has one owner. It used to
 * be `stacks-cloud-<env>`, a name nothing has created since the CDK deploy was
 * replaced, so every lookup through it - the jump box, `isFirstDeployment`,
 * `isFailedState` - asked AWS about a stack that does not exist.
 */
export async function stacksCloudName(cloud?: CloudStackConfig, environment: string = currentStackEnvironment()): Promise<string> {
  const resolved = cloud ?? await loadCloudStackConfig()
  return stackNameFor(resolved.project?.name || 'stacks', environment, resolved)
}

/** Whether CloudFormation says there is no such stack, rather than that it could not look. */
export function isMissingStackError(error: unknown): boolean {
  // A DescribeStacks or GetTemplate for a missing stack is answered with a
  // ValidationError: "Stack with id <name> does not exist".
  return /does not exist/i.test(error instanceof Error ? error.message : String(error))
}

/**
 * The name an environment's stack is deployed under.
 *
 * `stacksCloudName()`, except for an environment other than production that
 * was deployed before stacks were named after theirs. That stack is still
 * `<project.name>-cloud`, tagged with the environment it was deployed for;
 * looking only for the new name would leave it running, unfound, and build a
 * second one beside it.
 */
export async function deployedStackName(cloudFormation: StackDescriber, cloud?: CloudStackConfig, environment: string = currentStackEnvironment()): Promise<string> {
  const resolved = cloud ?? await loadCloudStackConfig()
  const name = await stacksCloudName(resolved, environment)
  const shared = await stacksCloudName(resolved, 'production')
  if (name === shared || await describeStack(cloudFormation, name))
    return name

  const declared = Object.keys(resolved.environments ?? {})
  const owner = (await describeStack(cloudFormation, shared))?.Tags?.find(tag => tag.Key === 'Environment')?.Value
  return owner && declaredEnvironmentName(owner, declared) === declaredEnvironmentName(environment, declared) ? shared : name
}

async function describeStack(cloudFormation: StackDescriber, stackName: string) {
  try {
    const stack = (await cloudFormation.describeStacks({ stackName })).Stacks?.[0]
    return stack?.StackStatus === 'DELETE_COMPLETE' ? undefined : stack
  }
  catch (error) {
    if (isMissingStackError(error))
      return undefined

    throw error
  }
}

/**
 * The region the app's stack is deployed to.
 *
 * `AWS_REGION` wins, as it always has for `buddy deploy`. Without it, the
 * region `config/cloud.ts` declares for the environment, then the project's -
 * the same values ts-cloud places the stack's subnets in. The fallback used to
 * be a literal `us-east-1`, here and in the deploy, so an app configured for
 * any other region was deployed and looked up in the wrong one.
 */
export async function stacksCloudRegion(cloud?: CloudStackConfig, environment: string = cloudEnvironment()): Promise<string> {
  const { project, environments } = cloud ?? await loadCloudStackConfig()
  return process.env.AWS_REGION || environments?.[declaredEnvironmentName(environment, Object.keys(environments))]?.region || project?.region || 'us-east-1'
}

/**
 * Where a cleanup helper looks, and what it looks with. Both default to the
 * app's: the region its stack is in, and ts-cloud's client. Tests pass both.
 */
export interface RegionalOptions<Client> {
  /** The `tsCloud` config the region comes from. Defaults to config/cloud.ts's. */
  config?: CloudStackConfig
  /** Builds the AWS client for a region. */
  client?: (region: string) => Client
}

/** A raw EC2 Query API call, for actions EC2Client does not expose. */
export type Ec2Request = (region: string, action: string, params?: Record<string, string>) => Promise<Record<string, unknown>>

export interface Ec2CleanupOptions extends RegionalOptions<Pick<EC2Client, 'describeVpcs' | 'describeSubnets' | 'terminateInstances'>> {
  request?: Ec2Request
}

/**
 * Helper to make raw EC2 API calls for actions not available on EC2Client.
 * In the region given: it was always us-east-1, so `deleteVpcs()` and
 * `deleteSubnets()` listed the stack's region and deleted in another.
 */
async function ec2Request(region: string, action: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const client = new AWSClient()
  const queryParams: Record<string, string> = {
    Action: action,
    Version: '2016-11-15',
    ...params,
  }
  const result = await client.request({
    service: 'ec2',
    region,
    method: 'POST',
    path: '/',
    queryParams,
  })
  return result as Record<string, unknown>
}

/**
 * Helper to make raw CloudWatch Logs API calls for actions not available on CloudWatchLogsClient
 */
async function cwlRequest(region: string, action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const client = new AWSClient()
  const result = await client.request({
    service: 'logs',
    region,
    method: 'POST',
    path: '/',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `Logs_20140328.${action}`,
    },
    body: JSON.stringify(payload),
  })
  return result as Record<string, unknown>
}

export async function getSecurityGroupId(securityGroupName: string): Promise<Result<string | undefined, string>> {
  const ec2 = new EC2Client(await stacksCloudRegion())
  const { SecurityGroups } = await ec2.describeSecurityGroups({
    Filters: [{ Name: 'group-name', Values: [securityGroupName] }],
  })

  if (!SecurityGroups)
    return err(`Security group ${securityGroupName} not found`)

  if (SecurityGroups[0])
    return ok(SecurityGroups[0].GroupId)

  return err(`Security group ${securityGroupName} not found`)
}

export interface PurchaseOptions {
  domain: string
  years: number
  privacy: boolean
  autoRenew: boolean
  adminFirstName: string
  adminLastName: string
  adminOrganization: string
  adminAddressLine1: string
  adminAddressLine2: string
  adminCity: string
  adminState: string
  adminCountry: CountryCode
  adminZip: string
  adminPhone: string
  adminEmail: string
  techFirstName: string
  techLastName: string
  techOrganization: string
  techAddressLine1: string
  techAddressLine2: string
  techCity: string
  techState: string
  techCountry: CountryCode
  techZip: string
  techPhone: string
  techEmail: string
  registrantFirstName: string
  registrantLastName: string
  registrantOrganization: string
  registrantAddressLine1: string
  registrantAddressLine2: string
  registrantCity: string
  registrantState: string
  registrantCountry: CountryCode
  registrantZip: string
  registrantPhone: string
  registrantEmail: string
  privacyAdmin: boolean
  privacyTech: boolean
  privacyRegistrant: boolean
  contactType: 'PERSON' | 'COMPANY' | 'ASSOCIATION' | 'PUBLIC_BODY' | 'RESELLER'
  verbose: boolean
}

/** The one Route 53 Domains call a purchase makes. Injectable, so a purchase can be tested without AWS. */
export interface DomainRegistrar {
  registerDomain: (input: Parameters<Route53DomainsClient['registerDomain']>[0]) => Promise<{ OperationId?: string }>
}

type ContactType = PurchaseOptions['contactType']

/**
 * The purchase options `config/dns.ts`'s `contactInfo` describes.
 *
 * Countries stay ts-cloud's ISO `CountryCode` union rather than a `string`
 * alias, so a typo in the config fails the typecheck instead of reaching AWS.
 *
 * The admin and tech contacts default to the registrant, field by field.
 * Privacy and auto-renew default to on, but only when unset: they were
 * written `value || fallback || true`, which is `true` whatever the value, so
 * `privacy: false` - which some TLDs require - could not be expressed.
 */
export function purchaseOptionsFromContactInfo(c: Partial<ContactInfo>): PurchaseOptions {
  const admin = c.admin ?? {} as Partial<ContactInfo>
  const tech = c.tech ?? {} as Partial<ContactInfo>
  const privacy = c.privacy ?? true
  const contactType = String(c.contactType || 'PERSON').toUpperCase() as ContactType

  return {
    domain: '',
    years: 1,
    privacy,
    autoRenew: true,
    registrantFirstName: c.firstName ?? '',
    registrantLastName: c.lastName ?? '',
    registrantOrganization: c.organizationName ?? '',
    registrantAddressLine1: c.addressLine1 ?? '',
    registrantAddressLine2: c.addressLine2 ?? '',
    registrantCity: c.city ?? '',
    registrantState: c.state ?? '',
    registrantCountry: c.countryCode as CountryCode,
    registrantZip: c.zip ?? '',
    registrantPhone: c.phoneNumber ?? '',
    registrantEmail: c.email ?? '',
    adminFirstName: admin.firstName || c.firstName || '',
    adminLastName: admin.lastName || c.lastName || '',
    adminOrganization: admin.organizationName || c.organizationName || '',
    adminAddressLine1: admin.addressLine1 || c.addressLine1 || '',
    adminAddressLine2: admin.addressLine2 || c.addressLine2 || '',
    adminCity: admin.city || c.city || '',
    adminState: admin.state || c.state || '',
    adminCountry: (admin.countryCode || c.countryCode) as CountryCode,
    adminZip: admin.zip || c.zip || '',
    adminPhone: admin.phoneNumber || c.phoneNumber || '',
    adminEmail: admin.email || c.email || '',
    techFirstName: tech.firstName || c.firstName || '',
    techLastName: tech.lastName || c.lastName || '',
    techOrganization: tech.organizationName || c.organizationName || '',
    techAddressLine1: tech.addressLine1 || c.addressLine1 || '',
    techAddressLine2: tech.addressLine2 || c.addressLine2 || '',
    techCity: tech.city || c.city || '',
    techState: tech.state || c.state || '',
    techCountry: (tech.countryCode || c.countryCode) as CountryCode,
    techZip: tech.zip || c.zip || '',
    techPhone: tech.phoneNumber || c.phoneNumber || '',
    techEmail: tech.email || c.email || '',
    privacyAdmin: c.privacyAdmin ?? privacy,
    privacyTech: c.privacyTech ?? privacy,
    privacyRegistrant: c.privacyRegistrant ?? privacy,
    contactType,
    verbose: false,
  }
}

/** `buddy domains:purchase` flags that name a registrant field, by the option they set. */
const REGISTRANT_FLAGS: Record<string, keyof PurchaseOptions> = {
  firstName: 'registrantFirstName',
  lastName: 'registrantLastName',
  organization: 'registrantOrganization',
  addressLine1: 'registrantAddressLine1',
  addressLine2: 'registrantAddressLine2',
  city: 'registrantCity',
  state: 'registrantState',
  country: 'registrantCountry',
  zip: 'registrantZip',
  phone: 'registrantPhone',
  email: 'registrantEmail',
}

/**
 * Lay the command line over the options config produced.
 *
 * The registrant flags are spelled for the person typing them -
 * `--first-name`, `--email` - and arrive as `firstName`, `email`, which no
 * purchase option is called, so every one of them was silently ignored. The
 * parser also hands everything over as strings: `--years 2` was `'2'`, and
 * `'false'` is the only way `--no-privacy` survives the trip to an action.
 */
export function applyPurchaseFlags(base: PurchaseOptions, flags: Record<string, unknown>): PurchaseOptions {
  const options: Record<string, unknown> = { ...base }

  for (const [flag, value] of Object.entries(flags)) {
    if (value === undefined || value === null || value === '')
      continue
    if (flag === '__proto__' || flag === 'constructor' || flag === 'prototype')
      continue

    const targetKey = Object.hasOwn(REGISTRANT_FLAGS, flag) ? REGISTRANT_FLAGS[flag]! : flag
    if (!Object.hasOwn(base, targetKey))
      continue

    options[targetKey] = value
  }

  for (const key of ['privacy', 'autoRenew', 'privacyAdmin', 'privacyTech', 'privacyRegistrant', 'verbose'] as const) {
    if (options[key] === 'false')
      options[key] = false
    else if (options[key] === 'true')
      options[key] = true
  }

  // A privacy flag applies to every contact unless one was set on its own.
  if (flags.privacy !== undefined) {
    for (const key of ['privacyAdmin', 'privacyTech', 'privacyRegistrant'] as const) {
      if (flags[key] === undefined)
        options[key] = options.privacy
    }
  }

  const years = Number(options.years)
  options.years = Number.isInteger(years) && years > 0 ? years : 1
  if (typeof options.contactType === 'string')
    options.contactType = options.contactType.toUpperCase()

  return options as unknown as PurchaseOptions
}

/**
 * Register a domain through Route 53 Domains.
 *
 * Awaited, and its outcome returned. This used to hand back `ok(<the pending
 * request>)`, so a caller could only see that the request had been built: the
 * domain action then printed "Domain purchased successfully." and exited the
 * process while the request was still in flight, and an AWS rejection - a
 * taken name, an unsupported TLD, a bad contact - surfaced nowhere.
 *
 * Registration itself completes asynchronously at AWS. The operation id is
 * what Route 53 gives back to follow it.
 */
export async function purchaseDomain(
  domain: string,
  options: PurchaseOptions,
  registrar: DomainRegistrar = new Route53DomainsClient(),
): Promise<Result<{ OperationId: string }, Error>> {
  const contactType = (String(options.contactType || 'PERSON').toUpperCase()) as ContactType

  const formatPhone = (phone: string) =>
    phone.toString().includes('+') ? phone.toString() : `+${phone.toString()}`

  const contact = (prefix: 'admin' | 'registrant' | 'tech') => ({
    FirstName: options[`${prefix}FirstName`],
    LastName: options[`${prefix}LastName`],
    ContactType: contactType,
    OrganizationName: options[`${prefix}Organization`],
    AddressLine1: options[`${prefix}AddressLine1`],
    AddressLine2: options[`${prefix}AddressLine2`],
    City: options[`${prefix}City`],
    State: options[`${prefix}State`],
    CountryCode: options[`${prefix}Country`],
    ZipCode: String(options[`${prefix}Zip`] ?? ''),
    PhoneNumber: formatPhone(options[`${prefix}Phone`] ?? ''),
    Email: options[`${prefix}Email`],
  })

  try {
    const response = await registrar.registerDomain({
      DomainName: domain,
      DurationInYears: options.years || 1,
      AutoRenew: options.autoRenew ?? true,
      AdminContact: contact('admin'),
      RegistrantContact: contact('registrant'),
      TechContact: contact('tech'),
      PrivacyProtectAdminContact: options.privacyAdmin ?? options.privacy ?? true,
      PrivacyProtectRegistrantContact: options.privacyRegistrant ?? options.privacy ?? true,
      PrivacyProtectTechContact: options.privacyTech ?? options.privacy ?? true,
    })

    if (!response?.OperationId)
      return err(new Error(`Route 53 returned no operation id for ${domain}, so the registration cannot be confirmed.`))

    return ok({ OperationId: response.OperationId })
  }
  catch (error: unknown) {
    return err(error instanceof Error ? error : new Error(String(error)))
  }
}

/**
 * The CloudFormation calls the jump-box helpers make. ts-cloud's client by
 * default; a test passes a fake, as `purchaseDomain()` takes its registrar.
 */
export interface StackDescriber {
  describeStacks: (options: { stackName: string }) => Promise<{
    Stacks?: Array<{ StackStatus?: string, Outputs?: Array<{ OutputKey?: string, OutputValue?: string }>, Tags?: Array<{ Key: string, Value: string }> }>
  }>
}

export interface JumpBoxOptions {
  /** The `tsCloud` config. Defaults to the app's `config/cloud.ts`. */
  config?: CloudStackConfig
  /** Builds the CloudFormation client for the stack's region. */
  cloudFormation?: (region: string) => StackDescriber
}

/**
 * Where the app's jump box stands: what `config/cloud.ts` declares, and what
 * the deployed stack has.
 */
export interface JumpBoxState {
  stack: string
  region: string
  /** Whether `infrastructure.jumpBox` asks for one, as ts-cloud reads it. */
  declared: boolean
  /** Whether the stack exists in that region at all. */
  deployed: boolean
  /** The stack's `JumpBoxInstanceId` output, when it has a jump box. */
  instanceId?: string
}

/** The stack output ts-cloud's generator gives the jump box's instance id. */
export const JUMP_BOX_OUTPUT = 'JumpBoxInstanceId'

const JUMP_BOX_CONFIG_HINT = 'Set `infrastructure.jumpBox: true` in the `tsCloud` export of config/cloud.ts (or an object: `{ size, keyName, allowedCidrs, databaseTools, mountEfs }`), then run `buddy deploy`.'

/**
 * Whether the config asks for a jump box - `true`, or an object whose
 * `enabled` is not `false` - exactly as ts-cloud's `generateJumpBox()` reads it.
 */
export function declaresJumpBox(cloud: CloudStackConfig): boolean {
  const jumpBox = cloud.infrastructure?.jumpBox
  if (!jumpBox)
    return false

  return jumpBox === true || jumpBox.enabled !== false
}

/**
 * Reads the jump box from the deployed stack.
 *
 * The jump box is a resource of the app's stack: `infrastructure.jumpBox` in
 * `config/cloud.ts` makes ts-cloud generate the instance, its security group
 * and its SSM role, and publish the instance id as the `JumpBoxInstanceId`
 * output. This reads that output. It used to search EC2 for a `Name` tag of
 * `<stack>/JumpBox`, which neither the generator nor the old `addJumpBox()`
 * (`<stack>-jump-box`) ever wrote, always in us-east-1.
 */
export async function getJumpBoxState(options: JumpBoxOptions = {}): Promise<Result<JumpBoxState, Error>> {
  const cloud = options.config ?? await loadCloudStackConfig()
  const region = await stacksCloudRegion(cloud)
  const cloudFormation = (options.cloudFormation ?? (r => new CloudFormationClient(r)))(region)

  try {
    const stack = await deployedStackName(cloudFormation, cloud)
    const state: JumpBoxState = { stack, region, declared: declaresJumpBox(cloud), deployed: false }
    const deployed = await describeStack(cloudFormation, stack)
    if (!deployed)
      return ok(state)

    state.deployed = true
    state.instanceId = deployed.Outputs?.find(output => output.OutputKey === JUMP_BOX_OUTPUT)?.OutputValue || undefined
    return ok(state)
  }
  catch (error: unknown) {
    return err(error instanceof Error ? error : new Error(String(error)))
  }
}

/**
 * The deployed jump box's instance id, or undefined when the stack has none.
 * Throws when the stack cannot be read, so a credentials or network failure
 * is not reported as "no jump box".
 */
export async function getJumpBoxInstanceId(options: JumpBoxOptions = {}): Promise<string | undefined> {
  const state = await getJumpBoxState(options)
  if (state.isErr)
    throw state.error

  return state.value.instanceId
}

/**
 * What `cloud:add --jump-box` and `cloud:remove --jump-box` found.
 *
 * `done` is true when the stack is already in the state asked for. Otherwise
 * `message` says what to change, since the change is a deploy.
 */
export interface JumpBoxChange {
  done: boolean
  message: string
  state: JumpBoxState
}

function report(done: boolean, state: JumpBoxState, message: string): JumpBoxChange {
  return { done, state, message }
}

function where(state: JumpBoxState): string {
  return `the ${state.stack} stack (${state.region})`
}

/**
 * Reports how to get a jump box. It does not create one.
 *
 * The instance belongs to the stack, so making it outside CloudFormation would
 * leave a resource the next deploy does not know about. This used to call
 * RunInstances itself, and could never get there: it refused when a jump box
 * existed, then read the security group from the existing jump box. Past
 * that, it named one account's subnet and AMI, in us-east-1, and cloned the
 * framework repository over the app's EFS mount.
 */
export async function addJumpBox(options: JumpBoxOptions = {}): Promise<Result<JumpBoxChange, string>> {
  const result = await getJumpBoxState(options)
  if (result.isErr)
    return err(`Could not read the jump box from the deployed stack: ${result.error.message}`)

  const state = result.value
  if (state.instanceId)
    return ok(report(true, state, `${where(state)} already has a jump box, ${state.instanceId}. Connect with \`buddy cloud --ssh\`.`))

  if (state.declared) {
    const missing = state.deployed ? 'has not been deployed with it yet' : 'is not deployed'
    return ok(report(false, state, `config/cloud.ts declares a jump box, but ${where(state)} ${missing}. Run \`buddy deploy\` to create it.`))
  }

  return ok(report(false, state, `${where(state)} has no jump box. ${JUMP_BOX_CONFIG_HINT}`))
}

/**
 * Reports how to remove the jump box. It does not terminate it.
 *
 * Terminating a stack-owned instance directly leaves CloudFormation describing
 * an instance that is gone, and the next update fails or recreates it. Removing
 * it from the config and deploying deletes it, with its security group and role.
 */
export async function deleteJumpBox(options: JumpBoxOptions = {}): Promise<Result<JumpBoxChange, string>> {
  const result = await getJumpBoxState(options)
  if (result.isErr)
    return err(`Could not read the jump box from the deployed stack: ${result.error.message}`)

  const state = result.value

  if (!state.instanceId) {
    const pending = state.declared ? ' config/cloud.ts still declares one, so the next `buddy deploy` creates it; remove `infrastructure.jumpBox` to keep it gone.' : ''
    return ok(report(true, state, `${where(state)} has no jump box.${pending}`))
  }

  if (state.declared)
    return ok(report(false, state, `${where(state)} has a jump box, ${state.instanceId}. Remove \`infrastructure.jumpBox\` from the \`tsCloud\` export of config/cloud.ts (or set \`enabled: false\`), then run \`buddy deploy\`; CloudFormation deletes the instance, its security group and its role.`))

  return ok(report(false, state, `${where(state)} still has a jump box, ${state.instanceId}, though config/cloud.ts no longer declares one. Run \`buddy deploy\` to remove it.`))
}

/**
 * Resolve the target stack's normalized project name and stack name for
 * strictly scoping destructive AWS cleanup operations.
 */
async function resolveStackScope(cloud?: CloudStackConfig): Promise<{ projectName: string, stackName: string }> {
  const resolved = cloud ?? await loadCloudStackConfig()
  const projectName = (resolved.project?.name || config.app.name || 'stacks').trim().toLowerCase()
  const stackName = stackNameFor(projectName, currentStackEnvironment(), resolved)
  return { projectName, stackName }
}

/**
 * Strict stack-prefix matcher for S3 buckets and Lambda functions.
 * Prevents destructive helpers from touching unrelated resources in the same
 * AWS account that happen to contain the substring "stacks".
 */
export function matchesStackResourceName(name: string | undefined, projectName: string, stackName: string): boolean {
  if (!name) return false

  const lower = name.toLowerCase()
  const proj = projectName.toLowerCase()
  const stack = stackName.toLowerCase()
  return (
    lower === stack
    || lower.startsWith(`${stack}-`)
    || lower.startsWith(`${stack}_`)
    || lower === proj
    || lower.startsWith(`${proj}-`)
    || lower.startsWith(`${proj}_`)
  )
}

function matchesLogGroupName(logGroupName: string | undefined, projectName: string, stackName: string): boolean {
  if (!logGroupName) return false

  const lower = logGroupName.toLowerCase()
  const proj = projectName.toLowerCase()
  const stack = stackName.toLowerCase()
  if (matchesStackResourceName(lower, proj, stack)) return true
  if (lower.startsWith(`/${proj}/`) || lower.startsWith(`/${stack}/`)) return true
  // Standard AWS service log groups: /aws/lambda/<project>-..., /aws/ecs/<stack>-..., etc.
  const awsServiceMatch = /^\/aws\/[a-z0-9-]+\/(.+)$/i.exec(lower)
  if (awsServiceMatch && matchesStackResourceName(awsServiceMatch[1], proj, stack))
    return true

  return false
}

function matchesParameterName(paramName: string | undefined, projectName: string, stackName: string): boolean {
  if (!paramName) return false

  const lower = paramName.toLowerCase()
  const proj = projectName.toLowerCase()
  const stack = stackName.toLowerCase()
  return (
    lower === `/${proj}`
    || lower.startsWith(`/${proj}/`)
    || lower === `/${stack}`
    || lower.startsWith(`/${stack}/`)
    || matchesStackResourceName(lower, proj, stack)
  )
}

function isParameterNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false

  const err = error as { name?: unknown, code?: unknown, message?: unknown }
  const name = typeof err.name === 'string' ? err.name : ''
  const code = typeof err.code === 'string' ? err.code : ''
  const message = typeof err.message === 'string' ? err.message : ''
  return (
    name === 'ParameterNotFound'
    || code === 'ParameterNotFound'
    || /ParameterNotFound/i.test(message)
  )
}

export interface IamCleanupOptions {
  client?: () => Pick<
    IAMClient,
    'listUsers' | 'listAttachedUserPolicies' | 'detachUserPolicy' | 'listAccessKeys' | 'deleteAccessKey' | 'deleteUser'
  >
}

export interface LogGroupCleanupOptions extends RegionalOptions<Pick<CloudWatchLogsClient, 'describeLogGroups'>> {
  regions?: string[]
  /** Sweep every AWS region only when explicitly requested. Defaults to the configured stack region only. */
  allRegions?: boolean
  deleteLogGroup?: (region: string, logGroupName: string) => Promise<unknown>
}

export async function deleteIamUsers(teamName?: string, options: IamCleanupOptions = {}): Promise<Result<string, string>> {
  const resolvedTeam = slug(teamName || config.team.name || '').trim()
  if (!resolvedTeam)
    return err('Cannot delete IAM users: team name is not configured')

  // IAM is global; its endpoint is us-east-1 whatever region the stack is in.
  const iam = options.client ? options.client() : new IAMClient('us-east-1')
  const allUsers: unknown[] = []
  let marker: string | undefined

  do {
    const data = await iam.listUsers(marker ? { Marker: marker } as never : undefined) as {
      Users?: unknown[]
      IsTruncated?: boolean
      Marker?: string
    }
    if (data.Users?.length)
      allUsers.push(...data.Users)
    marker = data.IsTruncated ? data.Marker : undefined
  } while (marker)

  const teamLower = resolvedTeam.toLowerCase()
  const users = allUsers.filter((user: unknown) => {
    const u = user as Record<string, unknown>
    const userNameLower = (u.UserName as string | undefined)?.toLowerCase()
    if (!userNameLower || userNameLower === 'stacks' || userNameLower === teamLower)
      return false

    return userNameLower.startsWith(`${teamLower}-`) || userNameLower.startsWith(`${teamLower}_`)
  })

  if (users.length === 0)
    return ok(`No Stacks IAM users found for team ${resolvedTeam}`)

  const promises = users.map(async (user: unknown) => {
    const u = user as Record<string, unknown>
    const userName = (u.UserName as string) || ''

    log.info(`Deleting IAM user: ${userName}`)

    // Paginate all policies attached to the user
    const attachedPolicies: Array<Record<string, unknown>> = []
    let policyMarker: string | undefined

    do {
      const policies = await iam.listAttachedUserPolicies({
        UserName: userName,
        ...(policyMarker ? { Marker: policyMarker } : {}),
      } as Parameters<typeof iam.listAttachedUserPolicies>[0]) as {
        AttachedPolicies?: Array<Record<string, unknown>>
        IsTruncated?: boolean
        Marker?: string
      }
      if (policies.AttachedPolicies?.length)
        attachedPolicies.push(...policies.AttachedPolicies)
      policyMarker = policies.IsTruncated ? policies.Marker : undefined
    } while (policyMarker)

    // Detach each policy with bounded concurrency
    for (let i = 0; i < attachedPolicies.length; i += 20) {
      await Promise.all(
        attachedPolicies.slice(i, i + 20).map(p => iam.detachUserPolicy({
          UserName: userName,
          PolicyArn: (p.PolicyArn as string) || '',
        })),
      )
    }

    // Paginate all access keys for the user
    const allAccessKeys: Array<Record<string, unknown>> = []
    let keyMarker: string | undefined

    do {
      const accessKeys = await iam.listAccessKeys({
        UserName: userName,
        ...(keyMarker ? { Marker: keyMarker } : {}),
      } as Parameters<typeof iam.listAccessKeys>[0]) as unknown as {
        AccessKeyMetadata?: Array<Record<string, unknown>>
        IsTruncated?: boolean
        Marker?: string
      }
      if (accessKeys.AccessKeyMetadata?.length)
        allAccessKeys.push(...accessKeys.AccessKeyMetadata)
      keyMarker = accessKeys.IsTruncated ? accessKeys.Marker : undefined
    } while (keyMarker)

    // Delete each access key with bounded concurrency
    for (let i = 0; i < allAccessKeys.length; i += 20) {
      await Promise.all(
        allAccessKeys.slice(i, i + 20).map(k => iam.deleteAccessKey({
          UserName: userName,
          AccessKeyId: (k.AccessKeyId as string) || '',
        })),
      )
    }

    // Now delete the user
    return iam.deleteUser({ UserName: userName })
  })

  try {
    await Promise.all(promises)
  }
  catch (error) {
    console.error(error)
    return err(handleError('Error deleting Stacks IAM users').message)
  }

  return ok(`Stacks IAM users deleted for team ${resolvedTeam}`)
}

export async function deleteStacksBuckets(options: RegionalOptions<S3Client> = {}): Promise<Result<string, string | Error>> {
  try {
    const { projectName, stackName } = await resolveStackScope(options.config)
    const s3 = (options.client ?? (r => new S3Client(r)))(await stacksCloudRegion(options.config))
    const data = await s3.listBuckets()

    if (!data.Buckets)
      return err('No stacks buckets found') as unknown as Result<string, string | Error>

    const stacksBuckets = data.Buckets.filter(bucket => matchesStackResourceName(bucket.Name, projectName, stackName))
    if (stacksBuckets.length === 0)
      return ok('No stacks buckets found')

    const promises = stacksBuckets.map(async (bucket) => {
      const bucketName = bucket.Name || ''

      log.info(`Deleting bucket ${bucketName}...`)

      const runWithConcurrency = async <T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> => {
        for (let i = 0; i < items.length; i += limit) {
          await Promise.all(items.slice(i, i + limit).map(fn))
        }
      }

      log.info(`Deleting bucket ${bucketName} versions and objects...`)

      try {
        // Delete all versions and delete markers first (also covers unversioned current
        // objects without generating extra delete markers on versioned buckets).
        let keyMarker: string | undefined
        let versionIdMarker: string | undefined
        let hasMore = true
        let deletedAnyVersions = false

        const deleteVersionBatch = async (items: Array<{ Key: string, VersionId?: string }>): Promise<void> => {
          if (items.length === 0) return

          for (let i = 0; i < items.length; i += 1000) {
            const chunk = items.slice(i, i + 1000)

            if (typeof s3.deleteObjectVersions === 'function') {
              await s3.deleteObjectVersions(bucketName, chunk)
            }
            else {
              await runWithConcurrency(chunk, 25, item =>
                (s3.deleteObject as unknown as (b: string, k: string, v?: string) => Promise<unknown>)(
                  bucketName,
                  item.Key,
                  item.VersionId,
                ))
            }
          }
        }

        if (typeof s3.listObjectVersions === 'function') {
          while (hasMore) {
            const versions = await s3.listObjectVersions({
              bucket: bucketName,
              keyMarker,
              versionIdMarker,
            })

            // Delete versions in this batch (must include VersionId so versioned buckets actually empty)
            if (versions.versions && versions.versions.length > 0) {
              const versionItems = versions.versions
                .map((version: unknown) => {
                  const v = version as Record<string, unknown>
                  const key = (v.Key as string) || ''
                  const versionId = v.VersionId as string | undefined
                  return key ? { Key: key, ...(versionId ? { VersionId: versionId } : {}) } : null
                })
                .filter((item): item is { Key: string, VersionId?: string } => item !== null)
              await deleteVersionBatch(versionItems)
              deletedAnyVersions = true
              log.info(`Deleted ${versions.versions.length} versions from bucket ${bucketName}`)
            }

            // Delete delete markers in this batch
            if (versions.deleteMarkers && versions.deleteMarkers.length > 0) {
              const markerItems = versions.deleteMarkers
                .map((marker: unknown) => {
                  const m = marker as Record<string, unknown>
                  const key = (m.Key as string) || ''
                  const versionId = m.VersionId as string | undefined
                  return key ? { Key: key, ...(versionId ? { VersionId: versionId } : {}) } : null
                })
                .filter((item): item is { Key: string, VersionId?: string } => item !== null)
              await deleteVersionBatch(markerItems)
              deletedAnyVersions = true
              log.info(`Deleted ${versions.deleteMarkers.length} delete markers from bucket ${bucketName}`)
            }

            // Check if there are more items
            hasMore = !!versions.nextKeyMarker
            keyMarker = versions.nextKeyMarker
            versionIdMarker = versions.nextVersionIdMarker
          }
        }

        // Fall back to unversioned listObjects only if listObjectVersions found nothing
        // (e.g. S3-compatible mock stubs that only implement listObjects).
        if (!deletedAnyVersions && typeof s3.listObjects === 'function') {
          let continuationToken: string | undefined
          let hasMoreObjects = true

          while (hasMoreObjects) {
            const objects = await s3.listObjects({
              bucket: bucketName,
              continuationToken,
            })

            if (objects.objects && objects.objects.length > 0) {
              log.info(`Deleting ${objects.objects.length} objects from bucket ${bucketName}...`)
              await runWithConcurrency(objects.objects, 25, (object: unknown) => {
                const o = object as Record<string, unknown>
                return s3.deleteObject(bucketName, (o.Key as string) || '')
              }).catch((error: unknown) => {
                log.error(`Failed to delete objects from bucket ${bucketName}:`, error)
                throw error
              })
            }

            hasMoreObjects = !!objects.nextContinuationToken
            continuationToken = objects.nextContinuationToken
          }
        }

        log.info(`Finished deleting all objects and versions from bucket ${bucketName}`)

        // If the bucket has uncompleted multipart uploads, abort them with bounded concurrency
        const uploads = await s3.listMultipartUploads(bucketName)

        if (uploads && uploads.length > 0) {
          log.info('Aborting bucket multipart uploads...')

          await runWithConcurrency(uploads, 25, (upload: unknown) => {
            const u = upload as Record<string, unknown>
            return s3.abortMultipartUpload(
              bucketName,
              (u.Key as string) || '',
              (u.UploadId as string) || '',
            )
          })

          log.info(`Finished aborting multipart uploads from bucket ${bucketName}`)
        }

        await s3.deleteBucket(bucketName)

        log.info(`Bucket ${bucketName} deleted`)
      }
      catch (error) {
        log.error(`Error deleting bucket ${bucketName}:`, error)
        throw error
      }
    })

    await Promise.all(promises)

    return ok('Stacks buckets deleted')
  }
  catch (error) {
    return err(handleError('Error deleting stacks buckets', error)) as unknown as Result<string, string | Error>
  }
}

/**
 * Deletes the app's retained Lambda functions: in the stack's region, and in
 * us-east-1, where Lambda@Edge functions have to live and where CloudFront
 * leaves its replicas behind after the stack is gone. It looked only in
 * us-east-1, so an app deployed anywhere else kept its regional functions.
 */
export async function deleteStacksFunctions(options: RegionalOptions<Pick<LambdaClient, 'listFunctions' | 'deleteFunction'>> = {}): Promise<Result<string, string>> {
  const { projectName, stackName } = await resolveStackScope(options.config)
  const client = options.client ?? (r => new LambdaClient(r))
  const regions = [...new Set([await stacksCloudRegion(options.config), 'us-east-1'])]

  const targets: Array<{ lambda: ReturnType<typeof client>, name: string }> = []

  for (const region of regions) {
    const lambda = client(region)
    let marker: string | undefined

    do {
      const data = await lambda.listFunctions(marker ? { Marker: marker } as never : undefined) as {
        Functions?: unknown[]
        NextMarker?: string
      }

      for (const func of data.Functions ?? []) {
        const name = (func as Record<string, unknown>).FunctionName as string | undefined
        if (name && matchesStackResourceName(name, projectName, stackName))
          targets.push({ lambda, name })
      }

      marker = data.NextMarker
    } while (marker)
  }

  if (targets.length === 0)
    return ok('No stacks functions found')

  try {
    await Promise.all(targets.map(({ lambda, name }) => lambda.deleteFunction(name)))
  }
  catch (error) {
    const e = error as Error

    if (e.message.includes('it is a replicated function')) {
      log.info('Function is replicated, skipping...')
      return ok('CloudFront is still deleting the some functions. Try again later.')
    }

    return err(handleError('Error deleting stacks functions', e).message)
  }

  return ok('Stacks functions deleted')
}

export async function deleteLogGroups(options: LogGroupCleanupOptions = {}): Promise<Result<string, Error>> {
  try {
    const { projectName, stackName } = await resolveStackScope(options.config)
    const regions: string[] = []

    if (options.regions && options.regions.length > 0) {
      regions.push(...options.regions)
    }
    else if (options.allRegions) {
      // Use raw EC2 API call for describeRegions only when caller explicitly requests allRegions
      const regionsResult = await ec2Request(await stacksCloudRegion(options.config), 'DescribeRegions')
      const regionSet = regionsResult.regionInfo as unknown as Record<string, unknown>
      const regionItems = (regionSet?.item ?? regionsResult.Regions ?? regionsResult.regionSet ?? []) as unknown as Array<Record<string, unknown>>

      if (Array.isArray(regionItems)) {
        for (const r of regionItems) {
          const name = (r.regionName ?? r.RegionName) as string | undefined
          if (name)
            regions.push(name)
        }
      }
    }
    else {
      regions.push(await stacksCloudRegion(options.config))
    }

    const clientFactory = options.client ?? (r => new CloudWatchLogsClient(r))
    const deleteGroup = options.deleteLogGroup ?? ((region, logGroupName) => cwlRequest(region, 'DeleteLogGroup', { logGroupName }))

    for (const region of regions) {
      const client = clientFactory(region)
      let nextToken: string | undefined

      do {
        const logGroups = await client.describeLogGroups(nextToken ? { nextToken } as never : undefined) as {
          logGroups?: Array<{ logGroupName?: string }>
          nextToken?: string
        }

        if (logGroups?.logGroups) {
          for (const group of logGroups.logGroups) {
            if (group.logGroupName && matchesLogGroupName(group.logGroupName, projectName, stackName)) {
              await deleteGroup(region, group.logGroupName)
            }
          }
        }

        nextToken = logGroups?.nextToken
      } while (nextToken)
    }

    return ok('Log groups deleted in all regions')
  }
  catch (error) {
    return err(handleError('Error deleting log groups', error))
  }
}

export async function deleteParameterStore(options: RegionalOptions<Pick<SSMClient, 'describeParameters' | 'deleteParameter'>> = {}): Promise<Result<string, string>> {
  try {
    const { projectName, stackName } = await resolveStackScope(options.config)
    const ssm = (options.client ?? (r => new SSMClient(r)))(await stacksCloudRegion(options.config))

    const targets: string[] = []
    let found = false
    let nextToken: string | undefined

    do {
      const data = await ssm.describeParameters(nextToken ? { NextToken: nextToken } as never : undefined) as {
        Parameters?: Array<{ Name?: string }>
        NextToken?: string
      }

      for (const param of data.Parameters ?? []) {
        found = true
        if (param.Name && matchesParameterName(param.Name, projectName, stackName))
          targets.push(param.Name)
      }

      nextToken = data.NextToken
    } while (nextToken)

    if (!targets.length)
      return ok(found ? 'No stacks parameters found' : 'No parameters found')

    await Promise.all(targets.map(Name => ssm.deleteParameter({ Name })))
    return ok('Parameter store deleted')
  }
  catch (error) {
    return err(handleError('Error deleting parameter store', error as Error).message)
  }
}

function matchesNetworkScope(resource: unknown, projectName: string, stackName: string): boolean {
  const tags = (resource as { Tags?: Array<{ Key?: string, Value?: unknown }> }).Tags
  const owner = tags?.find(tag => tag.Key === 'aws:cloudformation:stack-name')
  if (owner)
    return owner.Value === stackName

  return tags?.some(tag => tag.Key === 'Name' && typeof tag.Value === 'string'
    && tag.Value.toLowerCase().startsWith(`${projectName}-`)) ?? false
}

export async function deleteVpcs(options: Ec2CleanupOptions = {}): Promise<Result<string, Error>> {
  const resolved = options.config ?? await loadCloudStackConfig()
  const region = await stacksCloudRegion(resolved)
  const { projectName } = await resolveStackScope(resolved)
  const stackName = await stacksCloudName(resolved)
  const ec2 = (options.client ?? (r => new EC2Client(r)))(region)
  const request = options.request ?? ec2Request

  try {
    const { Vpcs } = await ec2.describeVpcs()

    if (!Vpcs || Vpcs.length === 0) {
      return ok('No VPCs found')
    }

    const vpcsToDel = Vpcs.filter(resource => matchesNetworkScope(resource, projectName, stackName))

    if (vpcsToDel.length === 0) {
      return ok(`No VPCs found matching stack scope: ${stackName}`)
    }

    // Delete each matching VPC using raw EC2 API call
    for (const vpc of vpcsToDel) {
      if (vpc.VpcId) {
        await request(region, 'DeleteVpc', { VpcId: vpc.VpcId })
        log.info(`Deleted VPC: ${vpc.VpcId} (${stackName})`)
      }
    }

    return ok(`Deleted ${vpcsToDel.length} VPCs matching stack scope: ${stackName}`)
  }
  catch (error) {
    return err(handleError(`Error deleting VPCs: ${error}`))
  }
}

export async function deleteCdkRemnants(): Promise<Result<string, Error>> {
  try {
    await Bun.$`rm -rf ${p.cloudPath('cdk.out/')} ${p.cloudPath('cdk.context.json')}`.text()
    return ok('CDK remnants deleted')
  }
  catch (error) {
    return err(handleError('Error deleting CDK remnants', error))
  }
}

export async function deleteSubnets(options: Ec2CleanupOptions = {}): Promise<Result<string, Error>> {
  const resolved = options.config ?? await loadCloudStackConfig()
  const region = await stacksCloudRegion(resolved)
  const { projectName } = await resolveStackScope(resolved)
  const stackName = await stacksCloudName(resolved)
  const ec2 = (options.client ?? (r => new EC2Client(r)))(region)
  const request = options.request ?? ec2Request

  try {
    const { Subnets } = await ec2.describeSubnets()

    if (!Subnets || Subnets.length === 0) {
      return ok('No subnets found')
    }

    const subnetsToDel = Subnets.filter(resource => matchesNetworkScope(resource, projectName, stackName))

    if (subnetsToDel.length === 0) {
      return ok(`No subnets found matching stack scope: ${stackName}`)
    }

    // Delete dependencies and subnets
    for (const subnet of subnetsToDel) {
      if (subnet.SubnetId) {
        // Describe network interfaces in the subnet using raw EC2 API call
        const niResult = await request(region, 'DescribeNetworkInterfaces', {
          'Filter.1.Name': 'subnet-id',
          'Filter.1.Value.1': subnet.SubnetId,
        })
        const niSet = niResult.networkInterfaceSet as unknown as Record<string, unknown> | undefined
        const rawItems = niSet?.item
        const networkInterfaces = (Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : []) as Array<Record<string, unknown>>

        // Delete network interfaces
        for (const ni of networkInterfaces) {
          const niId = ni.networkInterfaceId as string | undefined

          if (niId) {
            const attachment = ni.attachment as Record<string, unknown> | undefined
            // If the network interface is attached to an instance, terminate the instance
            if (attachment?.instanceId) {
              await ec2.terminateInstances([attachment.instanceId as string])
              log.info(`Terminated instance: ${attachment.instanceId}`)

              // Wait for the instance to terminate
              await new Promise(resolve => setTimeout(resolve, 60000))
            }

            // Detach the network interface if it's attached
            if (attachment?.attachmentId) {
              await request(region, 'DetachNetworkInterface', {
                AttachmentId: attachment.attachmentId as string,
                Force: 'true',
              })
              log.info(`Detached network interface: ${niId}`)

              // Wait for the detachment to complete
              await new Promise(resolve => setTimeout(resolve, 10000))
            }

            // Delete the network interface
            await request(region, 'DeleteNetworkInterface', { NetworkInterfaceId: niId })
            log.info(`Deleted network interface: ${niId}`)
          }
        }

        // Delete the subnet using raw EC2 API call
        await request(region, 'DeleteSubnet', { SubnetId: subnet.SubnetId })
        log.info(`Deleted subnet: ${subnet.SubnetId} (${subnet.Tags?.find((tag: unknown) => (tag as Record<string, unknown>).Key === 'Name')?.Value})`)
      }
    }

    return ok(`Deleted ${subnetsToDel.length} subnets matching stack scope: ${stackName}`)
  }
  catch (error) {
    return err(handleError(`Error deleting subnets: ${error}`))
  }
}

export async function hasBeenDeployed(options: RegionalOptions<Pick<S3Client, 'listBuckets'>> = {}): Promise<Result<boolean, Error>> {
  const s3 = (options.client ?? (r => new S3Client(r)))(await stacksCloudRegion(options.config))

  try {
    const { projectName, stackName } = await resolveStackScope(options.config)
    const response = await s3.listBuckets()

    return ok(
      response.Buckets?.some(bucket => matchesStackResourceName(bucket.Name, projectName, stackName))
      || false,
    )
  }
  catch (error) {
    console.error(error)
    return err(handleError('Error checking if the app has been deployed'))
  }
}

async function listAllStacks(
  cloudFormation: Pick<CloudFormationClient, 'listStacks'>,
  statuses: string[],
): Promise<Array<Record<string, unknown>>> {
  const summaries: Array<Record<string, unknown>> = []
  let nextToken: string | undefined

  do {
    const data = await (cloudFormation.listStacks as unknown as (s: string[], token?: string) => Promise<{
      StackSummaries?: Array<Record<string, unknown>>
      NextToken?: string
    }>)(statuses, nextToken)
    if (data.StackSummaries?.length)
      summaries.push(...data.StackSummaries)
    nextToken = data.NextToken
  } while (nextToken)
  return summaries
}

export async function isFirstDeployment(options: RegionalOptions<Pick<CloudFormationClient, 'listStacks'> & StackDescriber> = {}): Promise<boolean> {
  const cloud = options.config ?? await loadCloudStackConfig()
  const cloudFormation = (options.client ?? (r => new CloudFormationClient(r)))(await stacksCloudRegion(cloud))
  const stackName = await deployedStackName(cloudFormation, cloud)
  const summaries = await listAllStacks(cloudFormation, ['CREATE_COMPLETE', 'UPDATE_COMPLETE'])
  const isStacksCloudPresent = summaries.some(s => s.StackName === stackName)

  return !isStacksCloudPresent
}

/**
 * Whether the app's stack is in a failed state.
 *
 * True when it is listed among the failed statuses. This returned the
 * negation - "not among the failed stacks" - so a failed stack read as
 * healthy and a healthy one as failed.
 */
export async function isFailedState(options: RegionalOptions<Pick<CloudFormationClient, 'listStacks'> & StackDescriber> = {}): Promise<boolean> {
  const cloud = options.config ?? await loadCloudStackConfig()
  const cloudFormation = (options.client ?? (r => new CloudFormationClient(r)))(await stacksCloudRegion(cloud))
  const stackName = await deployedStackName(cloudFormation, cloud)
  const summaries = await listAllStacks(cloudFormation, ['CREATE_FAILED', 'UPDATE_FAILED', 'ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'])
  return summaries.some(s => s.StackName === stackName)
}

/** The CloudFormation call `buddy cloud --diff` makes. */
export interface TemplateReader extends StackDescriber {
  getTemplate: (stackName: string) => Promise<{ TemplateBody?: string }>
}

/** How the generated template compares with the deployed stack's. */
export interface StackTemplateDiff {
  stack: string
  region: string
  /** Whether the stack exists in that region. */
  deployed: boolean
  /** Whether the two templates differ, as data rather than as text. */
  changed: boolean
  deployedBytes: number
  localBytes: number
}

/**
 * Compares a freshly generated template with the one deployed.
 *
 * `buddy cloud --diff` and `cloud:diff` asked for the stack
 * `<project.slug>-<env>` in AWS_REGION or us-east-1; `buddy deploy` creates
 * `<project.name>-cloud` in the configured region, so the diff never found it
 * and reported the whole template as new. Any error read as "not deployed",
 * credentials included. And it compared text, so the deploy's compact JSON
 * never equalled the generator's indented JSON even when nothing had changed.
 */
export async function diffStackTemplate(localTemplate: string, options: RegionalOptions<TemplateReader> = {}): Promise<Result<StackTemplateDiff, Error>> {
  const cloud = options.config ?? await loadCloudStackConfig()
  const region = await stacksCloudRegion(cloud)
  const cloudFormation = (options.client ?? (r => new CloudFormationClient(r)))(region)

  let stack: string
  let deployedTemplate: string | undefined

  try {
    stack = await deployedStackName(cloudFormation, cloud)
  }
  catch (error: unknown) {
    return err(error instanceof Error ? error : new Error(String(error)))
  }

  try {
    deployedTemplate = (await cloudFormation.getTemplate(stack)).TemplateBody
  }
  catch (error: unknown) {
    if (!isMissingStackError(error))
      return err(error instanceof Error ? error : new Error(String(error)))
  }

  const deployed = typeof deployedTemplate === 'string'
  let changed = true

  if (deployed) {
    try {
      changed = !Bun.deepEquals(JSON.parse(deployedTemplate as string), JSON.parse(localTemplate))
    }
    catch {
      // A YAML template, or one that is not JSON at all: compare the text.
      changed = deployedTemplate !== localTemplate
    }
  }

  return ok({
    stack,
    region,
    deployed,
    changed,
    deployedBytes: deployed ? Buffer.byteLength(deployedTemplate as string) : 0,
    localBytes: Buffer.byteLength(localTemplate),
  })
}

export async function getOrCreateTimestamp(options: RegionalOptions<Pick<SSMClient, 'getParameter' | 'putParameter'>> = {}): Promise<string> {
  const { stackName } = await resolveStackScope(options.config)
  const parameterName = `/stacks/${stackName}/timestamp`
  const ssm = (options.client ?? (r => new SSMClient(r)))(await stacksCloudRegion(options.config))

  let needsCreate = false

  try {
    const response = await ssm.getParameter({ Name: parameterName })
    const timestamp = response.Parameter ? response.Parameter.Value : undefined
    if (timestamp)
      return timestamp

    needsCreate = true
  }
  catch (error: unknown) {
    if (!isParameterNotFoundError(error))
      throw error

    needsCreate = true
  }

  if (needsCreate) {
    const timestamp = new Date().getTime().toString()
    log.debug(`Creating timestamp parameter ${parameterName} with value ${timestamp}`)

    await ssm.putParameter({
      Name: parameterName,
      Value: timestamp,
      Type: 'String',
    })

    return timestamp
  }

  throw new Error('Unable to resolve timestamp parameter')
}

// Resolve the CloudFront distribution ID from the current CloudFormation stack outputs
export async function getCloudFrontDistributionId(options: RegionalOptions<Pick<CloudFormationClient, 'describeStacks'>> = {}): Promise<string> {
  try {
    const region = await stacksCloudRegion(options.config)
    const cfn = (options.client ?? (r => new CloudFormationClient(r)))(region)
    const stackName = await deployedStackName(cfn, options.config)
    const result = await cfn.describeStacks({ stackName })
    const outputs = result.Stacks?.[0]?.Outputs ?? []
    const match = outputs.find(o =>
      o.OutputKey === 'CloudFrontDistributionId'
      || o.OutputKey === 'DistributionId'
      || o.OutputKey?.endsWith('DistributionId'),
    )
    return match?.OutputValue ?? ''
  }
  catch {
    return ''
  }
}
