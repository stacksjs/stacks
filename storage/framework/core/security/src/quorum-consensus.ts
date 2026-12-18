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

export function evaluateQuorumVotes(votes: readonly QuorumVote[], policy: QuorumPolicy): QuorumConsensusResult {
  const nowMs = policy.nowMs ?? Date.now()
  const maxAge = policy.maxVoteAgeMs ?? Number.POSITIVE_INFINITY
  const latestByVoter = new Map<string, QuorumVote>()
  let staleVotesIgnored = 0

  for (const vote of votes) {
    if (vote.timestampMs !== undefined && nowMs - vote.timestampMs > maxAge) {
      staleVotesIgnored += 1
      continue
    }
    latestByVoter.set(vote.voterId.trim(), vote)
  }

  let approveWeight = 0
  let rejectWeight = 0
  for (const v of latestByVoter.values()) {
    const w = Math.max(0, v.weight ?? 1)
    if (v.decision === 'approve') approveWeight += w
    else if (v.decision === 'reject') rejectWeight += w
  }

  const validVoterCount = latestByVoter.size
  const minVoters = policy.minDistinctVoters ?? 1

  if (approveWeight >= policy.requiredApproveWeight && validVoterCount >= minVoters) {
    return { reached: true, outcome: 'approved', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
  }
  if (rejectWeight >= policy.requiredApproveWeight && validVoterCount >= minVoters) {
    return { reached: true, outcome: 'rejected', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
  }
  return { reached: false, outcome: 'pending', approveWeight, rejectWeight, validVoterCount, staleVotesIgnored }
}
