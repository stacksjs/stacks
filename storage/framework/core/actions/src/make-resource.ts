import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { log } from '@stacksjs/logging'
import * as p from '@stacksjs/path'
import { writeFile } from '@stacksjs/storage'
import { parseScaffoldName, resolveScaffoldPath } from './scaffold-utils'

export interface MakeResourceOptions {
  name?: string
  /** The model this resource is for */
  model?: string
  /** Create a collection resource */
  collection?: boolean
  [key: string]: any
}

/**
 * Create a new API resource file in app/Resources
 */
export async function makeResource(options: MakeResourceOptions): Promise<boolean> {
  const name = options.name

  if (!name) {
    log.error('Resource name is required')
    return false
  }

  // Validate name and compute distinct class names for single vs collection resources
  const parsed = parseScaffoldName(name)
  const strippedBase = parsed.className.replace(/(?:Resource|Collection)$/, '') || parsed.className
  const resourceName = options.collection
    ? `${strippedBase}Collection`
    : `${strippedBase}Resource`
  const modelName = options.model
    ? parseScaffoldName(options.model).className
    : strippedBase

  // Generate resource content
  const content = options.collection
    ? generateCollectionResourceContent(resourceName, `${strippedBase}Resource`, modelName)
    : generateResourceContent(resourceName, modelName)

  // Write the file within app/Resources
  const resourcesDir = p.appPath('Resources')
  const relativeFile = parsed.relDir ? `${parsed.relDir}/${resourceName}.ts` : `${resourceName}.ts`
  const filePath = resolveScaffoldPath(resourcesDir, relativeFile)

  try {
    mkdirSync(dirname(filePath), { recursive: true })
    await writeFile(filePath, content)
    log.success(`Created resource: ${filePath}`)
    return true
  }
  catch (error) {
    log.error(`Failed to create resource: ${(error as Error).message}`)
    return false
  }
}

/**
 * Generate resource file content
 */
function generateResourceContent(resourceName: string, modelName: string): string {
  return `import type { Request } from '@stacksjs/router'
import { JsonResource } from '@stacksjs/api'

/**
 * ${resourceName}
 *
 * Transforms ${modelName} model data for API responses.
 *
 * @example
 * // Single resource
 * return new ${resourceName}(${modelName.toLowerCase()}).toResponse()
 *
 * // Collection
 * return ${resourceName}.collection(${modelName.toLowerCase()}s).toResponse()
 *
 * // With additional data
 * return new ${resourceName}(${modelName.toLowerCase()})
 *   .withAdditional({ message: 'Success' })
 *   .toResponse()
 */

// TODO: Import or define your ${modelName} type
interface ${modelName} {
  id: number
  name: string
  created_at: Date
  updated_at: Date
  // Add your model properties here
}

export default class ${resourceName} extends JsonResource<${modelName}> {
  /**
   * Transform the resource into an array.
   */
  toArray(request?: Request): Record<string, any> {
    return {
      id: this.resource.id,
      name: this.resource.name,

      // Conditional fields
      // secret: this.when(request?.user?.isAdmin, this.resource.secret),

      // Loaded relationships
      // posts: this.whenLoaded('posts', () =>
      //   PostResource.collection(this.resource.posts)
      // ),

      // Relationship counts
      // posts_count: this.whenCounted('posts'),

      // Timestamps
      created_at: this.resource.created_at,
      updated_at: this.resource.updated_at,
    }
  }
}
`
}

/**
 * Generate collection resource file content
 */
function generateCollectionResourceContent(collectionName: string, baseResourceName: string, modelName: string): string {
  const itemClassName = baseResourceName === collectionName ? `${modelName}ItemResource` : baseResourceName

  return `import type { Request } from '@stacksjs/router'
import { JsonResource, ResourceCollection } from '@stacksjs/api'

/**
 * ${collectionName}
 *
 * Collection resource for ${modelName} with custom collection behavior.
 *
 * @example
 * return new ${collectionName}(${modelName.toLowerCase()}s).toResponse()
 */

// TODO: Import or define your ${modelName} type
interface ${modelName} {
  id: number
  name: string
  created_at: Date
  updated_at: Date
}

/**
 * Individual resource for the collection
 */
class ${itemClassName} extends JsonResource<${modelName}> {
  toArray(request?: Request): Record<string, any> {
    return {
      id: this.resource.id,
      name: this.resource.name,
      created_at: this.resource.created_at,
      updated_at: this.resource.updated_at,
    }
  }
}

/**
 * Collection resource with custom behavior
 */
export default class ${collectionName} extends ResourceCollection<${modelName}, ${itemClassName}> {
  constructor(resources: ${modelName}[]) {
    super(resources, ${itemClassName})
  }

  /**
   * Add collection-level data to the response
   */
  toResponse(request?: Request): Record<string, any> {
    return {
      ...super.toResponse(request),
      meta: {
        total: this.count(),
        // Add any collection-level metadata here
      },
    }
  }
}
`
}
