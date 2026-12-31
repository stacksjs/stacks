/** The parts of a CloudFormation template that name a container image. */
interface TaskTemplate {
  Resources?: Record<string, { Type?: string, Properties?: { ContainerDefinitions?: Array<{ Image?: unknown }> } }>
}

/** The image a deploy builds and pushes: its own repository per environment, its own tag per deploy. */
export function deployedImage(options: { accountId: string, region: string, projectName: string, environment: string, tag: string }): { repository: string, uri: string } {
  const repository = `${options.projectName}-${options.environment}-api`
  return { repository, uri: `${options.accountId}.dkr.ecr.${options.region}.amazonaws.com/${repository}:${options.tag}` }
}

/**
 * Run the stack's application containers from the image that was just pushed.
 *
 * ts-cloud's generator points them at `<slug>:latest`, a repository the deploy
 * never pushed to. A tag that never changes is no better in the right
 * repository: the template would read the same after every push, so
 * CloudFormation would report no updates and leave the old containers running.
 * Naming the exact image makes the stack update roll the service, wait for it,
 * and roll back to the image before when it does not become healthy.
 */
export function useContainerImage<T extends TaskTemplate>(template: T, slug: string, uri: string): T {
  const generated = `/${slug}:latest`
  const tasks = Object.entries(template.Resources ?? {}).filter(([, resource]) => resource.Type === 'AWS::ECS::TaskDefinition')
  let replaced = 0

  for (const [, resource] of tasks) {
    for (const container of resource.Properties?.ContainerDefinitions ?? []) {
      const image = typeof container.Image === 'string' ? container.Image : (container.Image as { 'Fn::Sub'?: unknown } | undefined)?.['Fn::Sub']
      if (typeof image !== 'string' || !image.endsWith(generated))
        continue

      container.Image = uri
      replaced++
    }
  }

  const services = tasks.filter(([id]) => !id.toLowerCase().includes('realtime'))
  if (services.length > 0 && replaced === 0)
    throw new Error(`No container in the generated stack runs ${generated.slice(1)}, so the image that was built would not be deployed.`)

  return template
}
