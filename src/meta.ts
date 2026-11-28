import {
	type AnyProcedureContract,
	type AnySchema,
	getAsyncIteratorObjectSchemasDetails
} from '@orpc/contract'
import type { AnyProcedure } from '@orpc/server'
import {
	FN_META_KEY,
	openapiRoute,
	procedureDefinition,
	readStoredFnMeta,
	withStoredFnMeta
} from './compatibility.js'

export { FN_META_KEY }

/**
 * Picks procedures by `(procedure, path)`; also fits oRPC's handler and
 * OpenAPI generator `filter`.
 */
export type ProcedureFilter = (
	procedure: AnyProcedureContract | AnyProcedure,
	path: readonly string[]
) => boolean

/** Procedures whose route has `tag`: `listTools(router, { filter: hasTag('external') })`. */
export const hasTag =
	(tag: string): ProcedureFilter =>
	(procedure) =>
		openapiRoute(procedure).tags?.includes(tag) ?? false

/** Procedures every filter accepts: `allOf(hasTag('external'), not(hasTag('beta')))`. */
export const allOf =
	(...filters: readonly ProcedureFilter[]): ProcedureFilter =>
	(procedure, path) =>
		filters.every((filter) => filter(procedure, path))

/** Procedures whose route has every one of `tags`: `hasTags('external', 'mcp-support')`. */
export const hasTags = (...tags: readonly string[]): ProcedureFilter =>
	allOf(...tags.map(hasTag))

/** Procedures at least one filter accepts. */
export const anyOf =
	(...filters: readonly ProcedureFilter[]): ProcedureFilter =>
	(procedure, path) =>
		filters.some((filter) => filter(procedure, path))

/** Procedures `filter` rejects. */
export const not =
	(filter: ProcedureFilter): ProcedureFilter =>
	(procedure, path) =>
		!filter(procedure, path)

/** What `fn()` stores under `FN_META_KEY` in oRPC's procedure meta. */
export type StoredFnMeta = {
	name: string
	procedure: string
	meta: Record<string, unknown>
	stream: boolean
	/** Guard values set on the route. */
	guards?: Record<string, unknown>
	/** Guards decided per call through `guardResolvers`. */
	dynamicGuards?: readonly string[]
}

export type FnMeta<
	TMeta extends object = Record<string, unknown>,
	TKey extends string = string
> = {
	/** `fn({ name })`, also the OpenAPI operationId; undefined if not made by `fn()`. */
	name: string | undefined
	/** The `procedures` key the route was built from. */
	procedure: TKey | undefined
	/** The app's typed meta (`createFn({ meta })`) declared on this route. */
	meta: Partial<TMeta>
	/** Route description, falling back to summary, falling back to ''. */
	description: string
	summary: string | undefined
	method: string | undefined
	/** The route's own `path`, without a builder or router `prefix`. */
	path: string | undefined
	stream: boolean
	tags: readonly string[]
	/**
	 * The route's input schema. Undefined when it has none, or when a plain
	 * oRPC procedure stacks several `.input()` calls (a `fn()` route cannot).
	 */
	inputSchema: AnySchema | undefined
	/** The route's output schema, undefined for none or several (see `inputSchema`). */
	outputSchema: AnySchema | undefined
	/** Guard values set on the route (`permission: 'deal.read'`). */
	guards: Record<string, unknown>
	/** Guards the route decides per call through `guardResolvers`. */
	dynamicGuards: readonly string[]
}

/**
 * The type-only property `fn()`, `fnLive()` and `createPubSub()` add to the
 * procedures they return, so `readFnMeta` knows the route's meta type and
 * procedure key. It never exists at runtime. Exported so the declarations
 * an app emits for its routes and routers (`tsc --declaration`) can name it.
 */
export type FnBrand<TMeta extends object, TKey extends string> = {
	readonly '~orpc-fn'?: { meta: TMeta; procedure: TKey }
}

type BrandOf<T> = T extends { readonly '~orpc-fn'?: infer TStored }
	? Exclude<TStored, undefined>
	: never

type MetaFrom<T> = [BrandOf<T>] extends [never]
	? Record<string, unknown>
	: BrandOf<T> extends { meta: infer M extends object }
		? M
		: Record<string, unknown>

type KeyFrom<T> = [BrandOf<T>] extends [never]
	? string
	: BrandOf<T> extends { procedure: infer K extends string }
		? K
		: string

/**
 * What `readFnMeta` returns for `T`: the app's meta type and the procedure
 * key of a `fn()` route, `Record<string, unknown>` and `string` for any other
 * procedure.
 */
export type FnMetaOf<T> = FnMeta<MetaFrom<T>, KeyFrom<T>>

/** Declares the route metadata contract; it does not provide defaults. */
export function defineMeta<T extends object>(): T {
	return {} as T
}

/** Also reads the procedures a `ProcedureFilter` or a router walk gets. */
export function readFnMeta<T extends AnyProcedure | AnyProcedureContract>(
	procedure: T
): FnMetaOf<T> {
	const def = procedureDefinition(procedure)
	const stored = readStoredFnMeta(procedure) as StoredFnMeta | undefined
	const route = openapiRoute(procedure)
	return {
		name: stored?.name,
		procedure: stored?.procedure as KeyFrom<T> | undefined,
		meta: (stored?.meta ?? {}) as Partial<MetaFrom<T>>,
		description: route.description ?? route.summary ?? '',
		summary: route.summary,
		method: route.method,
		path: route.path,
		tags: route.tags ?? [],
		stream:
			stored?.stream === true ||
			getAsyncIteratorObjectSchemasDetails(def.outputSchemas) !== undefined,
		inputSchema: single(def.inputSchemas),
		outputSchema: single(def.outputSchemas),
		guards: stored?.guards ?? {},
		dynamicGuards: stored?.dynamicGuards ?? []
	}
}

/**
 * A copy of a `fn()` route with `meta` merged over its app meta, e.g. a test
 * that needs a route with another approval rule:
 * `call(withFnMeta(route, { requiresHumanApproval: gate }), input, { context })`.
 * The route itself is unchanged.
 */
export function withFnMeta<T extends AnyProcedure>(
	procedure: T,
	meta: FnMetaOf<T>['meta']
): T {
	const stored = readStoredFnMeta(procedure) as StoredFnMeta | undefined
	if (!stored)
		throw new TypeError('orpc-fn: withFnMeta needs a procedure made with fn()')
	return withStoredFnMeta(procedure, {
		...stored,
		meta: { ...stored.meta, ...meta }
	})
}

function single(schemas: readonly AnySchema[]): AnySchema | undefined {
	return schemas.length === 1 ? schemas[0] : undefined
}

/** Tool-safe name (`a-z0-9-_`): `Users.Get` becomes `users-get`. */
export function toToolName(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9-_]/g, '-')
}
