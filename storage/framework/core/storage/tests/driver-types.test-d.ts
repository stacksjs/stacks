import type { ChecksumOptions, FileContents, MimeTypeOptions, PublicUrlOptions, TemporaryUrlOptions, Visibility } from '@stacksjs/types'
import type { WritableFileData } from '../src/files'
import { aws } from '../src/drivers/aws'
import { bun } from '../src/drivers/bun'
import { local } from '../src/drivers/local'
import { memory } from '../src/drivers/memory'
import { writeFile } from '../src/files'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// All 4 storage drivers expose strict parameter types without any
const drivers = [aws, bun, local, memory] as const
const checkDrivers = () => drivers.map(d => [
  d.write('a.txt', 'hello' satisfies FileContents),
  d.changeVisibility('a.txt', 'public' satisfies Visibility),
  d.publicUrl('a.txt', { domain: 'https://cdn.example.com' } satisfies PublicUrlOptions),
  d.temporaryUrl('a.txt', { expiresIn: 60 } satisfies TemporaryUrlOptions),
  d.checksum('a.txt', { algorithm: 'sha256' } satisfies ChecksumOptions),
  d.mimeType('a.txt', { useExtension: true } satisfies MimeTypeOptions),
])
void checkDrivers

// writeFile accepts string, binary, Blob, and Response without using any
type _WriteParam = Expect<Equal<Parameters<typeof writeFile>[1], WritableFileData>>
const checkWrite = () => [
  writeFile('a.txt', 'hello'),
  writeFile('b.bin', new Uint8Array([1, 2, 3])),
  writeFile('c.txt', new Blob(['hi'])),
  writeFile('d.txt', new Response('ok')),
]
void checkWrite

type _All = [_WriteParam]
export type { _All }
