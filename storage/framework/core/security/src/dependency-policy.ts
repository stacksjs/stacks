export interface DependencyPolicyViolation {
  packageName: string
  spec: string
  severity: 'high' | 'medium'
  rule: 'wildcard_or_latest' | 'insecure_http_tarball' | 'unpinned_git_ref' | 'blocked_package'
  message: string
}

export interface DependencyPolicyReport {
  compliant: boolean
  checkedCount: number
  violations: DependencyPolicyViolation[]
}

export function auditDependencyPolicy(
  dependencies: Record<string, string>,
  options: { blockedPackages?: string[] } = {},
): DependencyPolicyReport {
  const blocked = new Set((options.blockedPackages ?? []).map(p => p.toLowerCase()))
  const violations: DependencyPolicyViolation[] = []
  const entries = Object.entries(dependencies)

  for (const [name, rawSpec] of entries) {
    const spec = rawSpec.trim()

    if (blocked.has(name.toLowerCase())) {
      violations.push({
        packageName: name,
        spec,
        severity: 'high',
        rule: 'blocked_package',
        message: `Package ${name} is on the organization blocklist.`,
      })
    }

    if (spec === '*' || spec.toLowerCase() === 'latest' || spec === 'x') {
      violations.push({
        packageName: name,
        spec,
        severity: 'high',
        rule: 'wildcard_or_latest',
        message: `Unpinned dependency version (${spec}) allows arbitrary breaking or malicious upgrades.`,
      })
    }

    if (/^http:\/\//i.test(spec)) {
      violations.push({
        packageName: name,
        spec,
        severity: 'high',
        rule: 'insecure_http_tarball',
        message: `Plaintext HTTP tarball URL (${spec}) is vulnerable to MITM tampering.`,
      })
    }

    if (/^git(?:\+https?|\+ssh)?:\/\//i.test(spec) && !/#[a-f0-9]{40}$/i.test(spec)) {
      violations.push({
        packageName: name,
        spec,
        severity: 'medium',
        rule: 'unpinned_git_ref',
        message: `Git dependency (${spec}) is not pinned to an immutable 40-char commit SHA.`,
      })
    }
  }

  return {
    compliant: violations.length === 0,
    checkedCount: entries.length,
    violations,
  }
}
