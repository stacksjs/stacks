import { frameworkExternal, intro, outro, transpilePackage } from './src'

const { startTime } = await intro({
  dir: import.meta.dir,
})

await transpilePackage({
  dir: import.meta.dir,
  external: frameworkExternal(['bun', '@dtsx/bun'], import.meta.dir),
})

await outro({
  dir: import.meta.dir,
  startTime,
  result: { errors: [], warnings: [] },
})
