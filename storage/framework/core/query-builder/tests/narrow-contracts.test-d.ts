import type { WithExistsConstraint, WithExistsInput, WithExistsSubqueryBuilder } from '../src/with-exists'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// WithExistsConstraint defaults to WithExistsSubqueryBuilder, never any
export type _ConstraintParamNotAny = AssertTrue<IsAny<Parameters<WithExistsConstraint>[0]> extends false ? true : false>
export type _ConstraintParamIsSubqueryBuilder = AssertTrue<Parameters<WithExistsConstraint>[0] extends WithExistsSubqueryBuilder ? true : false>

// WithExistsInput preserves literal relation names and non-any builder constraints
type PostsInput = WithExistsInput<'posts' | 'comments'>
export type _AcceptsLiteralRelation = AssertTrue<'posts' extends PostsInput ? true : false>
export type _AcceptsAliasedRelation = AssertTrue<'posts as has_posts' extends PostsInput ? true : false>
