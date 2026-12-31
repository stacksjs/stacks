/**
 * Compliance Governance Library & Catalog for SOC 2, HIPAA, and GDPR.
 *
 * Pure, zero-I/O catalog powering both CLI / evidence workflows and the
 * Stacks Admin Panel (`/security/compliance`) with:
 * - Written Policy Templates mapped to framework criteria and automated checks
 * - Cross-framework Criteria Coverage Explorer (SOC 2, HIPAA, GDPR)
 * - Dynamic Risk Assessment Register evaluated against live check results
 * - Third-Party Subprocessor & Vendor Risk Register detected from app config
 * - Personnel Training & Organizational Readiness Tasks
 */
import type { ComplianceCheckResult, ComplianceStandard, ComplianceStatus } from './types'
import { COMPLIANCE_CHECKS } from './checks'
import { CLOUD_COMPLIANCE_CHECKS } from './cloud'
import { EVIDENCE_ITEMS, evidenceCriteria } from './evidence'

export type PolicyCategory =
  | 'Security Governance'
  | 'Identity & Access'
  | 'Cryptography'
  | 'Data Governance'
  | 'Incident Management'
  | 'Availability & Resilience'
  | 'Engineering Operations'
  | 'Third-Party Risk'
  | 'Privacy & GDPR'
  | 'People & Operations'

export interface CompliancePolicyTemplate {
  id: string
  title: string
  category: PolicyCategory
  ownerRole: string
  reviewCadence: string
  summary: string
  soc2: readonly string[]
  hipaa: readonly string[]
  gdpr: readonly string[]
  /** Automated `compliance:check` IDs that enforce technical parts of this policy. */
  relatedChecks: readonly string[]
  keyRequirements: readonly string[]
  sections: ReadonlyArray<{ heading: string, body: string }>
}

export interface PolicyRenderOptions {
  appName?: string
  companyName?: string
  effectiveDate?: string
}

export interface ComplianceCriterionSpec {
  code: string
  standard: ComplianceStandard
  domain: string
  title: string
  summary: string
}

export type CriterionCoverageStatus = 'covered' | 'attention' | 'manual' | 'policy-only'

export interface ComplianceCriterionCoverage extends ComplianceCriterionSpec {
  status: CriterionCoverageStatus
  checks: Array<{ id: string, title: string, status: ComplianceStatus }>
  evidenceFiles: string[]
  policyIds: string[]
}

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type RiskMitigationStatus = 'mitigated' | 'partial' | 'exposed' | 'policy-driven'

export interface ComplianceRiskTemplate {
  id: string
  title: string
  category: string
  threat: string
  likelihood: 'low' | 'medium' | 'high'
  impact: 'medium' | 'high' | 'critical'
  inherentScore: number
  mitigatingChecks: readonly string[]
  relatedPolicies: readonly string[]
  soc2: readonly string[]
  hipaa: readonly string[]
  gdpr: readonly string[]
  treatmentPlan: string
}

export interface EvaluatedComplianceRisk extends ComplianceRiskTemplate {
  mitigationStatus: RiskMitigationStatus
  residualLevel: RiskLevel
  passingChecks: string[]
  failingChecks: string[]
  manualChecks: string[]
}

export interface CompliancePersonnelTask {
  id: string
  title: string
  category: 'Onboarding' | 'Annual Training' | 'Recurring Review' | 'Resilience Drill'
  cadence: string
  audience: string
  evidenceExpected: string
  cliCommand?: string
  soc2: readonly string[]
  hipaa: readonly string[]
  gdpr: readonly string[]
}

export interface StackIntegrationSignals {
  databaseDriver?: string
  cacheDriver?: string
  emailDriver?: string
  paymentDriver?: string
  aiProvider?: string | null
  searchDriver?: string
  storageDriver?: string
  cloudDriver?: string
  queueDriver?: string
}

export interface ComplianceVendorEntry {
  id: string
  name: string
  category: string
  active: boolean
  detectedFrom: string | null
  riskTier: 'low' | 'medium' | 'high' | 'critical'
  dataCategories: readonly string[]
  agreementsRequired: readonly string[]
  reviewCadence: string
  dueDiligenceChecklist: readonly string[]
}

