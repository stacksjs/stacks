import { describe, expect, test } from 'bun:test'
import { postCardExcerpt } from '../src/build'

/**
 * A post card used to append "..." whenever its text reached 200 characters,
 * so an author's own excerpt of that length, or a body that fit whole, read as
 * cut off when nothing was.
 */
describe('postCardExcerpt', () => {
  test('marks only a body that was actually cut', () => {
    const long = 'word '.repeat(60)
    expect(postCardExcerpt({ excerpt: null, body: long, content: '' }).truncated).toBe(true)
    expect(postCardExcerpt({ excerpt: null, body: 'x'.repeat(210), content: '' }).truncated).toBe(false)
  })

  test('never marks an excerpt the author wrote', () => {
    const written = 'y'.repeat(240)
    expect(postCardExcerpt({ excerpt: written, body: '', content: '' })).toEqual({ text: written, truncated: false })
  })

  test('strips markdown punctuation from the text', () => {
    expect(postCardExcerpt({ excerpt: '# Hello *there* [link]', body: '', content: '' }).text).toBe('Hello there link')
  })
})
