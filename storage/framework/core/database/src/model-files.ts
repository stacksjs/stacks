import type { Model } from '@stacksjs/types'
import { path } from '@stacksjs/path'
import { fs } from '@stacksjs/storage'

/**
 * Walk a models directory (recursively — both userland `app/Models` and
 * framework-default `defaults/app/Models` nest models in subdirectories,
 * e.g. `commerce/`, `Content/`) and load each model's default export.
 * Mirrors generate-database-schema.ts's `loadModelsFrom` — per-file import
 * failures are swallowed since a broken model file elsewhere shouldn't stop
 * this guarantee from covering the rest.
 */
export async function loadModelsFrom(dir: string): Promise<Array<{ filePath: string, model: Model }>> {
  const out: Array<{ filePath: string, model: Model }> = []
  if (!fs.existsSync(dir)) return out

  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await loadModelsFrom(fullPath)))
      continue
    }
    if (!entry.name.endsWith('.ts')) continue
    if (entry.name.startsWith('_') || entry.name.startsWith('index')) continue

    try {
      const imported = (await import(fullPath)).default as Model
      if (imported?.name || imported?.table)
        out.push({ filePath: fullPath, model: imported })
    }
    catch {
      // Per-file failure is non-fatal — same tolerance as the schema codegen.
    }
  }
  return out
}
