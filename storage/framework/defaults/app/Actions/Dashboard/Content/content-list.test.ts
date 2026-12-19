import { expect, test } from 'bun:test'
import { parsePageListQuery } from './page-list'
import { parseCommentListQuery } from './comment-list'
import { parsePostListQuery } from './post-list'

test('content pagination accepts only safe decimal page numbers and sizes', () => {
  for (const parse of [parsePageListQuery, parseCommentListQuery, parsePostListQuery]) {
    for (const input of [{ page: '1e3' }, { page: '9007199254740993' }, { per_page: '0x19' }, { per_page: '1e1' }])
      expect(parse(key => (input as Record<string, unknown>)[key])).toHaveProperty('error')
    expect(parse(key => key === 'page' ? ['02', '3'] : undefined)).toMatchObject({ page: 2, perPage: 25 })
  }
})
