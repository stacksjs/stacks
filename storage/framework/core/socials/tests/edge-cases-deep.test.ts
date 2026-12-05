import { describe, expect, it } from 'bun:test'
import { countText, exceedsLimit, graphemes, LINK_LENGTH, Token } from '../src/index'

describe('socials text counting, graphemes & Token deep edge cases', () => {
  it('counts ZWJ emoji sequences, flags, and combining marks as single graphemes', () => {
    expect(graphemes('')).toBe(0)
    expect(graphemes('👨‍👩‍👧‍👦')).toBe(1) // family ZWJ sequence
    expect(graphemes('🇺🇸')).toBe(1) // regional indicator pair
    expect(graphemes('e\u0301')).toBe(1) // e + combining acute
    expect(countText('bluesky', '👨‍👩‍👧‍👦'.repeat(200))).toBe(200)
    expect(exceedsLimit('bluesky', '👨‍👩‍👧‍👦'.repeat(200), 300)).toBe(false)
    expect(exceedsLimit('bluesky', 'a'.repeat(301), 300)).toBe(true)
    // limit === 0 means unlimited
    expect(exceedsLimit('bluesky', 'a'.repeat(5000), 0)).toBe(false)
  })

  it('weights X (Twitter) CJK/emoji as 2, normalizes NFD to NFC, and counts URLs as LINK_LENGTH excluding trailing punctuation', () => {
    expect(countText('twitter', 'hello')).toBe(5)
    expect(countText('twitter', '日本語')).toBe(6) // 3 CJK chars * 2
    expect(countText('twitter', '👨‍👩‍👧‍👦')).toBe(2) // single emoji grapheme -> 2
    // NFD 'e\u0301' normalizes to NFC 'é' (codePoint <= 0x10FF -> weight 1)
    expect(countText('twitter', 'e\u0301')).toBe(1)
    // URL counts as LINK_LENGTH (23) regardless of actual length, trailing period stays outside link (+1)
    expect(countText('twitter', 'Visit https://example.com/very/long/path/that/exceeds/twenty/three.')).toBe('Visit '.length + LINK_LENGTH + 1)
    // Bare domain with common TLD also counts as link, while @mention domain does not
    expect(countText('twitter', 'stacksjs.com')).toBe(LINK_LENGTH)
    expect(countText('twitter', '@alice@example.com')).toBe('@alice@example.com'.length)
  })

  it('counts Mastodon remote mentions without server domain and respects custom instance linkLength', () => {
    expect(countText('mastodon', 'Hello @alice@mastodon.social!')).toBe('Hello @alice!'.length)
    expect(countText('mastodon', 'See https://stacksjs.com/docs', { linkLength: 10 })).toBe('See '.length + 10)
    // LinkedIn / default falls back to UTF-16 length
    expect(countText('linkedin', '😀')).toBe(2)
    expect(countText('threads', '😀')).toBe(1)
  })

  it('constructs Token with sensible defaults and explicit metadata', () => {
    const bare = new Token('acc_1')
    expect(bare.accessToken).toBe('acc_1')
    expect(bare.refreshToken).toBeNull()
    expect(bare.expiresIn).toBeNull()
    expect(bare.approvedScopes).toEqual([])

    const full = new Token('acc_2', 'ref_2', 3600, ['read', 'write'])
    expect(full.refreshToken).toBe('ref_2')
    expect(full.expiresIn).toBe(3600)
    expect(full.approvedScopes).toEqual(['read', 'write'])
  })
})
