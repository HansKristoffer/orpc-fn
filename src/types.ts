import type {
	AnySchema,
	ErrorMap,
	InferSchemaInput,
	InferSchemaOutput,
	MergedErrorMap,
	ORPCErrorConstructorMap,
	Schema
} from '@orpc/contract'
import type {
	Context,
	DecoratedProcedure,
	MergedContext,
	Procedure
} from '@orpc/server'
import type { AuditRecorder, RouteAuditOption } from './audit/types.js'
import type { BoundCall } from './bound-call.js'
import type { OpenAPIRoute } from './compatibility.js'
import type { FnLogger } from './logger.js'
import type { SpanLike } from './otel.js'

export type MaybePromise<T> = T | Promise<T>

/**
 * An oRPC builder without input or output schema: `os`, `os.$context<T>()`,
 * `os.use(...)`. A schema set on the builder is rejected by `createFn`; set it
 * on the route instead.
 */
/* biome-ignore-start lint/suspicious/noExplicitAny: matches every builder's generic methods */
export type BuilderLike = {
	// Only schema-free builders have `router`; it keeps `os.output(...)` out.
	router(router: any): unknown
	meta(...plugins: any[]): unknown
	input(schema: any): unknown
	output(schema: any): unknown
	handler(handler: any): Procedure<any, any, any, any, any>
}
/* biome-ignore-end lint/suspicious/noExplicitAny: matches every builder's generic methods */

/** Input a procedure is called with (before its input schema runs). */
export type ProcedureInput<T> =
	T extends Procedure<
		infer _TInitial,
		infer _TCurrent,
		infer TInputSchema extends AnySchema,
		infer _TOut,
		infer _TErrors
	>
		? InferSchemaInput<TInputSchema>
		: unknown

/** What a procedure resolves to (after its output schema runs). */
export type ProcedureOutput<T> =
	T extends Procedure<
		infer _TInitial,
		infer _TCurrent,
		infer _TIn,
		infer TOutputSchema extends AnySchema,
		infer _TErrors
	>
		? InferSchemaOutput<TOutputSchema>
		: unknown

/** Context a procedure must be called with. */
export type ProcedureContext<T> =
	T extends Procedure<
		infer TContext,
		infer _TCurrent,
		infer _TIn,
		infer _TOut,
		infer _TErrors
	>
		? TContext
		: never

/** `Omit` that keeps each member of a union (handler params narrow by discriminant). */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
	? Omit<T, K>
	: never

/** `fn()` options stored as the route's OpenAPI meta; `RouteConfig` is derived from it. */
export const ROUTE_OPTION_KEYS = [
	'path',
	'method',
	'summary',
	'description',
	'deprecated',
	'successStatus',
	'successDescription',
	'inputStructure',
	'outputStructure',
	'tags'
] as const satisfies readonly (keyof OpenAPIRoute)[]

/**
 * `fn()` option names owned by the route itself. Guard keys must not
 * reuse them: such an option would be read as the route option and the guard
 * would never run.
 */
export const RESERVED_OPTION_KEYS = [
	...ROUTE_OPTION_KEYS,
	'name',
	'procedure',
	'input',
	'output',
	'handler',
	'live',
	'operationId',
	'meta',
	'stream',
	'errors',
	'guardResolvers',
	'audit'
] as const

export type ReservedOptionKey = (typeof RESERVED_OPTION_KEYS)[number]

/** Turns every key of `T` found in `K` into a readable type error. */
export type RejectKeys<T, K extends PropertyKey, TMessage extends string> = {
	[P in Extract<keyof T, K>]: TMessage
}

/** Params every handler receives; extras may not reuse these names. */
export const HANDLER_PARAM_KEYS = [
	'input',
	'context',
	'call',
	'signal',
	'span',
	'logger',
	'errors',
	'lastEventId'
] as const

export type HandlerParamKey = (typeof HANDLER_PARAM_KEYS)[number]

/** Params handlers receive when `createFn({ audit })` is configured. */
export type AuditHandlerParamKey = HandlerParamKey | 'audit'

/**
 * Handler extras must have known keys: an index signature would claim every
 * handler param. Intersected into `createFn`'s options to reject it.
 */
export type FiniteExtras<
	T,
	TReserved extends PropertyKey = HandlerParamKey
