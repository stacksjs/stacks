import type { modelDefinitionToSchema, OpenApiModelDefinition } from '../src/generate-openapi'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// modelDefinitionToSchema takes OpenApiModelDefinition, never any
export type _ModelDefParamNotAny = AssertTrue<IsAny<Parameters<typeof modelDefinitionToSchema>[0]> extends false ? true : false>
export type _ModelDefMatchesInterface = AssertTrue<Parameters<typeof modelDefinitionToSchema>[0] extends OpenApiModelDefinition ? true : false>
