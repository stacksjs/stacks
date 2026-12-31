export interface QuorumVote {
  voterId: string
  decision: 'approve' | 'reject' | 'abstain'
  weight?: number
  timestampMs?: number
}

export interface QuorumPolicy {
  requiredApproveWeight: number
  minDistinctVoters?: number
  maxVoteAgeMs?: number
  nowMs?: number
}

export interface QuorumConsensusResult {
  reached: boolean
  outcome: 'approved' | 'rejected' | 'pending'
  approveWeight: number
  rejectWeight: number
  validVoterCount: number
  staleVotesIgnored: number
}

const MAX_FUTURE_SKEW_MS = 60_000

export function evaluateQuorumVotes(votes: readonly QuorumVote[], policy: QuorumPolicy): QuorumConsensusResult {
  const nowMs = Number.isFinite(policy.nowMs) ? policy.nowMs! : Date.now()
  const maxAge = policy.maxVoteAgeMs === undefined
    ? Number.POSITIVE_INFINITY
    : (Number.isFinite(policy.maxVoteAgeMs) && policy.maxVoteAgeMs >= 0 ? policy.maxVoteAgeMs : 0)
  const requiredWeight = policy.requiredApproveWeight
  const minVoters = policy.minDistinctVoters ?? 1

  if (!Number.isFinite(requiredWeight) || requiredWeight <= 0 || !Number.isInteger(minVoters) || minVoters < 1) {
    return {
      reached: false,
      outcome: 'pending',
      approveWeight: 0,
      rejectWeight: 0,
      validVoterCount: 0,
      staleVotesIgnored: votes.length,
    }
  }

  const latestByVoter = new Map<string, QuorumVote>()
  let staleVotesIgnored = 0

  for (const vote of votes) {
    const voterId = typeof vote.voterId === 'string' ? vote.voterId.trim() : ''

    if (!voterId) {
      staleVotesIgnored += 1
      continue
    }

    if (vote.weight !== undefined && (!Number.isFinite(vote.weight) || vote.weight < 0)) {
      staleVotesIgnored += 1
      continue
    }

    if (vote.timestampMs !== undefined) {
      if (!Number.isFinite(vote.timestampMs) || nowMs - vote.timestampMs > maxAge || vote.timestampMs - nowMs > MAX_FUTURE_SKEW_MS) {
        staleVotesIgnored += 1
        continue
      }
    }

    const existing = latestByVoter.get(voterId)

    if (existing && existing.timestampMs !== undefined && vote.timestampMs !== undefined && vote.timestampMs < existing.timestampMs) {
      staleVotesIgnored += 1
      continue
    }

    latestByVoter.set(voterId, vote)
  }

  let approveWeight = 0
  let rejectWeight = 0
  let approveVoters = 0
  let rejectVoters = 0

  for (const v of latestByVoter.values()) {
    const w = v.weight ?? 1

    if (v.decision === 'approve') {
      approveWeight += w
      approveVoters += 1
    }
    else if (v.decision === 'reject') {
      rejectWeight += w
      rejectVoters += 1
    }
  }

  const validVoterCount = latestByVoter.size
  const approveReached = approveWeight >= requiredWeight && approveVoters >= minVoters
  const rejectReached = rejectWeight >= requiredWeight && rejectVoters >= minVoters

  if (rejectReached) {
    return { reached: true, outcome: 'rejected', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
  }

  if (approveReached) {
    return { reached: true, outcome: 'approved', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
  }

  return { reached: false, outcome: 'pending', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
}