> = T extends unknown
	? string extends keyof T
		? { extras: 'orpc-fn: extras need known keys, not an index signature' }
		: number extends keyof T
			? { extras: 'orpc-fn: extras need known keys, not an index signature' }
			: Extract<keyof T, TReserved> extends never
				? unknown
				: { extras: 'orpc-fn: extras cannot shadow handler parameters' }
	: never

type ProcedureOf<TBuilder> = TBuilder extends {
	handler(handler: never): infer TProcedure
}
	? TProcedure
	: never

/** Context a route built from this builder is called with. */
export type InitialContextOf<TBuilder> = ProcedureContext<ProcedureOf<TBuilder>>

/** Context the handler sees, after the builder's middleware. */
export type CurrentContextOf<TBuilder> =
	ProcedureOf<TBuilder> extends Procedure<
		infer TInitial extends Context,
		infer TInjected extends Context,
		infer _TIn,
		infer _TOut,
		infer _TErrors
	>
		? MergedContext<TInitial, TInjected>
		: never

/** Pre-extracted builder types so `fn()`/`fnLive()`/`createPubSub()` do not re-extract `ProcedureOf<TBuilder>` per route. */
export type ProcedureSpec = {
	initial: Context
	/** What the builder's middleware adds (oRPC's second procedure type argument). */
	injected: Context
	/** What the handler sees: `initial` with `injected` merged over it. */
	current: Context
	errors: ErrorMap
}

export type ProcedureSpecOf<TBuilder> =
	ProcedureOf<TBuilder> extends Procedure<
		infer TInitial extends Context,
		infer TInjected extends Context,
		infer _TIn,
		infer _TOut,
		infer TErrors extends ErrorMap
	>
		? {
				initial: TInitial
				injected: TInjected
				current: MergedContext<TInitial, TInjected>
				errors: TErrors
			}
		: never

/** Fast-path empty route-local error maps to avoid redundant `MergedErrorMap` instantiations. */
export type ResolvedErrorMap<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string,
	TErrors extends ErrorMap
> = [TErrors] extends [never]
	? TDef['procedures'][TKey]['errors']
	: [keyof TErrors] extends [never]
		? TDef['procedures'][TKey]['errors']
		: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>

/**
 * Everything `createFn` inferred from its options. Route types read from it;
 * apps rarely spell it out.
 */
export type FnDefinition = {
	procedures: Record<string, ProcedureSpec>
	default: string
	extras: object
	extrasByProcedure?: Partial<Record<string, object>>
	guards: object
	requiredGuardValues?: string
	meta: object
	tag: string
	span: SpanLike
	logger: FnLogger
	/** Present only when `createFn({ audit })` is configured. */
	audit?: Record<string, unknown> | undefined
}

/** Route-level `audit` option when `createFn({ audit })` is configured, else `never`. */
export type FnRouteAudit<
	TDef extends FnDefinition,
	TInput,
	TKey extends keyof TDef['procedures'] & string
> = [TDef['audit']] extends [undefined]
	? never
	: RouteAuditOption<
			TInput,
			TDef['procedures'][TKey]['current'],
			Exclude<TDef['audit'], undefined>
		>

export type ProcedureKey<TDef extends FnDefinition> = keyof TDef['procedures'] &
	string

/** Context the handler of a `procedure: TKey` route receives. */
export type FnContext<
	TDef extends FnDefinition,
	TKey extends ProcedureKey<TDef>
> = TDef['procedures'][TKey]['current']

/** Union of every procedure's handler context: what guards and extras see. */
export type AnyFnContext<TDef extends FnDefinition> = {
	[K in ProcedureKey<TDef>]: FnContext<TDef, K>
}[ProcedureKey<TDef>]

export type GuardParams<TContext, TMeta> = {
	context: TContext
	input: unknown
	/** Route name (operationId). */
	name: string
	/** Procedures key the route was built from. */
	procedure: string
	meta: Partial<TMeta>
	signal: AbortSignal | undefined
}

/**
 * A check run before the handler. Its first parameter becomes an option on
 * `fn({...})`; the guard runs only on routes that set it. Throw (usually an
 * `ORPCError`) to refuse the call.
 */
