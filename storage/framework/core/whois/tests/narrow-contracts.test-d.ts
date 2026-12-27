import type { WhoIsDefaultParsedData, WhoIsParser, WhoIsResponse } from '../src'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// WhoIsResponse.parsedData defaults to WhoIsDefaultParsedData | null, never any
export type _ParsedDataNotAny = AssertTrue<IsAny<WhoIsResponse['parsedData']> extends false ? true : false>
export type _ParsedDataDomainName = AssertTrue<NonNullable<WhoIsResponse['parsedData']>['Domain Name'] extends string ? true : false>
export type _ParsedDataDomainStatus = AssertTrue<NonNullable<WhoIsResponse['parsedData']>['Domain Status'] extends string[] ? true : false>

// WhoIsParser.parseData preserves custom template shapes and narrows default output
type DefaultParsed = ReturnType<typeof WhoIsParser.parseData<WhoIsDefaultParsedData>>
export type _ParserDefaultNotAny = AssertTrue<IsAny<DefaultParsed> extends false ? true : false>
export type _ParserCustomTemplate = AssertTrue<ReturnType<typeof WhoIsParser.parseData<{ Custom: string }>>['Custom'] extends string ? true : false>
