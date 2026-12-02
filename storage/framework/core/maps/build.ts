import { intro, outro, transpilePackage } from '../build/src'

const { startTime } = await intro({ dir: import.meta.dir })

// Transpiled file by file, so every subpath (`drivers/mapshq`, `geocoder`)
// ships executable JavaScript.
await transpilePackage({ dir: import.meta.dir })

await outro({ dir: import.meta.dir, startTime, result: { errors: [], warnings: [] } })