/* biome-ignore-start lint/suspicious/noConfusingVoidType: union prevents accidental value returns while accepting assertion-style guards */
export type Guard<TValue, TParams> = (
	value: TValue,
	params: TParams
) => MaybePromise<void | boolean>
/* biome-ignore-end lint/suspicious/noConfusingVoidType: assertion-style guards */

// Unlike Exclude<unknown, undefined>, this also narrows unknown while preserving null.
type Defined<T> = T & (NonNullable<unknown> | null)

export type GuardOptions<TGuards, TRequired = never> = {
	[K in keyof TGuards]?: TGuards[K] extends (
		value: infer TValue,
		params: never
	) => unknown
		? K extends TRequired
			? Defined<TValue>
			: TValue
		: never
}

export type GuardResolvers<TGuards, TInput, TContext, TRequired = never> = {
	[K in keyof TGuards]?: (params: {
		input: TInput
		context: TContext
		signal: AbortSignal | undefined
	}) => MaybePromise<
		K extends TRequired
			? Defined<GuardOptions<TGuards>[K]>
			: GuardOptions<TGuards>[K]
	>
}

/** Match object spread: scoped extras replace shared keys, preserving unions. */
type MergeExtras<TShared, TScoped> = TShared extends unknown
	? TScoped extends unknown
		? Omit<TShared, keyof TScoped> & TScoped
		: never
	: never

/** Collapses an intersection into a single flat object type while preserving unions. */
type FlatObject<T> = T extends unknown ? { [K in keyof T]: T[K] } : never

/**
 * A `DecoratedProcedure` carrying the type-only `'~orpc-fn'` brand as a single
 * interface instead of an intersection, so `RouterClient` does not unwrap an
 * intersection on every procedure.
 */
export interface BrandedProcedure<
	TInitialContext extends Context,
	TInjectedContext extends Context,
	TInputSchema extends AnySchema,
	TOutputSchema extends AnySchema,
	TErrorMap extends ErrorMap,
	TMeta extends object,
	TKey extends string
> extends DecoratedProcedure<
		TInitialContext,
		TInjectedContext,
		TInputSchema,
		TOutputSchema,
		TErrorMap
	> {
	readonly '~orpc-fn'?: { meta: TMeta; procedure: TKey }
}

type AuditParamOf<TDef extends FnDefinition> = [TDef['audit']] extends [
	undefined
]
	? object
	: { audit: AuditRecorder<Exclude<TDef['audit'], undefined>> }

type ReservedParamKeysOf<TDef extends FnDefinition> = [TDef['audit']] extends [
	undefined
]
	? HandlerParamKey
	: AuditHandlerParamKey

/** Cached per `(TDef, TKey, TErrors)` so distinct route inputs do not bust the type alias cache. */
export type HandlerBaseParams<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string,
	TErrors extends ErrorMap = never
> = FlatObject<
	DistributiveOmit<
		MergeExtras<
			TDef['extras'],
			TDef extends { extrasByProcedure: infer E }
				? TKey extends keyof E
					? E[TKey]
					: object
				: object
		>,
		ReservedParamKeysOf<TDef>
	> &
		AuditParamOf<TDef> & {
			context: TDef['procedures'][TKey]['current']
			/** Calls another procedure with this context and signal, in a child span. */
			call: BoundCall<TDef['procedures'][TKey]['current']>
			/** Cancellation is inherited by nested calls; pass to interruptible I/O. */
			signal: AbortSignal | undefined
			/** Active OpenTelemetry span, undefined when `createFn({ otel })` is not set. */
			span: TDef['span'] | undefined
			logger: TDef['logger']
			lastEventId: string | undefined
			errors: ORPCErrorConstructorMap<ResolvedErrorMap<TDef, TKey, TErrors>>
		}
>

export type HandlerParams<
	TDef extends FnDefinition,
	TInput,
	TKey extends keyof TDef['procedures'] & string,
	TErrors extends ErrorMap = never
> = HandlerBaseParams<TDef, TKey, TErrors> & {
	input: TInput
}

/** Route options shared by every `fn()` overload. */
export interface RouteConfig<TTag extends string = string> {
	/** Required. Becomes the OpenAPI operationId and the span name (e.g. 'user.create'). */
	name: string
	path?: OpenAPIRoute['path']
	method?: OpenAPIRoute['method']
	summary?: OpenAPIRoute['summary']
	description?: OpenAPIRoute['description']
	deprecated?: OpenAPIRoute['deprecated']
	successStatus?: OpenAPIRoute['successStatus']
	successDescription?: OpenAPIRoute['successDescription']
	inputStructure?: OpenAPIRoute['inputStructure']
	outputStructure?: OpenAPIRoute['outputStructure']
	tags?: TTag[]
}

