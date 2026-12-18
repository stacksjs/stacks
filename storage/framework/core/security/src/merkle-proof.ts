import { createHash } from 'node:crypto'

export interface MerkleProofStep {
  position: 'left' | 'right'
  hash: string
}

export interface MerkleTreeResult {
  root: string
  leafCount: number
  leaves: string[]
  layers: string[][]
}

export interface MerkleInclusionProof {
  leafIndex: number
  leafHash: string
  root: string
  steps: MerkleProofStep[]
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hashLeaf(item: string | Uint8Array): string {
  // Domain separation prefix 0x00 prevents second-preimage attacks between leaf and internal nodes
  const payload = typeof item === 'string' ? Buffer.from(item, 'utf8') : Buffer.from(item)
  return sha256Hex(Buffer.concat([Buffer.from([0x00]), payload]))
}

function hashPair(leftHex: string, rightHex: string): string {
  // Domain separation prefix 0x01 for internal nodes
  return sha256Hex(Buffer.concat([Buffer.from([0x01]), Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex')]))
}

export function buildMerkleTree(items: ReadonlyArray<string | Uint8Array>): MerkleTreeResult {
  if (items.length === 0) {
    const emptyRoot = sha256Hex('EMPTY_MERKLE_TREE')
    return { root: emptyRoot, leafCount: 0, leaves: [], layers: [[emptyRoot]] }
  }
  const leaves = items.map(hashLeaf)
  const layers: string[][] = [leaves]
  let current = leaves

  while (current.length > 1) {
    const next: string[] = []
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!
      const right = current[i + 1] ?? left
      next.push(hashPair(left, right))
    }
    layers.push(next)
    current = next
  }

  return {
    root: current[0]!,
    leafCount: leaves.length,
    leaves,
    layers,
  }
}

export function getMerkleProof(tree: MerkleTreeResult, leafIndex: number): MerkleInclusionProof {
  if (leafIndex < 0 || leafIndex >= tree.leafCount) {
    throw new RangeError(`Leaf index ${leafIndex} out of bounds (leafCount=${tree.leafCount})`)
  }
  const steps: MerkleProofStep[] = []
  let idx = leafIndex

  for (let layerIdx = 0; layerIdx < tree.layers.length - 1; layerIdx++) {
    const layer = tree.layers[layerIdx]!
    const isRight = idx % 2 === 1
    const siblingIdx = isRight ? idx - 1 : Math.min(idx + 1, layer.length - 1)
    steps.push({
      position: isRight ? 'left' : 'right',
      hash: layer[siblingIdx]!,
    })
    idx = Math.floor(idx / 2)
  }

  return {
    leafIndex,
    leafHash: tree.leaves[leafIndex]!,
    root: tree.root,
    steps,
  }
}

export function verifyMerkleProof(item: string | Uint8Array, proof: MerkleInclusionProof): boolean {
  let computed = hashLeaf(item)
  if (computed !== proof.leafHash)
    return false
  for (const step of proof.steps) {
    computed = step.position === 'left'
      ? hashPair(step.hash, computed)
      : hashPair(computed, step.hash)
  }
  return computed === proof.root
}
