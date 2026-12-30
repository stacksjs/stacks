import { describe, expect, it } from 'bun:test'
import { countSpfDnsLookups, gradeEmailDomain, joinDnsTxtChunks } from '../src'

describe('@stacksjs/dns email domain health grader', () => {
  it('joins Bun-flattened 255-byte TXT chunks without creating duplicate records', () => {
    const chunk255 = 'a'.repeat(255)
    const joined = joinDnsTxtChunks([[chunk255], ['rest'], ['v=spf1 ~all']])
    expect(joined).toEqual([`${chunk255}rest`, 'v=spf1 ~all'])
  })

  it('detects SPF DNS lookup counts exceeding RFC 7208 limit of 10', async () => {
    const includes = Array.from({ length: 11 }, (_, i) => `include:s${i}.example.net`).join(' ')
    const res = await countSpfDnsLookups(`v=spf1 ${includes} ~all`, async () => [['v=spf1 ip4:198.51.100.1 ~all']])
    expect(res.count).toBe(11)
    expect(res.cycleDetected).toBe(false)
  })

  it('grades a well-configured domain A+ and flags weak or missing records', async () => {
    const good = await gradeEmailDomain('mail.acme.example', {
      selector: 'chq1',
      checkDnsbl: true,
      resolvers: {
        resolveMx: async () => [{ exchange: 'inbound.commshq.org', priority: 10 }],
        resolveCname: async host => host.startsWith('rp.') ? ['rp.commshq.org'] : host.startsWith('chq1.') ? ['abc.dkim.commshq.org'] : [],
        resolve4: async () => [],
        resolveTxt: async (host) => {
          if (host === 'mail.acme.example') return [['v=spf1 include:_spf.commshq.org -all']]
          if (host === '_dmarc.mail.acme.example') return [['v=DMARC1; p=reject; rua=mailto:dmarc+mail.acme.example@inbound.commshq.org']]
          if (host === '_mta-sts.mail.acme.example') return [['v=STSv1; id=20261230']]
          if (host === '_smtp._tls.mail.acme.example') return [['v=TLSRPTv1; rua=mailto:tls@acme.example']]
          if (host === 'default._bimi.mail.acme.example') return [['v=BIMI1; l=https://acme.example/logo.svg']]
          return []
        },
      },
    })
    expect(good.grade).toBe('A+')
    expect(good.score).toBe(100)

    const bad = await gradeEmailDomain('broken.example', {
      resolvers: {
        resolveMx: async () => [],
        resolveCname: async () => [],
        resolve4: async () => [],
        resolveTxt: async () => [],
      },
    })
    expect(bad.grade).toBe('F')
    expect(bad.score).toBeLessThan(20)
  })
})