/** Cached per `(TDef, TKey)` independently of each route's input schema. */
export type FnRouteBase<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string
> = FlatObject<
	RouteConfig<TDef['tag']> &
		GuardOptions<TDef['guards'], TDef['requiredGuardValues']> & {
			meta?: TDef['meta']
			stream?: boolean
		} & ProcedureOption<TDef, TKey>
>

export type FnRouteOptions<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string,
	TInput = unknown,
	TErrors extends ErrorMap = never
> = FnRouteBase<TDef, TKey> & {
	errors?: TErrors
	guardResolvers?: GuardResolvers<
		TDef['guards'],
		TInput,
		TDef['procedures'][TKey]['current'],
		TDef['requiredGuardValues']
	>
	audit?: FnRouteAudit<TDef, TInput, TKey>
}

/**
 * Which `createFn({ procedures })` builder a route uses. Optional when
 * `createFn` has a `default`; required on every route when it has none.
 */
export type ProcedureOption<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string
> = [TDef['default']] extends [never]
	? { procedure: TKey }
	: { procedure?: TKey }

export type FnProcedure<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string,
	TInputSchema extends Schema<unknown, unknown>,
	TOutputSchema extends Schema<unknown, unknown>,
	TErrors extends ErrorMap = never
> = BrandedProcedure<
	TDef['procedures'][TKey]['initial'],
	TDef['procedures'][TKey]['injected'],
	TInputSchema,
	TOutputSchema,
	ResolvedErrorMap<TDef, TKey, TErrors>,
	TDef['meta'],
	TKey
>

type InputOf<T> = [T] extends [AnySchema] ? InferSchemaOutput<T> : unknown
type ReturnOf<TOut, TReturn> = [TOut] extends [AnySchema]
	? InferSchemaInput<TOut>
	: TReturn

/**
 * `fn()`: four overloads for input/output schema × inferred.
 *
 * Returns `BrandedProcedure` directly instead of `FnProcedure<TDef, ...>` so
 * emitted `.d.ts` files do not inline the entire `FnDefinition` (builders,
 * server `extras`/DB clients, guards, logger) into every exported route.
 *
 * Handler and route option bases are flattened and cached once per procedure
 * key and intersected directly with per-route fields (`input`, `errors`,
 * `guardResolvers`) instead of through aliases parameterized by `TInput`.
 */
