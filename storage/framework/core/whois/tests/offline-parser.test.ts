import { expect, test } from 'bun:test'
import { WhoIsParser } from '../src'

test('a blank field does not absorb an unrequested field as its value', () => {
  const raw = 'Registrar:\nRegistrar URL: https://example.test\nDomain Name: EXAMPLE.TEST'
  const result = WhoIsParser.parseData(raw, null)
  expect(result.Registrar).toBe('')
  expect(result['Domain Name']).toBe('EXAMPLE.TEST')
  expect(WhoIsParser.parseData('URL:\n  https://example.test', { URL: '' }).URL).toBe('https://example.test')
})

test('an indented list fills every entry in an array template and ends at the next field', () => {
  const raw = 'Name servers:\n    ns1.example.test\n    ns2.example.test\nNotes:\n    unrelated'
  const parsed = WhoIsParser.parseData(raw, { 'Name servers': [] })
  expect(parsed['Name servers']).toEqual(['ns1.example.test', 'ns2.example.test'])
})

test('registry field casing does not change output keys or lose repeated values', () => {
  const raw = 'DOMAIN NAME: EXAMPLE.TEST\ndomain status: active\nDomain Status: pending'
  const parsed = WhoIsParser.parseData(raw, null)
  expect(parsed['Domain Name']).toBe('EXAMPLE.TEST')
  expect(parsed['Domain Status']).toEqual(['active', 'pending'])
  expect(WhoIsParser.parseData('TAG: A\nTag: B', { TAG: '', Tag: '' })).toEqual({ TAG: 'A', Tag: 'B' })
})

test('carriage-return records stop at the footer without swallowing other fields', () => {
  const raw = 'Domain Name: EXAMPLE.TEST\rRegistrar: Sample\r>>> End\rRegistrar: Other'
  const parsed = WhoIsParser.parseData(raw, null)
  expect(parsed['Domain Name']).toBe('EXAMPLE.TEST')
  expect(parsed.Registrar).toBe('Sample')
})

test('uppercase record footers cannot overwrite parsed fields', () => {
  const raw = 'Registrar: Sample\nRECORD MAINTAINED BY Registry\nRegistrar: Other'
  expect(WhoIsParser.parseData(raw, null).Registrar).toBe('Sample')
})
