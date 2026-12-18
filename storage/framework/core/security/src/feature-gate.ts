import type { SqliteKvStore } from './sqlite-store'
import { createHash } from 'node:crypto'

/**
 * Per-Tenant Feature Flag & Emergency Kill-Switch Evaluator backed by `SqliteKvStore`.
 *
 * Allows disabling risky autonomous workflows globally or per tenant immediately
 * without a deploy, plus deterministic percentage rollouts keyed by `(flag, tenantId)`.
 */

export interface FeatureFlagPolicy {
  key: string
  defaultEnabled: boolean
  globalKillSwitch: boolean
  rolloutPercent: number // 0..100
  tenantOverrides: Record<string, boolean>
  updatedAt: string
}

export function createFeatureGateManager(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
) {
  const namespace = options.namespace ?? 'feature_gates'

  function bucket0To99(flagKey: string, tenantId: string): number {
    const hash = createHash('sha256').update(`${flagKey}:${tenantId}`).digest()
    return hash.readUInt16BE(0) % 100
  }

  return {
    setPolicy(
      key: string,
      policy: Partial<Omit<FeatureFlagPolicy, 'key' | 'updatedAt'>>,
      nowMs: number = Date.now(),
    ): FeatureFlagPolicy {
      const clean = key.trim().slice(0, 80)
      const prev = kv.get<FeatureFlagPolicy>(namespace, clean, nowMs)
      const next: FeatureFlagPolicy = {
        key: clean,
        defaultEnabled: policy.defaultEnabled ?? prev?.defaultEnabled ?? true,
        globalKillSwitch: policy.globalKillSwitch ?? prev?.globalKillSwitch ?? false,
        rolloutPercent: Math.max(0, Math.min(100, Math.floor(policy.rolloutPercent ?? prev?.rolloutPercent ?? 100))),
        tenantOverrides: { ...(prev?.tenantOverrides ?? {}), ...(policy.tenantOverrides ?? {}) },
        updatedAt: new Date(nowMs).toISOString(),
      }
      kv.set(namespace, clean, next, null, nowMs)
      return next
    },

    setTenantOverride(key: string, tenantId: string | number, enabled: boolean, nowMs: number = Date.now()): FeatureFlagPolicy {
      const clean = key.trim().slice(0, 80)
      const prev = kv.get<FeatureFlagPolicy>(namespace, clean, nowMs)
      return this.setPolicy(clean, {
        tenantOverrides: { ...(prev?.tenantOverrides ?? {}), [String(tenantId)]: enabled },
      }, nowMs)
    },

    triggerKillSwitch(key: string, killed: boolean = true, nowMs: number = Date.now()): FeatureFlagPolicy {
      return this.setPolicy(key, { globalKillSwitch: killed }, nowMs)
    },

    isEnabled(key: string, tenantId: string | number, fallback: boolean = true, nowMs: number = Date.now()): { enabled: boolean, reason: string } {
      const clean = key.trim().slice(0, 80)
      const tid = String(tenantId)
      const policy = kv.get<FeatureFlagPolicy>(namespace, clean, nowMs)
      if (!policy)
        return { enabled: fallback, reason: 'default_fallback' }
      if (policy.globalKillSwitch)
        return { enabled: false, reason: 'global_kill_switch' }
      if (tid in policy.tenantOverrides)
        return { enabled: Boolean(policy.tenantOverrides[tid]), reason: 'tenant_override' }
      if (policy.rolloutPercent <= 0)
        return { enabled: false, reason: 'rollout_zero' }
      if (policy.rolloutPercent < 100) {
        const hit = bucket0To99(clean, tid) < policy.rolloutPercent
        return { enabled: hit, reason: hit ? 'rollout_included' : 'rollout_excluded' }
      }
      return { enabled: policy.defaultEnabled, reason: 'policy_default' }
    },

    listPolicies(nowMs: number = Date.now()): FeatureFlagPolicy[] {
      return kv.list<FeatureFlagPolicy>(namespace, nowMs).map(item => item.value)
    },
  }
}