export interface Fn<TDef extends FnDefinition> {
	// 1. With input + output schema
	<
		TInput extends AnySchema,
		TOut extends AnySchema,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TErrors extends ErrorMap = never
	>(
		options: {
			input: TInput
			output: TOut
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				InferSchemaOutput<TInput>,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: [TDef['audit']] extends [undefined]
				? never
				: RouteAuditOption<
						InferSchemaOutput<TInput>,
						TDef['procedures'][NoInfer<TKey>]['current'],
						Exclude<TDef['audit'], undefined>
					>
			// The output schema parses what the handler returns: its input type.
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: InferSchemaOutput<TInput>
				}
			) => MaybePromise<InferSchemaInput<TOut>>
		} & FnRouteBase<TDef, TKey>
	): BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		TInput,
		TOut,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>

	// 2. With input, inferred output
	<
		TInput extends AnySchema,
		TReturn,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TErrors extends ErrorMap = never
	>(
		options: {
			input: TInput
			output?: undefined
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				InferSchemaOutput<TInput>,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: [TDef['audit']] extends [undefined]
				? never
				: RouteAuditOption<
						InferSchemaOutput<TInput>,
						TDef['procedures'][NoInfer<TKey>]['current'],
						Exclude<TDef['audit'], undefined>
					>
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: InferSchemaOutput<TInput>
				}
			) => MaybePromise<TReturn>
		} & FnRouteBase<TDef, TKey>
	): BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		TInput,
		Schema<TReturn, TReturn>,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>

	// 3. No input, with output schema
	<
		TOut extends AnySchema,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TErrors extends ErrorMap = never
	>(
		options: {
			input?: undefined
			output: TOut
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				unknown,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: [TDef['audit']] extends [undefined]
				? never
				: RouteAuditOption<
						unknown,
						TDef['procedures'][NoInfer<TKey>]['current'],
						Exclude<TDef['audit'], undefined>
					>
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: unknown
				}
			) => MaybePromise<InferSchemaInput<TOut>>
		} & FnRouteBase<TDef, TKey>
	): BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		Schema<unknown, unknown>,
		TOut,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>

	// 4. No input, inferred output
	<
		TReturn,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TErrors extends ErrorMap = never
	>(
		options: {
			input?: undefined
			output?: undefined
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				unknown,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: [TDef['audit']] extends [undefined]
				? never
				: RouteAuditOption<
						unknown,
						TDef['procedures'][NoInfer<TKey>]['current'],
						Exclude<TDef['audit'], undefined>
					>
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: unknown
				}
			) => MaybePromise<TReturn>
		} & FnRouteBase<TDef, TKey>
	): BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		Schema<unknown, unknown>,
		Schema<TReturn, TReturn>,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>

	// 5. Never matches valid code first; it only words the type errors, which
	// TypeScript reports against the last overload.
	<
		TReturn,
		TInput extends AnySchema | undefined = undefined,
		TOut extends AnySchema | undefined = undefined,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TErrors extends ErrorMap = never
	>(
		options: {
			input?: TInput
			output?: TOut
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				InputOf<TInput>,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: [TDef['audit']] extends [undefined]
				? never
				: RouteAuditOption<
						InputOf<TInput>,
						TDef['procedures'][NoInfer<TKey>]['current'],
						Exclude<TDef['audit'], undefined>
					>
			// The output schema parses what the handler returns: its input type.
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: InputOf<TInput>
				}
			) => MaybePromise<ReturnOf<TOut, TReturn>>
		} & FnRouteBase<TDef, TKey>
	): BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		[TInput] extends [AnySchema] ? TInput : Schema<unknown, unknown>,
		[TOut] extends [AnySchema] ? TOut : Schema<TReturn, TReturn>,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>
}

/** How a procedure (or stream) settled: success, expected caller error, cancellation, or server defect. */
export type FnOutcome = 'success' | 'expected' | 'aborted' | 'defect'

/** What `fn.completed` reports, and what `onCompleted` receives. */
export type FnCompletedEvent<TContext = unknown, TSpan = SpanLike> = {
	name: string
	procedure: string
	durationMs: number
	success: boolean
	/** How the call settled: `'success'`, `'expected'` (caller error), `'aborted'` (cancelled), or `'defect'`. */
	outcome: FnOutcome
	/** False when authentication or input validation prevented handler execution. */
	handlerStarted: boolean
	error: unknown
	input: unknown
	context: TContext
	span: TSpan | undefined
	meta: Record<string, unknown>
}

/** Factory hooks retain the builder key/context relationship. */
export type ProcedureHookParams<
	TProcedures extends Record<string, BuilderLike>,
	TExtra = object
> = {
	[K in keyof TProcedures & string]: TExtra & {
		procedure: K
		context: CurrentContextOf<TProcedures[K]>
	}
}[keyof TProcedures & string]

export type CompletedHookEvent<
	TProcedures extends Record<string, BuilderLike>,
	TSpan
> = {
	[K in keyof TProcedures & string]: Omit<
		FnCompletedEvent<unknown, TSpan>,
		'context' | 'procedure' | 'handlerStarted'
	> & { procedure: K } & (
			| { handlerStarted: true; context: CurrentContextOf<TProcedures[K]> }
			| { handlerStarted: false; context: InitialContextOf<TProcedures[K]> }
		)
}[keyof TProcedures & string]

/**
 * Intersected into each scoped extras function's return type: rejects index
 * signatures and handler-parameter names at the offending property. A
 * top-level conditional over the whole map broke inference when zero-argument
 * and context-reading functions were mixed.
 */
export type ScopedExtrasGuard<
	T,
	TReserved extends PropertyKey = HandlerParamKey
> = (string extends keyof T
	? { 'orpc-fn: scoped extras need finite keys': never }
	: number extends keyof T
		? { 'orpc-fn: scoped extras need finite keys': never }
		: unknown) & { [K in TReserved]?: never }
