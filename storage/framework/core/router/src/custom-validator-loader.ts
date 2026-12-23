/**
 * On-demand loader for custom `app/Validators/*` validation modules.
 *
 * Kept separate from `action-validation.ts` so the router's synchronous
 * validation path never references custom-validator discovery modules unless
 * an action explicitly declares custom validators.
 */

export async function loadCustomValidatorModules(): Promise<{
  custom: typeof import('@stacksjs/validation/custom-validator')
  resolver: typeof import('@stacksjs/validation/validator-resolver')
}> {
  const [custom, resolver] = await Promise.all([
    import('@stacksjs/validation/custom-validator'),
    import('@stacksjs/validation/validator-resolver'),
  ])
  return { custom, resolver }
}