export const COMPLIANCE_POLICIES: readonly CompliancePolicyTemplate[] = Object.freeze([
  {
    id: 'information-security-policy',
    title: 'Information Security Policy',
    category: 'Security Governance',
    ownerRole: 'Security Lead / CTO',
    reviewCadence: 'Annual',
    summary: 'Establishes organizational security governance, risk management responsibilities, control ownership, and compliance enforcement across environments.',
    soc2: ['CC1.1', 'CC2.1', 'CC3.1', 'CC6.1'],
    hipaa: ['164.308(a)(1)(ii)(A)', '164.308(a)(1)(ii)(D)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(2)', 'Art. 25(1)', 'Art. 32(1)(d)'],
    relatedChecks: ['app-key', 'env-encrypted', 'audit-trail'],
    keyRequirements: [
      'Designate an executive security owner and Data Protection Officer (DPO) where required.',
      'Enable the appropriate `config/compliance.ts` profile (`soc2`, `hipaa`, or `gdpr`) in production.',
      'Run `buddy compliance:check` in CI and collect periodic `buddy compliance:evidence` bundles.',
      'Review and formally re-approve all security policies at least annually or after major architectural changes.',
    ],
    sections: [
      {
        heading: '1. Purpose & Scope',
        body: 'This policy defines the security governance baseline for all production applications, databases, cloud infrastructure, source repositories, and workforce members with access to customer data, ePHI, or personal data.',
      },
      {
        heading: '2. Governance & Roles',
        body: 'Leadership assigns named control owners for access management, infrastructure security, incident response, and privacy compliance. Exceptions require written risk acceptance with an explicit expiration date.',
      },
      {
        heading: '3. Continuous Verification',
        body: 'Automated technical controls are enforced through the Stacks compliance profile and verified continuously via `buddy compliance:check` and the Admin Panel at `/security/compliance`.',
      },
    ],
  },
  {
    id: 'access-control-policy',
    title: 'Access Control & Least Privilege Policy',
    category: 'Identity & Access',
    ownerRole: 'Security / IT Admin',
    reviewCadence: 'Annual (Quarterly Access Review)',
    summary: 'Governs authentication strength, mandatory MFA, password policy, session timeouts, API key lifetimes, RBAC least privilege, and quarterly user access reviews.',
    soc2: ['CC6.1', 'CC6.2', 'CC6.3'],
    hipaa: ['164.308(a)(4)(ii)(C)', '164.312(a)(1)', '164.312(a)(2)(iii)', '164.312(d)'],
    gdpr: ['Art. 25(2)', 'Art. 32(1)(b)', 'Art. 32(4)'],
    relatedChecks: ['mfa', 'password-policy', 'idle-timeout', 'session-lifetime', 'api-key-lifetime', 'access-review'],
    keyRequirements: [
      'Require multi-factor authentication (TOTP authenticator or passkey) for all privileged and application accounts.',
      'Enforce minimum 12-character passwords, breached-password rejection, and password reuse history.',
      'Enforce 15-minute idle session timeouts, 12-hour maximum session lifetimes, and 90-day API key expirations.',
      'Conduct quarterly access reviews using `buddy access:review` and revoke departed user access within 24 hours.',
    ],
    sections: [
      {
        heading: '1. Authentication Standards',
        body: 'Every user account must authenticate with strong credentials and a registered second factor. Shared administrative accounts are prohibited; privileged actions are gated by explicit role assignments in `app/Gates.ts` and RBAC.',
      },
      {
        heading: '2. Session & Token Hygiene',
        body: 'Interactive sessions automatically expire after idle inactivity and absolute lifetime limits. Programmatic API keys carry bounded lifetimes (`auth.apiKeys.maxLifetime`) and rotate before expiry.',
      },
      {
        heading: '3. Provisioning, Reviews & Revocation',
        body: 'Access is granted on a documented least-privilege basis and recertified quarterly via `buddy access:review --json`. Offboarding immediately revokes active sessions, tokens, and repository credentials.',
      },
    ],
  },
  {
    id: 'encryption-key-management-policy',
    title: 'Encryption & Key Management Policy',
    category: 'Cryptography',
    ownerRole: 'Infrastructure Lead',
    reviewCadence: 'Annual',
    summary: 'Mandates TLS in transit, HSTS, authenticated encryption at rest for secrets, sensitive fields, and database backups, and secure key rotation procedures.',
    soc2: ['CC6.1', 'CC6.7'],
    hipaa: ['164.312(a)(2)(iv)', '164.312(c)(1)', '164.312(e)(1)', '164.312(e)(2)(ii)'],
    gdpr: ['Art. 32(1)(a)'],
    relatedChecks: ['app-key', 'env-encrypted', 'hsts', 'database-tls', 'backup-encryption', 'sensitive-fields'],
    keyRequirements: [
      'Enforce HTTPS with Strict-Transport-Security (HSTS) on all public endpoints and TLS (`DB_SSL`) on all remote databases.',
      'Store production secrets encrypted (`buddy env:encrypt`) and never commit plaintext keys to version control.',
      'Encrypt database backups using a dedicated backup key (`DB_BACKUP_KEY`) separate from `APP_KEY`.',
      'Mark sensitive/PHI/PII model attributes as `encrypted: true` and `hidden: true` so plaintext never leaks in responses or indexes.',
    ],
    sections: [
      {
        heading: '1. Encryption in Transit',
        body: 'All external HTTP traffic must use TLS 1.2+ with HSTS enabled (`server.security.hsts`). All remote database, cache, and third-party API connections require verified TLS transport.',
      },
      {
        heading: '2. Encryption at Rest',
        body: 'Application secrets use `APP_KEY` authenticated encryption. Sensitive database attributes declare `encrypted: true`, and database dumps are encrypted at rest before leaving the host.',
      },
      {
        heading: '3. Key Separation & Rotation',
        body: 'Encryption keys are generated with cryptographically secure randomness, isolated per environment, excluded from plaintext source control, and rotated annually or immediately upon suspected compromise.',
      },
    ],
  },
  {
    id: 'data-retention-erasure-policy',
    title: 'Data Retention, Classification & Erasure Policy',
    category: 'Data Governance',
    ownerRole: 'Data Protection Officer / Engineering',
    reviewCadence: 'Annual',
    summary: 'Defines data classification tiers, bounded retention windows for application logs and audit trails, and GDPR storage limitation and erasure execution.',
    soc2: ['CC7.2', 'P4.2', 'P5.1'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(1)(c)', 'Art. 5(1)(e)', 'Art. 17', 'Art. 30'],
    relatedChecks: ['log-retention', 'audit-retention', 'gdpr-declarations', 'processing-register', 'sensitive-fields'],
    keyRequirements: [
      'Classify all models holding personal data using `personal: true` attributes and `traits.gdpr` lawful basis, purpose, and retention rules.',
      'Maintain an up-to-date Article 30 processing register (`buddy gdpr:register --write`) committed alongside model changes.',
      'Enforce framework-appropriate audit retention (365 days for SOC 2, 6 years / 2,190 days for HIPAA, bounded schedules for GDPR).',
      'Prune expired logs and execute verified data subject erasure (`buddy gdpr:erase`) within statutory timelines.',
    ],
    sections: [
      {
        heading: '1. Data Classification',
        body: 'Information is classified as Public, Internal, Confidential, or Restricted (PII, ePHI, payment credentials, and authentication secrets). Restricted fields require explicit ORM declarations.',
      },
      {
        heading: '2. Retention Schedules',
        body: 'Application logs and audit trails follow explicit retention windows enforced by `config/compliance.ts` and daily pruning jobs (`logging.retentionDays` and `auditRetentionDays`).',
      },
      {
        heading: '3. Secure Disposal & Erasure',
        body: 'When personal data reaches end-of-retention or a verified Article 17 erasure request is received, records are anonymized or deleted via `buddy gdpr:erase` including retained password hashes.',
      },
    ],
  },
  {
    id: 'incident-response-policy',
    title: 'Incident Response & Breach Notification Policy',
    category: 'Incident Management',
    ownerRole: 'Security Incident Commander',
    reviewCadence: 'Annual (and Post-Incident)',
    summary: 'Establishes detection, triage, containment, tamper-evident audit forensics, and statutory breach notification timelines (72-hour GDPR, HIPAA Breach Rule).',
    soc2: ['CC7.1', 'CC7.2', 'CC7.3'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.308(a)(5)(ii)(D)', '164.312(b)', '164.404'],
    gdpr: ['Art. 32(1)(b)', 'Art. 33(1)'],
    relatedChecks: ['audit-trail', 'log-redaction', 'cloud-guardduty', 'cloud-cis-alarms', 'cloud-cloudtrail'],
    keyRequirements: [
      'Maintain hash-chained audit logs (`buddy audit-log:verify`) and scrubbed application logging (`logging.scrub.enabled: true`).',
      'Enable CloudTrail, GuardDuty, and CIS CloudWatch security alarms on AWS infrastructure (`buddy compliance:check --cloud`).',
      'Notify supervisory authorities within 72 hours of confirming a personal-data breach (GDPR Art. 33) and affected individuals/HHS per HIPAA 45 CFR 164.404.',
      'Conduct blameless post-incident reviews within 5 business days with tracked corrective actions.',
    ],
    sections: [
      {
        heading: '1. Detection & Escalation',
        body: 'Security anomalies from application audit trails, WAF alerts, GuardDuty findings, or customer reports are triaged by severity (SEV-1 to SEV-4) with immediate Incident Commander assignment for SEV-1/SEV-2 events.',
      },
      {
        heading: '2. Containment, Forensics & Integrity',
        body: 'Responders preserve forensic evidence before destructive remediation, verify hash-chain integrity via `buddy audit-log:verify`, and rotate any potentially exposed credentials or keys.',
      },
      {
        heading: '3. Regulatory & Customer Notification',
        body: 'Legal and privacy leadership assess breach scope immediately. Confirmed GDPR personal-data breaches are reported to the lead supervisory authority within 72 hours; HIPAA ePHI breaches follow 45 CFR Subpart D notification timelines.',
      },
    ],
  },
  {
    id: 'business-continuity-dr-policy',
    title: 'Business Continuity & Disaster Recovery Policy',
    category: 'Availability & Resilience',
    ownerRole: 'Infrastructure Lead',
    reviewCadence: 'Annual (Regular Restore Drills)',
    summary: 'Defines automated encrypted backups, off-host storage, recovery time/point objectives (RTO/RPO), deletion protection, and periodic restore-test verification.',
    soc2: ['A1.2', 'A1.3'],
    hipaa: ['164.308(a)(7)(ii)(A)', '164.308(a)(7)(ii)(C)', '164.308(a)(7)(ii)(D)'],
    gdpr: ['Art. 32(1)(c)', 'Art. 32(1)(d)'],
    relatedChecks: ['backups', 'backup-encryption', 'backup-recent', 'restore-test', 'cloud-alb-deletion-protection'],
    keyRequirements: [
      'Schedule automated encrypted database backups to durable off-host object storage (`DB_BACKUP_DESTINATION`).',
      'Monitor backup freshness so production dumps are never older than 24 hours.',
      'Execute and record periodic database restore drills (`buddy db:restore-test`) at least every 90 days.',
      'Enable load balancer deletion protection and documented failover runbooks for production stacks.',
    ],
    sections: [
      {
        heading: '1. Recovery Objectives',
        body: 'Production systems target a Recovery Point Objective (RPO) of <= 24 hours and a Recovery Time Objective (RTO) of <= 4 hours for core database and application workloads.',
      },
      {
        heading: '2. Automated Encrypted Backups',
        body: 'Backups run on a recurring schedule, encrypt archives with `DB_BACKUP_KEY`, write verification manifests, and replicate to durable cloud storage outside the primary host.',
      },
      {
        heading: '3. Restore Testing & Evidence',
        body: 'Restorability is verified on a recurring schedule using `buddy db:restore-test`, generating timestamped restore-test receipts collected automatically into `backups.json` evidence bundles.',
      },
    ],
  },
  {
    id: 'change-management-sdlc-policy',
    title: 'Change Management & Secure SDLC Policy',
    category: 'Engineering Operations',
    ownerRole: 'VP Engineering',
    reviewCadence: 'Annual',
    summary: 'Requires peer code review, automated CI testing, security header & WAF hardening, secret scanning, and audited production deployments.',
    soc2: ['CC6.6', 'CC7.1', 'CC8.1'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.312(e)(1)'],
    gdpr: ['Art. 25(1)', 'Art. 32(1)(b)'],
    relatedChecks: ['env-encrypted', 'security-headers', 'cloud-aws-config', 'cloud-alb-waf', 'cloud-private-subnets', 'cloud-ssh-restricted'],
    keyRequirements: [
      'Require pull request peer review and passing automated test, lint, typecheck, and `compliance:check` gates before merging to main.',
      'Separate development, staging, and production environments with isolated credentials and no production data in local development.',
      'Enforce strict HTTP security headers (CSP, COOP, Permissions-Policy, HSTS) and edge WAF rules on public endpoints.',
      'Preview infrastructure and deployment diffs (`buddy deploy --dry-run`) prior to production activation.',
    ],
    sections: [
      {
        heading: '1. Code Review & Testing Gates',
        body: 'Production changes originate in version-controlled branches, undergo peer review, and pass automated unit, integration, typecheck, and security checks before deployment.',
      },
      {
        heading: '2. Environment Isolation & Perimeter Hardening',
        body: 'Production compute and databases run inside private network tiers with restricted SSH/management access, AWS Config recording, and ALB WAF protection.',
      },
      {
        heading: '3. Deployment Approvals & Rollback',
        body: 'Deployments use auditable release previews and preserve prior release artifacts to support rapid, verified rollbacks.',
      },
    ],
  },
  {
    id: 'vendor-risk-management-policy',
    title: 'Third-Party Vendor & Subprocessor Risk Policy',
    category: 'Third-Party Risk',
    ownerRole: 'Compliance Lead / Legal',
    reviewCadence: 'Annual',
    summary: 'Establishes security due diligence, DPA/BAA execution, subprocessor inventory maintenance, and annual SOC 2 / ISO 27001 attestation review for third-party vendors.',
    soc2: ['CC9.2'],
    hipaa: ['164.308(b)(1)'],
    gdpr: ['Art. 28', 'Art. 44'],
    relatedChecks: ['database-tls', 'processing-register'],
    keyRequirements: [
      'Maintain a current inventory of every infrastructure, payment, email, AI, search, and analytics subprocessor.',
      'Execute a GDPR Data Processing Addendum (DPA) with every personal-data processor and a HIPAA BAA with every ePHI Business Associate before onboarding.',
      'Collect and review each critical/high-risk vendor SOC 2 Type II report or ISO 27001 certificate annually.',
      'Document international transfer safeguards (Standard Contractual Clauses / adequacy decisions) for cross-border subprocessor flows.',
    ],
    sections: [
      {
        heading: '1. Vendor Classification & Onboarding',
        body: 'Every third-party service is classified by data sensitivity and operational criticality prior to production integration. High and critical vendors require security review and legal sign-off.',
      },
      {
        heading: '2. Contractual Safeguards (DPA & BAA)',
        body: 'No customer personal data may flow to a processor without an executed GDPR Article 28 DPA. No ePHI may flow to a Business Associate without an executed HIPAA BAA.',
      },
      {
        heading: '3. Annual Re-Assessment',
        body: 'Subprocessors are reviewed annually using the Admin Panel Vendors & Risks catalog to verify valid SOC 2 Type II attestations, breach history, and least-privilege API scopes.',
      },
    ],
  },
  {
    id: 'privacy-data-subject-rights-policy',
    title: 'Privacy Notice & Data Subject Rights (DSAR) Policy',
    category: 'Privacy & GDPR',
    ownerRole: 'Data Protection Officer',
    reviewCadence: 'Annual',
    summary: 'Defines transparent privacy notices, lawful basis documentation, and operational SLAs for GDPR access, portability, rectification, and erasure requests.',
    soc2: ['P1.1', 'P4.2', 'P5.1'],
    hipaa: ['164.312(c)(1)'],
    gdpr: ['Art. 5(1)(c)', 'Art. 6(1)', 'Art. 15', 'Art. 17', 'Art. 20', 'Art. 30'],
    relatedChecks: ['gdpr-declarations', 'processing-register', 'sensitive-fields', 'log-redaction'],
    keyRequirements: [
      'Publish a clear, accessible privacy notice specifying data categories, purposes, lawful bases, retention periods, and contact details.',
      'Verify requester identity before fulfilling access, export (`buddy gdpr:export`), or erasure (`buddy gdpr:erase`) requests.',
      'Respond to Data Subject Access Requests (DSARs) without undue delay and within 30 calendar days under GDPR Articles 15–20.',
      'Keep model `personal: true` metadata and `processing-register.json` synchronized with every schema change.',
    ],
    sections: [
      {
        heading: '1. Lawful Basis & Data Minimization',
        body: 'Every personal-data model declares its lawful basis (`contract`, `consent`, `legal_obligation`, or `legitimate_interests`) and processing purpose directly in its Stacks model definition.',
      },
      {
        heading: '2. Fulfilling DSARs (Access, Portability, Erasure)',
        body: 'Verified data subjects may request a machine-readable JSON export (`buddy gdpr:export`) or permanent erasure/anonymization (`buddy gdpr:erase`), completed within 30 calendar days.',
      },
      {
        heading: '3. Record of Processing Activities (Article 30)',
        body: 'The processing register is generated deterministically from live ORM schemas via `buddy gdpr:register` and included automatically in compliance evidence bundles.',
      },
    ],
  },
  {
    id: 'workforce-acceptable-use-policy',
    title: 'Workforce Acceptable Use & Security Training Policy',
    category: 'People & Operations',
    ownerRole: 'People Ops / Security',
    reviewCadence: 'Annual & On Hire',
    summary: 'Covers employee onboarding security requirements, endpoint encryption, acceptable use of production systems, confidentiality agreements, and annual training.',
    soc2: ['CC1.1', 'CC2.1', 'CC6.2'],
    hipaa: ['164.308(a)(5)(i)', '164.308(a)(4)(ii)(C)'],
    gdpr: ['Art. 32(4)'],
    relatedChecks: ['mfa', 'access-review'],
    keyRequirements: [
      'Require signed confidentiality/NDA agreements and Acceptable Use Policy acknowledgement before granting repository or production access.',
      'Mandate annual security awareness training for all personnel, plus specialized HIPAA/GDPR privacy training for teams handling regulated data.',
      'Require full-disk encryption, automatic screen lock, password managers, and hardware/passkey MFA on all engineering workstations.',
      'Prohibit copying production personal data or ePHI onto unencrypted local storage or unauthorized AI/third-party tools.',
    ],
    sections: [
      {
        heading: '1. Onboarding & Confidentiality',
        body: 'All employees and contractors complete background screening (where permitted by law), sign confidentiality agreements, and acknowledge security policies prior to receiving system credentials.',
      },
      {
        heading: '2. Security & Privacy Training',
        body: 'Workforce members complete security awareness training at hire and annually thereafter, covering phishing, credential hygiene, incident reporting, and HIPAA/GDPR handling obligations.',
      },
      {
        heading: '3. Endpoint & Acceptable Use Standards',
        body: 'Company and BYOD endpoints accessing source code or customer data must enforce full-disk encryption, OS security updates, screen lock timeouts, and phishing-resistant MFA.',
      },
    ],
  },
])

export const COMPLIANCE_CRITERIA_CATALOG: readonly ComplianceCriterionSpec[] = Object.freeze([
  // SOC 2 Trust Services Criteria
  { code: 'CC1.1', standard: 'soc2', domain: 'Control Environment', title: 'Integrity, Ethical Values & Governance', summary: 'Organization demonstrates commitment to integrity, security governance, and policy accountability.' },
  { code: 'CC2.1', standard: 'soc2', domain: 'Communication & Information', title: 'Security Policies & Internal Communication', summary: 'Security policies, responsibilities, and training expectations are communicated to personnel.' },
  { code: 'CC3.1', standard: 'soc2', domain: 'Risk Assessment', title: 'Risk Identification & Analysis', summary: 'Organization specifies security objectives and identifies and assesses threats and risks.' },
  { code: 'CC6.1', standard: 'soc2', domain: 'Logical & Physical Access', title: 'Logical Access Security & Encryption', summary: 'Logical access security software, authentication, encryption, and secrets protect information assets.' },
  { code: 'CC6.2', standard: 'soc2', domain: 'Logical & Physical Access', title: 'User Provisioning & Access Reviews', summary: 'New users are registered and authorized, and access is reviewed and removed when no longer needed.' },
  { code: 'CC6.3', standard: 'soc2', domain: 'Logical & Physical Access', title: 'Role-Based Least Privilege', summary: 'Access is restricted to authorized roles based on job function and least privilege.' },
  { code: 'CC6.6', standard: 'soc2', domain: 'Logical & Physical Access', title: 'Perimeter & Network Boundary Protection', summary: 'System boundaries are protected with security headers, WAF, private subnets, and restricted management ports.' },
  { code: 'CC6.7', standard: 'soc2', domain: 'Logical & Physical Access', title: 'Transmission Security (TLS & HSTS)', summary: 'Data transmitted across public and internal networks is encrypted via TLS and HSTS.' },
  { code: 'CC7.1', standard: 'soc2', domain: 'System Operations', title: 'Configuration & Vulnerability Detection', summary: 'Configuration drift, insecure defaults, and infrastructure changes are detected and monitored.' },
  { code: 'CC7.2', standard: 'soc2', domain: 'System Operations', title: 'Anomaly Monitoring & Audit Logging', summary: 'System components are monitored for anomalies with tamper-evident logs and retention.' },
  { code: 'CC7.3', standard: 'soc2', domain: 'System Operations', title: 'Security Event Evaluation & Response', summary: 'Detected security events are evaluated and escalated to determine whether they represent incidents.' },
  { code: 'CC8.1', standard: 'soc2', domain: 'Change Management', title: 'Authorized Change Management & SDLC', summary: 'Changes to infrastructure, software, and data are authorized, tested, reviewed, and approved prior to release.' },
  { code: 'CC9.2', standard: 'soc2', domain: 'Risk Mitigation', title: 'Vendor & Business Partner Risk Management', summary: 'Risks associated with third-party vendors and subprocessors are assessed and managed.' },
  { code: 'A1.2', standard: 'soc2', domain: 'Availability', title: 'Environmental & Backup Recovery Protections', summary: 'Automated encrypted backups and deletion protections support recovery from operational disruptions.' },
  { code: 'A1.3', standard: 'soc2', domain: 'Availability', title: 'Recovery Plan Testing', summary: 'Backup and recovery procedures are tested periodically to verify restorability.' },
  { code: 'P1.1', standard: 'soc2', domain: 'Privacy', title: 'Privacy Notice & Data Declarations', summary: 'Privacy practices and personal-data purposes are clearly declared and communicated.' },
  { code: 'P4.2', standard: 'soc2', domain: 'Privacy', title: 'Personal Data Retention & Disposal', summary: 'Personal information is retained only as long as required and disposed of securely.' },
  { code: 'P5.1', standard: 'soc2', domain: 'Privacy', title: 'Data Subject Access & Correction', summary: 'Individuals are granted timely access, export, and correction/erasure over their personal data.' },

  // HIPAA Security & Breach Notification Rule (45 CFR Part 164)
  { code: '164.308(a)(1)(ii)(A)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Risk Analysis', summary: 'Conduct an accurate and thorough assessment of potential risks and vulnerabilities to ePHI.' },
  { code: '164.308(a)(1)(ii)(D)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Information System Activity Review', summary: 'Implement procedures to regularly review records of information system activity, audit logs, and security reports.' },
  { code: '164.308(a)(4)(ii)(C)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Access Establishment & Modification', summary: 'Implement policies and procedures to establish, document, review, and modify user access to ePHI.' },
  { code: '164.308(a)(5)(i)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Security Awareness & Training', summary: 'Implement a security awareness and training program for all workforce members.' },
  { code: '164.308(a)(5)(ii)(D)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Password & Credential Management', summary: 'Implement procedures for creating, changing, safeguarding, and redacting passwords and credentials.' },
  { code: '164.308(a)(7)(ii)(A)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Data Backup Plan', summary: 'Establish and implement procedures to create and maintain retrievable exact copies of ePHI.' },
  { code: '164.308(a)(7)(ii)(C)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Emergency Mode Operation Plan', summary: 'Maintain critical security protections and continuity during emergencies and outages.' },
  { code: '164.308(a)(7)(ii)(D)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Testing & Revision Procedures', summary: 'Implement procedures for periodic testing and revision of contingency and restore plans.' },
  { code: '164.308(b)(1)', standard: 'hipaa', domain: 'Administrative Safeguards', title: 'Business Associate Agreements (BAA)', summary: 'Obtain satisfactory written assurances via Business Associate Agreements before sharing ePHI.' },
  { code: '164.312(a)(1)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Access Control', summary: 'Implement technical policies and procedures for electronic systems maintaining ePHI to restrict access.' },
  { code: '164.312(a)(2)(iii)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Automatic Logoff', summary: 'Terminate electronic sessions after a predetermined period of inactivity.' },
  { code: '164.312(a)(2)(iv)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Encryption & Decryption at Rest', summary: 'Implement a mechanism to encrypt and decrypt ePHI at rest.' },
  { code: '164.312(b)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Audit Controls', summary: 'Implement hardware, software, and procedural mechanisms that record and examine activity in systems containing ePHI.' },
  { code: '164.312(c)(1)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Integrity Controls', summary: 'Protect ePHI from improper alteration or destruction.' },
  { code: '164.312(d)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Person or Entity Authentication', summary: 'Verify that a person or entity seeking access to ePHI is the one claimed.' },
  { code: '164.312(e)(1)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Transmission Security', summary: 'Guard against unauthorized access to ePHI transmitted over an electronic communications network.' },
  { code: '164.312(e)(2)(ii)', standard: 'hipaa', domain: 'Technical Safeguards', title: 'Transmission Encryption', summary: 'Encrypt ePHI whenever deemed appropriate during electronic transmission.' },
  { code: '164.316(b)(2)(i)', standard: 'hipaa', domain: 'Documentation Requirements', title: 'Six-Year Documentation Retention', summary: 'Retain compliance documentation and required audit records for 6 years from creation or last effective date.' },
  { code: '164.404', standard: 'hipaa', domain: 'Breach Notification Rule', title: 'Notification to Individuals', summary: 'Provide timely written notification to affected individuals following discovery of a breach of unsecured PHI.' },

  // GDPR Regulation (EU) 2016/679
  { code: 'Art. 5(1)(c)', standard: 'gdpr', domain: 'Principles', title: 'Data Minimisation', summary: 'Personal data must be adequate, relevant, and limited to what is necessary for declared purposes.' },
  { code: 'Art. 5(1)(e)', standard: 'gdpr', domain: 'Principles', title: 'Storage Limitation', summary: 'Personal data must be kept in identifiable form no longer than necessary for its processing purposes.' },
  { code: 'Art. 5(2)', standard: 'gdpr', domain: 'Principles', title: 'Accountability', summary: 'Controller must be able to demonstrate compliance with all data protection principles.' },
  { code: 'Art. 6(1)', standard: 'gdpr', domain: 'Lawfulness', title: 'Lawfulness of Processing', summary: 'Every personal-data processing activity must rest on a documented lawful basis.' },
  { code: 'Art. 15', standard: 'gdpr', domain: 'Data Subject Rights', title: 'Right of Access', summary: 'Data subjects have the right to obtain confirmation and a copy of their personal data.' },
  { code: 'Art. 17', standard: 'gdpr', domain: 'Data Subject Rights', title: 'Right to Erasure ("Right to be Forgotten")', summary: 'Data subjects have the right to obtain erasure of personal data without undue delay.' },
  { code: 'Art. 20', standard: 'gdpr', domain: 'Data Subject Rights', title: 'Right to Data Portability', summary: 'Data subjects have the right to receive personal data in a structured, machine-readable format.' },
  { code: 'Art. 25(1)', standard: 'gdpr', domain: 'Controller Obligations', title: 'Data Protection by Design', summary: 'Implement appropriate technical and organizational measures from the earliest design stage.' },
  { code: 'Art. 25(2)', standard: 'gdpr', domain: 'Controller Obligations', title: 'Data Protection by Default', summary: 'Ensure by default that only necessary personal data is processed and accessible.' },
  { code: 'Art. 28', standard: 'gdpr', domain: 'Controller Obligations', title: 'Processor Contracts (DPA)', summary: 'Processing by third-party subprocessors must be governed by a binding Data Processing Agreement.' },
  { code: 'Art. 30', standard: 'gdpr', domain: 'Controller Obligations', title: 'Records of Processing Activities (RoPA)', summary: 'Maintain an up-to-date written record of processing purposes, categories, retention, and safeguards.' },
  { code: 'Art. 32(1)(a)', standard: 'gdpr', domain: 'Security of Processing', title: 'Pseudonymisation & Encryption', summary: 'Apply strong encryption and pseudonymisation appropriate to the risk of personal data.' },
  { code: 'Art. 32(1)(b)', standard: 'gdpr', domain: 'Security of Processing', title: 'Confidentiality, Integrity & Availability', summary: 'Ensure ongoing confidentiality, integrity, availability, and resilience of processing systems.' },
  { code: 'Art. 32(1)(c)', standard: 'gdpr', domain: 'Security of Processing', title: 'Timely Restoration of Availability', summary: 'Maintain the ability to restore availability and access to personal data promptly after an incident.' },
  { code: 'Art. 32(1)(d)', standard: 'gdpr', domain: 'Security of Processing', title: 'Regular Security Testing & Evaluation', summary: 'Regularly test, assess, and evaluate the effectiveness of technical and organizational security measures.' },
  { code: 'Art. 32(4)', standard: 'gdpr', domain: 'Security of Processing', title: 'Workforce Access Authorisation', summary: 'Ensure persons acting under authority process personal data only on documented instructions.' },
  { code: 'Art. 33(1)', standard: 'gdpr', domain: 'Breach Notification', title: '72-Hour Supervisory Authority Notification', summary: 'Detect personal-data breaches rapidly and notify the supervisory authority within 72 hours.' },
  { code: 'Art. 44', standard: 'gdpr', domain: 'International Transfers', title: 'Cross-Border Transfer Safeguards', summary: 'Ensure international transfers of personal data satisfy Chapter V adequacy or SCC safeguards.' },
])

export const COMPLIANCE_RISK_CATALOG: readonly ComplianceRiskTemplate[] = Object.freeze([
  {
    id: 'risk-account-takeover',
    title: 'Credential Stuffing & Account Takeover',
    category: 'Identity & Access',
    threat: 'Attackers compromise user or administrator accounts using weak, reused, or breached credentials without a second factor.',
    likelihood: 'high',
    impact: 'critical',
    inherentScore: 20,
    mitigatingChecks: ['mfa', 'password-policy', 'idle-timeout', 'session-lifetime'],
    relatedPolicies: ['access-control-policy'],
    soc2: ['CC6.1', 'CC6.2'],
    hipaa: ['164.312(a)(1)', '164.312(a)(2)(iii)', '164.312(d)'],
    gdpr: ['Art. 32(1)(b)'],
    treatmentPlan: 'Enforce MFA for all accounts, require >= 12-char passwords with HaveIBeenPwned range checks and history, and cap idle and session lifetimes.',
  },
  {
    id: 'risk-secret-exposure',
    title: 'Plaintext Secrets or Unencrypted Transport',
    category: 'Cryptography',
    threat: 'Environment credentials committed in plaintext or unencrypted HTTP/database links allow eavesdropping or credential theft.',
    likelihood: 'medium',
    impact: 'critical',
    inherentScore: 16,
    mitigatingChecks: ['app-key', 'env-encrypted', 'hsts', 'database-tls', 'security-headers'],
    relatedPolicies: ['encryption-key-management-policy'],
    soc2: ['CC6.1', 'CC6.7'],
    hipaa: ['164.312(a)(2)(iv)', '164.312(e)(1)', '164.312(e)(2)(ii)'],
    gdpr: ['Art. 32(1)(a)'],
    treatmentPlan: 'Encrypt `.env.*` files with `buddy env:encrypt`, enforce HTTPS + HSTS headers, and require TLS (`DB_SSL`) on every remote database connection.',
  },
  {
    id: 'risk-backup-failure',
    title: 'Ransomware or Unrecoverable Data Loss',
    category: 'Availability & Resilience',
    threat: 'Missing, unencrypted, stale, or untested database backups prevent recovery after hardware failure, operator error, or ransomware.',
    likelihood: 'medium',
    impact: 'critical',
    inherentScore: 16,
    mitigatingChecks: ['backups', 'backup-encryption', 'backup-recent', 'restore-test'],
    relatedPolicies: ['business-continuity-dr-policy'],
    soc2: ['A1.2', 'A1.3'],
    hipaa: ['164.308(a)(7)(ii)(A)', '164.308(a)(7)(ii)(D)'],
    gdpr: ['Art. 32(1)(c)', 'Art. 32(1)(d)'],
    treatmentPlan: 'Configure off-host encrypted backups with `DB_BACKUP_KEY` and execute quarterly `buddy db:restore-test` drills.',
  },
  {
    id: 'risk-log-data-leak',
    title: 'Sensitive PII, ePHI, or Secrets Leaked into Logs',
    category: 'Data Protection',
    threat: 'Unredacted passwords, tokens, session cookies, or encrypted field values leak into log files or third-party observability sinks.',
    likelihood: 'medium',
    impact: 'high',
    inherentScore: 12,
    mitigatingChecks: ['log-redaction', 'sensitive-fields', 'log-retention'],
    relatedPolicies: ['data-retention-erasure-policy', 'encryption-key-management-policy'],
    soc2: ['CC6.1', 'CC7.2'],
    hipaa: ['164.308(a)(5)(ii)(D)', '164.312(a)(2)(iv)'],
    gdpr: ['Art. 25(1)', 'Art. 32(1)(a)'],
    treatmentPlan: 'Keep `logging.scrub.enabled: true`, mark sensitive attributes `encrypted: true` + `hidden: true`, and cap log retention windows.',
  },
  {
    id: 'risk-orphaned-access',
    title: 'Orphaned Admin Accounts & Non-Expiring API Keys',
    category: 'Identity & Access',
    threat: 'Former employees or legacy integrations retain indefinite admin privileges or permanent API keys after offboarding.',
    likelihood: 'medium',
    impact: 'high',
    inherentScore: 12,
    mitigatingChecks: ['access-review', 'api-key-lifetime'],
    relatedPolicies: ['access-control-policy', 'workforce-acceptable-use-policy'],
    soc2: ['CC6.2', 'CC6.3'],
    hipaa: ['164.308(a)(4)(ii)(C)', '164.312(a)(1)'],
    gdpr: ['Art. 25(2)', 'Art. 32(4)'],
    treatmentPlan: 'Cap API key lifetime to <= 90 days (`auth.apiKeys.maxLifetime`) and run quarterly `buddy access:review` recertifications.',
  },
  {
    id: 'risk-gdpr-dsar-gap',
    title: 'Incomplete Processing Register or Missed GDPR DSAR SLA',
    category: 'Privacy & GDPR',
    threat: 'Undeclared personal-data models break `buddy gdpr:export` / `gdpr:erase` or leave the Article 30 processing register stale.',
    likelihood: 'medium',
    impact: 'high',
    inherentScore: 12,
    mitigatingChecks: ['gdpr-declarations', 'processing-register'],
    relatedPolicies: ['privacy-data-subject-rights-policy', 'data-retention-erasure-policy'],
    soc2: ['P1.1', 'P4.2', 'P5.1'],
    hipaa: ['164.312(c)(1)'],
    gdpr: ['Art. 5(1)(e)', 'Art. 6(1)', 'Art. 15', 'Art. 17', 'Art. 30'],
    treatmentPlan: 'Declare lawful basis, purpose, and retention on every personal-data model and regenerate `database/processing-register.md` on schema changes.',
  },
  {
    id: 'risk-audit-tampering',
    title: 'Audit Trail Gaps or Insufficient Retention',
    category: 'Forensics & Auditability',
    threat: 'Untracked admin mutations or prematurely pruned audit trails prevent root-cause investigation and fail auditor evidence sampling.',
    likelihood: 'low',
    impact: 'high',
    inherentScore: 9,
    mitigatingChecks: ['audit-trail', 'audit-retention'],
    relatedPolicies: ['incident-response-policy', 'data-retention-erasure-policy'],
    soc2: ['CC7.2', 'CC7.3'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(2)', 'Art. 33(1)'],
    treatmentPlan: 'Enable `useAudit` on identity/sensitive models, verify hash chains via `buddy audit-log:verify`, and retain audit rows for 365 days (SOC 2) or 6 years (HIPAA).',
  },
  {
    id: 'risk-cloud-perimeter',
    title: 'Cloud Infrastructure Misconfiguration or Open Perimeter',
    category: 'Cloud Infrastructure',
    threat: 'Publicly exposed SSH/databases, disabled CloudTrail/GuardDuty, or missing WAF rules expose production workloads.',
    likelihood: 'medium',
    impact: 'critical',
    inherentScore: 16,
    mitigatingChecks: ['cloud-cloudtrail', 'cloud-guardduty', 'cloud-private-subnets', 'cloud-ssh-restricted', 'cloud-alb-waf'],
    relatedPolicies: ['change-management-sdlc-policy', 'incident-response-policy'],
    soc2: ['CC6.6', 'CC7.1', 'CC7.2'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.312(e)(1)'],
    gdpr: ['Art. 32(1)(b)', 'Art. 33(1)'],
    treatmentPlan: 'Run `buddy compliance:check --cloud` on synthesized AWS templates and enforce private subnets, WAF, GuardDuty, and CloudTrail.',
  },
  {
    id: 'risk-third-party-vendor',
    title: 'Untracked Subprocessor or Missing BAA / DPA',
    category: 'Third-Party Risk',
    threat: 'Customer personal data or ePHI is transmitted to a third-party SaaS/AI/email vendor lacking a signed DPA, BAA, or SOC 2 attestation.',
    likelihood: 'medium',
    impact: 'high',
    inherentScore: 12,
    mitigatingChecks: [],
    relatedPolicies: ['vendor-risk-management-policy'],
    soc2: ['CC9.2'],
    hipaa: ['164.308(b)(1)'],
    gdpr: ['Art. 28', 'Art. 44'],
    treatmentPlan: 'Review all active integrations in the Vendors & Risks catalog, execute required DPAs/BAAs before launch, and collect annual SOC 2 Type II reports.',
  },
])

export const COMPLIANCE_PERSONNEL_TASKS: readonly CompliancePersonnelTask[] = Object.freeze([
  {
    id: 'task-security-awareness-training',
    title: 'Annual Security Awareness Training',
    category: 'Annual Training',
    cadence: 'On hire & annually',
    audience: 'All workforce members',
    evidenceExpected: 'Completion roster with timestamps and quiz scores',
    soc2: ['CC1.1', 'CC2.1'],
    hipaa: ['164.308(a)(5)(i)'],
    gdpr: ['Art. 32(4)'],
  },
  {
    id: 'task-hipaa-gdpr-privacy-training',
    title: 'HIPAA ePHI & GDPR Privacy Handling Training',
    category: 'Annual Training',
    cadence: 'On hire & annually',
    audience: 'Engineering, Support & Operations handling regulated data',
    evidenceExpected: 'Signed training completion certificates',
    soc2: ['P1.1', 'CC2.1'],
    hipaa: ['164.308(a)(5)(i)'],
    gdpr: ['Art. 32(4)', 'Art. 33(1)'],
  },
  {
    id: 'task-policy-acknowledgement',
    title: 'Security Policy & Acceptable Use Sign-Off',
    category: 'Onboarding',
    cadence: 'On hire & after annual policy update',
    audience: 'All workforce members & contractors',
    evidenceExpected: 'Signed acknowledgements of all active policies in Policy Library',
    soc2: ['CC1.1', 'CC2.1'],
    hipaa: ['164.316(b)(2)(i)'],
    gdpr: ['Art. 5(2)', 'Art. 32(4)'],
  },
  {
    id: 'task-background-nda',
    title: 'Background Screening & Confidentiality (NDA)',
    category: 'Onboarding',
    cadence: 'Prior to production access',
    audience: 'All employees & contractors',
    evidenceExpected: 'HR verification receipt and executed NDA/confidentiality agreement',
    soc2: ['CC1.1', 'CC6.2'],
    hipaa: ['164.308(a)(4)(ii)(C)'],
    gdpr: ['Art. 28', 'Art. 32(4)'],
  },
  {
    id: 'task-quarterly-access-review',
    title: 'Quarterly User & Admin Access Recertification',
    category: 'Recurring Review',
    cadence: 'Quarterly (every 90 days)',
    audience: 'Security / Engineering Owner',
    evidenceExpected: 'Signed-off `access-review.json` export with revoked stale accounts',
    cliCommand: './buddy access:review --json',
    soc2: ['CC6.2', 'CC6.3'],
    hipaa: ['164.308(a)(4)(ii)(C)'],
    gdpr: ['Art. 25(2)', 'Art. 32(4)'],
  },
  {
    id: 'task-restore-drill',
    title: 'Database Backup Restore Verification Drill',
    category: 'Resilience Drill',
    cadence: 'Quarterly (at least every 90 days)',
    audience: 'Infrastructure Lead',
    evidenceExpected: 'Passing restore-test receipt captured in `backups.json`',
    cliCommand: './buddy db:restore-test',
    soc2: ['A1.2', 'A1.3'],
    hipaa: ['164.308(a)(7)(ii)(D)'],
    gdpr: ['Art. 32(1)(c)', 'Art. 32(1)(d)'],
  },
  {
    id: 'task-vendor-baa-dpa-review',
    title: 'Annual Subprocessor & BAA/DPA Review',
    category: 'Recurring Review',
    cadence: 'Annual & before new vendor onboarding',
    audience: 'Compliance Lead / Legal',
    evidenceExpected: 'Current subprocessor list with executed DPAs/BAAs and SOC 2 Type II reports',
    soc2: ['CC9.2'],
    hipaa: ['164.308(b)(1)'],
    gdpr: ['Art. 28', 'Art. 44'],
  },
  {
    id: 'task-incident-tabletop',
    title: 'Incident Response & Breach Notification Tabletop Exercise',
    category: 'Resilience Drill',
    cadence: 'Annual',
    audience: 'Engineering, Security & Legal',
    evidenceExpected: 'Tabletop exercise notes, 72-hour GDPR / HIPAA escalation timings, and follow-ups',
    soc2: ['CC7.3'],
    hipaa: ['164.308(a)(7)(ii)(C)', '164.404'],
    gdpr: ['Art. 33(1)'],
  },
])

export function renderPolicyTemplate(policy: CompliancePolicyTemplate, options: PolicyRenderOptions = {}): string {
  const field = (value?: string): string => value?.trim().replace(/\s+/g, ' ').replaceAll('|', '\\|') ?? ''
  const appName = field(options.appName) || 'Stacks Application'
  const companyName = field(options.companyName) || appName
  const effectiveDate = field(options.effectiveDate) || new Date().toISOString().slice(0, 10)

  const lines: string[] = [
    `# ${policy.title}`,
    '',
    `- **Organization / System:** ${companyName} (${appName})`,
    `- **Category:** ${policy.category}`,
    `- **Policy Owner:** ${policy.ownerRole}`,
    `- **Review Cadence:** ${policy.reviewCadence}`,
    `- **Effective Date:** ${effectiveDate}`,
    `- **Mapped SOC 2 Criteria:** ${policy.soc2.length ? policy.soc2.join(', ') : 'N/A'}`,
    `- **Mapped HIPAA Safeguards:** ${policy.hipaa.length ? policy.hipaa.join(', ') : 'N/A'}`,
    `- **Mapped GDPR Articles:** ${policy.gdpr.length ? policy.gdpr.join(', ') : 'N/A'}`,
    '',
    '## Overview',
    '',
    policy.summary,
    '',
  ]

  for (const section of policy.sections) {
    lines.push(`## ${section.heading}`, '', section.body, '')
  }

  lines.push('## Mandatory Requirements', '')
  for (const req of policy.keyRequirements)
    lines.push(`- ${req}`)
  lines.push('')

  if (policy.relatedChecks.length > 0) {
    lines.push(
      '## Automated Stacks Technical Enforcement',
      '',
      `The following automated \`buddy compliance:check\` controls provide continuous verification for this policy:`,
      '',
      ...policy.relatedChecks.map(checkId => `- \`${checkId}\``),
      '',
    )
  }

  lines.push(
    '## Policy Approval & Revision History',
    '',
    '| Version | Effective Date | Approved By | Notes |',
    '| --- | --- | --- | --- |',
    `| 1.0 | ${effectiveDate} | ${policy.ownerRole} | Initial adoption from Stacks Compliance Library |`,
    '',
  )

  return lines.join('\n')
}

/** A repeated check supersedes its earlier result in both views. */
function latestChecks(results: readonly ComplianceCheckResult[]): Map<string, ComplianceCheckResult> {
  return new Map(results.map(check => [check.id, check]))
}

/**
 * Cross-references every catalogued SOC 2, HIPAA, and GDPR criterion with
 * live `compliance:check` results, evidence files, and written policy templates.
 */
export function buildCriteriaCoverage(checkResults: readonly ComplianceCheckResult[]): ComplianceCriterionCoverage[] {
  const latest = [...latestChecks(checkResults).values()]
  const evidenceByStandard = EVIDENCE_ITEMS.map(item => ({
    file: item.file,
    supports: evidenceCriteria(item),
  }))

  return COMPLIANCE_CRITERIA_CATALOG.map((spec) => {
    const matchedChecks = latest
      .filter(check => check[spec.standard].includes(spec.code))
      .map(check => ({ id: check.id, title: check.title, status: check.status }))

    const evidenceFiles = evidenceByStandard
      .filter(entry => entry.supports[spec.standard].includes(spec.code))
      .map(entry => entry.file)

    const policyIds = COMPLIANCE_POLICIES
      .filter(policy => policy[spec.standard].includes(spec.code))
      .map(policy => policy.id)

    let status: CriterionCoverageStatus
    if (matchedChecks.length === 0)
      status = 'policy-only'
    else if (matchedChecks.some(c => c.status === 'fail'))
      status = 'attention'
    else if (matchedChecks.every(c => c.status === 'pass'))
      status = 'covered'
    else
      status = 'manual'

    return {
      ...spec,
      status,
      checks: matchedChecks,
      evidenceFiles,
      policyIds,
    }
  })
}

/**
 * Evaluates the compliance risk register against live `compliance:check` results
 * so each risk displays real-time technical mitigation status and residual risk.
 */
export function evaluateRiskRegister(checkResults: readonly ComplianceCheckResult[]): EvaluatedComplianceRisk[] {
  const byId = latestChecks(checkResults)

  return COMPLIANCE_RISK_CATALOG.map((risk) => {
    if (risk.mitigatingChecks.length === 0) {
      return {
        ...risk,
        mitigationStatus: 'policy-driven',
        residualLevel: risk.impact === 'critical' ? 'high' : 'medium',
        passingChecks: [],
        failingChecks: [],
        manualChecks: [],
      }
    }

    const passingChecks: string[] = []
    const failingChecks: string[] = []
    const manualChecks: string[] = []

    for (const id of risk.mitigatingChecks) {
      const found = byId.get(id)
      if (!found)
        continue

      if (found.status === 'pass')
        passingChecks.push(id)
      else if (found.status === 'fail')
        failingChecks.push(id)
      else
        manualChecks.push(id)
    }

    const evaluatedTotal = passingChecks.length + failingChecks.length + manualChecks.length
    let mitigationStatus: RiskMitigationStatus
    let residualLevel: RiskLevel

    if (evaluatedTotal === 0) {
      mitigationStatus = 'policy-driven'
      residualLevel = risk.impact === 'critical' ? 'high' : 'medium'
    }
    else if (failingChecks.length > 0) {
      mitigationStatus = 'exposed'
      residualLevel = risk.impact === 'critical' ? 'critical' : 'high'
    }
    else if (manualChecks.length > 0 || passingChecks.length < risk.mitigatingChecks.length) {
      mitigationStatus = 'partial'
      residualLevel = 'medium'
    }
    else {
      mitigationStatus = 'mitigated'
      residualLevel = 'low'
    }

    return {
      ...risk,
      mitigationStatus,
      residualLevel,
      passingChecks,
      failingChecks,
      manualChecks,
    }
  })
}

function norm(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase()
}

/**
 * Builds the third-party vendor & subprocessor risk catalog from the running
 * Stacks app's declared drivers so operators see which subprocessors are active
 * and which DPAs, BAAs, and SOC 2 reports need to be on file.
 */
export function detectSubprocessorCatalog(signals: StackIntegrationSignals): ComplianceVendorEntry[] {
  const db = norm(signals.databaseDriver)
  const cache = norm(signals.cacheDriver)
  const email = norm(signals.emailDriver)
  const payment = norm(signals.paymentDriver)
  const ai = norm(signals.aiProvider)
  const search = norm(signals.searchDriver)
  const storage = norm(signals.storageDriver)
  const cloud = norm(signals.cloudDriver)
  const queue = norm(signals.queueDriver)

  const awsSources = [
    cloud === 'aws' ? 'config/cloud.ts (aws)' : '',
    storage === 's3' ? 'config/filesystems.ts (s3)' : '',
    email === 'ses' ? 'config/email.ts (ses)' : '',
    queue === 'sqs' ? 'config/queue.ts (sqs)' : '',
    ai === 'bedrock' ? 'config/ai.ts (bedrock)' : '',
    db === 'dynamodb' ? 'config/database.ts (dynamodb)' : '',
  ].filter(Boolean)

  const vendors: ComplianceVendorEntry[] = [
    {
      id: 'vendor-aws',
      name: 'Amazon Web Services (AWS)',
      category: 'Cloud Infrastructure & Storage',
      active: awsSources.length > 0,
      detectedFrom: awsSources.length > 0 ? awsSources.join(', ') : null,
      riskTier: 'critical',
      dataCategories: ['Application workloads', 'Database backups', 'Object storage', 'Transactional email (SES)'],
      agreementsRequired: ['AWS DPA (GDPR Art. 28)', 'AWS BAA (HIPAA)', 'SOC 2 Type II + ISO 27001 via AWS Artifact'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Enable AWS CloudTrail, GuardDuty, and AWS Config (`buddy compliance:check --cloud`).',
        'Download latest SOC 2 Type II report from AWS Artifact.',
        'Sign AWS HIPAA BAA in AWS Artifact if processing ePHI.',
      ],
    },
    {
      id: 'vendor-stripe',
      name: 'Stripe',
      category: 'Payment Processing',
      active: payment === 'stripe',
      detectedFrom: payment === 'stripe' ? 'config/payment.ts (stripe)' : null,
      riskTier: 'critical',
      dataCategories: ['Billing profiles', 'Payment tokens', 'Invoices & tax metadata'],
      agreementsRequired: ['Stripe DPA', 'PCI DSS AoC (Level 1)', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Keep raw cardholder data tokenized exclusively in Stripe Elements/Checkout.',
        'Verify webhook signing secrets are encrypted in `.env`.',
        'Archive Stripe PCI AoC and SOC 2 Type II annually.',
      ],
    },
    {
      id: 'vendor-email-relay',
      name: email === 'sendgrid' ? 'Twilio SendGrid' : email === 'mailgun' ? 'Mailgun' : email === 'postmark' ? 'Postmark' : email === 'resend' ? 'Resend' : 'External SMTP / Email Relay',
      category: 'Transactional Email',
      active: Boolean(email && !['log', 'ses', 'array', 'local', 'none'].includes(email)),
      detectedFrom: email && !['log', 'ses', 'array', 'local', 'none'].includes(email) ? `config/email.ts (${email})` : null,
      riskTier: 'high',
      dataCategories: ['Recipient email addresses', 'Password reset / MFA emails', 'Notification bodies'],
      agreementsRequired: ['Processor DPA (GDPR Art. 28)', 'HIPAA BAA (if ePHI in notifications)', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Enforce SPF, DKIM, and DMARC records on sending domains.',
        'Avoid placing sensitive ePHI or raw secrets inside outbound email bodies.',
        'Confirm TLS enforcement for SMTP/API relay endpoints.',
      ],
    },
    {
      id: 'vendor-ai-provider',
      name: ai === 'anthropic' ? 'Anthropic' : ai === 'openai' ? 'OpenAI' : 'External LLM / AI Provider',
      category: 'AI & Model Inference',
      active: ai === 'openai' || ai === 'anthropic',
      detectedFrom: (ai === 'openai' || ai === 'anthropic') ? `config/ai.ts (${ai})` : null,
      riskTier: 'high',
      dataCategories: ['Prompts & completions', 'Document embeddings', 'Assistant context'],
      agreementsRequired: ['AI Vendor DPA + Zero-Data-Retention Addendum', 'HIPAA BAA (if ePHI sent to LLM)', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Confirm API tier opts out of training on customer prompts/completions.',
        'Strip or minimize PII/ePHI before calling external LLM endpoints.',
        'Store provider API keys strictly in encrypted `.env` files.',
      ],
    },
    {
      id: 'vendor-managed-db',
      name: db === 'postgres' || db === 'postgresql' ? 'Managed PostgreSQL' : db === 'mysql' ? 'Managed MySQL' : db === 'turso' ? 'Turso (libSQL)' : 'Managed Relational Database',
      category: 'Primary Database',
      active: Boolean(db && !['sqlite', 'memory', 'dynamodb'].includes(db)),
      detectedFrom: db && !['sqlite', 'memory', 'dynamodb'].includes(db) ? `config/database.ts (${db})` : null,
      riskTier: 'critical',
      dataCategories: ['Application records', 'User credentials (hashed)', 'Personal data & audit logs'],
      agreementsRequired: ['Host DPA', 'HIPAA BAA (if ePHI stored)', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Require TLS (`DB_SSL=true`) and private subnet/VPC peering.',
        'Verify encryption at rest and automated point-in-time backups.',
        'Run quarterly restore drills (`buddy db:restore-test`).',
      ],
    },
    {
      id: 'vendor-search',
      name: search === 'algolia' ? 'Algolia' : search === 'meilisearch' ? 'Meilisearch' : 'Hosted Search Engine',
      category: 'Full-Text Search',
      active: Boolean(search && !['none', 'local', 'database', 'sqlite'].includes(search)),
      detectedFrom: search && !['none', 'local', 'database', 'sqlite'].includes(search) ? `config/search-engine.ts (${search})` : null,
      riskTier: 'medium',
      dataCategories: ['Indexed catalog & searchable model fields'],
      agreementsRequired: ['Processor DPA (if indexing user data)', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Verify sensitive/encrypted model attributes are excluded from search indexes (`sensitive-fields` check).',
        'Use scoped search-only API keys on client surfaces.',
      ],
    },
    {
      id: 'vendor-redis',
      name: 'Managed Redis / Cache',
      category: 'Cache, Sessions & Queues',
      active: cache === 'redis' || queue === 'redis',
      detectedFrom: [cache === 'redis' ? 'config/cache.ts (redis)' : '', queue === 'redis' ? 'config/queue.ts (redis)' : ''].filter(Boolean).join(', ') || null,
      riskTier: 'high',
      dataCategories: ['Session tokens', 'Rate-limit counters', 'Queued background job payloads'],
      agreementsRequired: ['Infrastructure Host DPA', 'SOC 2 Type II'],
      reviewCadence: 'Annual',
      dueDiligenceChecklist: [
        'Require AUTH credentials and TLS (`rediss://`) over non-loopback networks.',
        'Keep job payloads free of unencrypted secrets and raw ePHI.',
      ],
    },
  ]

  // Active subprocessors first, then reference catalog entries
  return vendors.sort((a, b) => Number(b.active) - Number(a.active))
}

/** Validated set of every check ID across app and cloud suites (useful for tests/audits). */
export function allRegisteredComplianceCheckIds(): Set<string> {
  return new Set([
    ...COMPLIANCE_CHECKS.map(c => c.id),
    ...CLOUD_COMPLIANCE_CHECKS.map(c => c.id),
  ])
}
