import type {
	AnyMetaPlugin,
	AnyProcedureContract,
	AnySchema,
	ErrorMap,
	ORPCErrorConstructorMap
} from '@orpc/contract'
import { type AnyProcedure, ORPCError, os } from '@orpc/server'
import { AUDIT_CALL_META, type AuditCallMeta } from './audit/bridge.js'
import {
	type AuditInvocationHandle,
	createAuditRuntime,
	normalizeRouteAudit,
	type RuntimeAuditConfig
} from './audit/runtime.js'
import type { AuditConfig, StoredAuditMeta } from './audit/types.js'
import { type BoundCall, createBoundCall } from './bound-call.js'
import {
	decorateProcedure,
	fnMetaPlugin,
	openapiMetaPlugin,
	procedureDefinition
} from './compatibility.js'
import {
	classifyExpected,
	isAbortError,
	isExpectedClientError,
	markAborted,
	markExpected
} from './expected-client-error.js'
import { createFnLive, fnLivePatch, type GuardRunner } from './live/fn-live.js'
// `FnFactory` takes these from the `orpc-fn/live` entry, not their own files:
// it puts that entry in every program that uses `createFn`, so declarations
// an app emits for `fnLive` & co. can name them as `orpc-fn/live` types.
import type {
	CreatePublisher,
	CreatePubSub,
	FnLive,
	PubSubSubscriberInfo
} from './live/index.js'
import { createLiveRuntime, type PubSubRuntimeOptions } from './live/pub-sub.js'
import {
	createDefaultLogger,
	type FnLogger,
	type LogAttributes,
	protectLogger
} from './logger.js'
import { type FnMetaOf, readFnMeta, type StoredFnMeta } from './meta.js'
import {
	type AttributeValue,
	createTracing,
	errorAttributes,
	errorMessageOf,
	type OtelApiLike,
	type SpanLike,
	type SpanOf
} from './otel.js'
import { normalizeRoute } from './route-options.js'
import { createRouter } from './router.js'
import { isAsyncIteratorObject, isPromiseLike } from './stream.js'
import {
	EXTRAS_OVERRIDE,
	enterOverlap,
	type InvocationTiming,
	leaveOverlap,
	REQUEST_TIMING
} from './timing.js'
import {
	type AnyFnContext,
	type AuditHandlerParamKey,
	type BuilderLike,
	type CompletedHookEvent,
	type CurrentContextOf,
	type FiniteExtras,
	type Fn,
	type FnCompletedEvent,
	type FnDefinition,
	type FnOutcome,
	type Guard,
	type GuardOptions,
	type GuardParams,
	HANDLER_PARAM_KEYS,
	type HandlerParamKey,
	type MaybePromise,
	type ProcedureHookParams,
	type ProcedureKey,
	type ProcedureSpecOf,
	type RejectKeys,
	RESERVED_OPTION_KEYS,
	type ReservedOptionKey,
	type ScopedExtrasGuard
} from './types.js'

type BuilderChain = {
	meta(...plugins: AnyMetaPlugin[]): BuilderChain
	input(schema: AnySchema): BuilderChain
	output(schema: AnySchema): BuilderChain
	errors(errors: ErrorMap): BuilderChain
	handler(
		handler: (options: {
			input: unknown
			context: Record<string | symbol, unknown>
			signal?: AbortSignal
			lastEventId?: string
			errors: ORPCErrorConstructorMap<ErrorMap>
		}) => unknown
	): AnyProcedure
}

/** `CreateFnOptions` with the generics erased: what the implementation reads. */
type RuntimeOptions = {
	procedures: Record<string, BuilderChain>
	default?: string
	extras?: (params: Record<string, unknown>) => unknown
	extrasByProcedure?: Record<
		string,
		((params: Record<string, unknown>) => unknown) | undefined
	>
	requiredGuardValues?: readonly string[]
	guards?: Record<
		string,
		(value: unknown, params: GuardParams<unknown, unknown>) => unknown
	>
	tags?: readonly string[]
	otel?: OtelApiLike
	logger?: (scope: string, span: SpanLike | undefined) => FnLogger
	spanAttributes?: (params: {
		context: unknown
		name: string
		procedure: string
		meta: Record<string, unknown>
	}) => Record<string, AttributeValue | undefined>
	onCompleted?: (event: FnCompletedEvent) => LogAttributes | undefined
	isExpectedError?: (error: unknown) => boolean
	errorMessages?: 'all' | 'unexpected' | 'none'
	routePolicy?: (route: Record<string, unknown>) => void
	pubsub?: PubSubRuntimeOptions
	audit?: RuntimeAuditConfig
}

const INVOCATION = Symbol('orpc-fn.invocation')

function leaveTiming(timing: InvocationTiming): void {
	timing.procedureMs += leaveOverlap(timing.running)
}
const RESERVED_OPTION_SET: ReadonlySet<string> = new Set(RESERVED_OPTION_KEYS)

function assertNoReservedExtra(extra: object, hasAudit: boolean): void {
	for (const reserved of HANDLER_PARAM_KEYS) {
		if (Object.hasOwn(extra, reserved)) {
			throw new TypeError(
				`orpc-fn: extra "${reserved}" shadows a handler parameter`
			)
		}
	}
	if (hasAudit && Object.hasOwn(extra, 'audit')) {
		throw new TypeError(
			'orpc-fn: extra "audit" shadows the audit recorder parameter'
		)
	}
}

/** What `routePolicy` sees of each route when it is defined. */
export type RoutePolicyParams<
	TKey extends string = string,
	TGuards = Record<string, unknown>,
	TMeta extends object = Record<string, unknown>,
	TTag extends string = string
> = {
	name: string
	procedure: TKey
	/** Guard values set on the route itself. */
	guards: GuardOptions<TGuards>
	/** Guards the route decides per call through `guardResolvers`. */
	dynamicGuards: readonly (keyof TGuards & string)[]
	meta: Partial<TMeta>
	stream: boolean
	tags: readonly TTag[]
	/** Serializable audit declaration set on the route, or undefined when omitted. */
	audit: StoredAuditMeta | undefined
}

export type CreateFnOptions<
	TProcedures extends Record<string, BuilderLike>,
	TDefault extends keyof TProcedures & string,
	TExtras extends object,
	TGuards,
	TMeta extends object,
	TTag extends string,
	TOtel extends OtelApiLike | undefined,
	TLogger extends FnLogger,
	TScoped extends Partial<Record<keyof TProcedures, object>> = Record<
		never,
		never
	>,
	TReserved extends PropertyKey = HandlerParamKey,
	TAudit = undefined,
	TRequired extends string = never
> = {
	/** Named oRPC builders, e.g. `{ public: os.$context<Ctx>(), protected: authed }`. */
	procedures: TProcedures
	/**
	 * Builder used when a route omits `procedure`. Leave it out to make every
	 * route name its procedure, so none gets one by accident.
	 */
	default?: TDefault
	/** Per-call values merged into every handler's params; may be async. */
	extras?: (
		params: ProcedureHookParams<
			TProcedures,
			{
				span: SpanOf<TOtel> | undefined
				signal: AbortSignal | undefined
				name: string
			}
		>
	) => MaybePromise<TExtras>
	extrasByProcedure?: {
		[K in keyof TScoped & keyof TProcedures]: (params: {
			context: CurrentContextOf<TProcedures[K]>
			span: SpanOf<TOtel> | undefined
			signal: AbortSignal | undefined
			name: string
			procedure: K
		}) => MaybePromise<
			TScoped[K] & ScopedExtrasGuard<NoInfer<TScoped[K]>, TReserved>
		>
	}
	/**
	 * Checks run before the handler; each key becomes a typed `fn()` option.
	 * Keys must not reuse route options. False denies, true or void allows.
	 */
	guards?: TGuards &
		Record<NoInfer<TRequired>, unknown> &
		Record<
			string,
			Guard<
				never,
				ProcedureHookParams<
					TProcedures,
					Omit<GuardParams<unknown, TMeta>, 'context' | 'procedure'>
				>
			>
		> &
		RejectKeys<
			NoInfer<TGuards>,
			ReservedOptionKey,
			'orpc-fn: this guard name is a route option'
		>
	/** Reject missing resolver results for these guards. Use routePolicy to require the declaration. */
	requiredGuardValues?: [TRequired] extends [never]
		? never
		: readonly TRequired[]
	/**
	 * Typed route metadata contract: `meta: defineMeta<AppMeta>()`.
	 * Route declarations place values inside their own `meta` object.
	 */
	meta?: TMeta
	/** Allowed route tags: `tags: ['internal', 'external']`. */
	tags?: readonly TTag[]
	/** `import * as otel from '@opentelemetry/api'`. Omit for no tracing. */
	otel?: TOtel
	logger?: (scope: string, span: SpanOf<TOtel> | undefined) => TLogger
	/** Extra span attributes per call; undefined values are skipped. */
	spanAttributes?: (
		params: ProcedureHookParams<
			TProcedures,
			{ name: string; meta: Partial<TMeta> }
		>
	) => Record<string, AttributeValue | undefined>
	/** Called after the procedure (or stream) settles; returned attributes join the `fn.completed` log. */
	onCompleted?: (
		event: CompletedHookEvent<TProcedures, SpanOf<TOtel>>
		// biome-ignore lint/suspicious/noConfusingVoidType: lets hooks that return nothing type-check
	) => LogAttributes | undefined | void
	/**
	 * Errors that are the caller's fault: logged at `warn`, and their span keeps
	 * an unset status. `mountOrpc` and the tool adapters follow it for errors
	 * a route threw. Cancellations (`isAbortError`) are classified as `'aborted'`
	 * ahead of this rule. Default: 4xx `ORPCError`.
	 */
	isExpectedError?: (error: unknown) => boolean
	/**
	 * `'unexpected'` leaves the message of expected errors and aborts out of
	 * `fn.completed` (caller text may name what they asked for);
	 * 'none' also omits defect messages and exceptions from built-in logs and spans.
	 * `error_code` and `error_type` stay. Default: `'all'`.
	 */
	errorMessages?: 'all' | 'unexpected' | 'none'
	/**
	 * Sees every route (`fn`, `fnLive`, pub/sub subscriptions) when it is
	 * defined; throw to reject it, e.g. a protected route with no permission:
	 * `if (procedure === 'protected' && !('permission' in guards)) throw ...`.
	 */
	routePolicy?: (
		route: RoutePolicyParams<
			keyof TProcedures & string,
			NoInfer<TGuards>,
			NoInfer<TMeta>,
			NoInfer<TTag>
		>
	) => void
	/** Needed for `fnLive` and `createPubSub`. */
	pubsub?: PubSubRuntimeOptions
	/** Opt-in SOC 2 / ISO compliance audit pipeline. */
	audit?: TAudit
}

type Definition<
	TProcedures extends Record<string, BuilderLike>,
	TDefault extends string,
	TExtras extends object,
	TGuards,
	TMeta extends object,
	TTag extends string,
	TOtel,
	TLogger extends FnLogger,
	TScoped extends Partial<Record<keyof TProcedures, object>> = Record<
		never,
		never
	>,
	TAuditMeta extends Record<string, unknown> | undefined = undefined,
	TRequired extends string = never
> = {
	procedures: { [K in keyof TProcedures]: ProcedureSpecOf<TProcedures[K]> }
	default: TDefault
	extras: TExtras
	extrasByProcedure: TScoped
	guards: TGuards
	requiredGuardValues: TRequired
	meta: TMeta
	tag: TTag
	span: SpanOf<TOtel>
	logger: TLogger
	audit: TAuditMeta
}

type AllExtras<TDef extends FnDefinition> =
	| TDef['extras']
	| (TDef extends { extrasByProcedure: infer E }
			? [keyof E] extends [never]
				? never
				: NonNullable<E[keyof E]>
			: never)

type UnionKeys<T> = T extends unknown ? keyof T : never
type PropertyValue<T, K extends PropertyKey> = T extends unknown
	? K extends keyof T
		? T[K]
		: never
	: never

/** Extras a test call may replace: any shared or scoped extra. */
export type TestCallExtras<TDef extends FnDefinition> = {
	[K in UnionKeys<AllExtras<TDef>>]?: PropertyValue<AllExtras<TDef>, K>
}

export type FnFactory<TDef extends FnDefinition> = {
	fn: Fn<TDef>
	fnLive: FnLive<TDef>
	/** Same as `fnLivePatch` from `orpc-fn/live`. */
	fnLivePatch: typeof fnLivePatch
	createPubSub: CreatePubSub<TDef>
	createPublisher: CreatePublisher
	createRouter: typeof createRouter
	/**
	 * `readFnMeta`, with guard values typed by this factory's guards and erased
	 * procedures falling back to this factory's `meta` and `procedure` keys.
	 */
	readMeta: <T extends AnyProcedure | AnyProcedureContract>(
		procedure: T
	) => Omit<
		FnMetaOf<T, TDef['meta'], ProcedureKey<TDef>>,
		'guards' | 'dynamicGuards'
	> & {
		guards: GuardOptions<TDef['guards']>
		dynamicGuards: readonly (keyof TDef['guards'] & string)[]
	}
	/**
	 * A `call` outside any handler (seeders, scripts, tests), traced with this
	 * instance's OpenTelemetry.
	 */
	createCall: <TContext>(
		context: TContext,
		signal?: AbortSignal
	) => BoundCall<TContext>
	/**
	 * `createCall` for tests: middleware, guards and schemas run as in
	 * production, and `extras` replace the configured ones (`{ db: fakeDb }`)
	 * for this call and the calls it makes.
	 */
	createTestCall: <TContext>(
		context: TContext,
		options?: { extras?: TestCallExtras<TDef>; signal?: AbortSignal }
	) => BoundCall<TContext>
	/** Terminal, idempotent shutdown: close streams and await owned resources. */
	shutdown: () => Promise<void>
	/**
	 * End every open route subscription matching `predicate` and return how
	 * many were closed (e.g. on user lockout or token revocation). Server-side
	 * `listen()` readers are skipped.
	 */
	disconnectPubSubSubscribers: (
		predicate: (subscriber: PubSubSubscriberInfo<AnyFnContext<TDef>>) => boolean
	) => number
	/**
	 * End every open subscription and return how many were closed. With
	 * `overMs`, spread the closes evenly over that window so clients do not
	 * reconnect in one burst; the promise resolves after the last one.
	 */
	drainPubSubSubscribers: {
		(): number
		(options: { overMs: number }): Promise<number>
	}
	activePubSubSubscriberCount: () => number
}

/**
 * Wraps a streaming route's async iterator to audit stream open (before yielding
 * the first item), mid-stream errors/revocations, and clean admission release.
 */
function wrapAuditedStream<T>(
	stream: AsyncIterator<T> & AsyncIterable<T>,
	audit: AuditInvocationHandle
): AsyncIterator<T> & AsyncIterable<T> {
	let settled = false
	const finishOnce = () => {
		if (settled) return
		settled = true
		audit.finish()
	}
	const wrapped: AsyncIterator<T> & AsyncIterable<T> = {
		async next(...args) {
			let result: IteratorResult<T>
			try {
				result = await stream.next(...args)
			} catch (error) {
				try {
					await audit.settleStream(error)
				} finally {
					finishOnce()
				}
				throw error
			}
			try {
				await audit.markStreamOpened()
			} catch (auditError) {
				try {
					await stream.return?.()
				} catch {
					/* Release the stream after closed-mode open audit failure. */
				}
				finishOnce()
				throw auditError
			}
			if (result.done) finishOnce()
			return result
		},
		async return(value) {
			try {
				return (
					(await stream.return?.(value)) ?? {
						done: true as const,
						value: undefined
					}
				)
			} finally {
				finishOnce()
			}
		},
		async throw(error) {
			try {
				if (!stream.throw) throw error
				const result = await stream.throw(error)
				if (result.done) finishOnce()
				return result
			} catch (err) {
				try {
					await audit.settleStream(err)
				} finally {
					finishOnce()
				}
				throw err
			}
		},
		[Symbol.asyncIterator]: () => wrapped
	}
	return wrapped
}

type ReservedKeysFor<TAudit> = [keyof TAudit] extends [never]
	? HandlerParamKey
	: AuditHandlerParamKey

type AuditDefFor<TAudit, TAuditMeta extends Record<string, unknown>> = [
	keyof TAudit
] extends [never]
	? undefined
	: TAuditMeta

/**
 * Builds the app's `fn` and friends once. Everything app-specific (auth,
 * context, database, queues, i18n, permissions) is injected here.
 */
export function createFn<
	const TProcedures extends Record<string, BuilderLike>,
	TDefault extends keyof TProcedures & string = never,
	TExtras extends object = Record<never, never>,
	TGuards extends object = Record<never, never>,
	TMeta extends object = Record<never, never>,
	const TTag extends string = string,
	TOtel extends OtelApiLike | undefined = undefined,
	TLogger extends FnLogger = FnLogger,
	TScoped extends Partial<Record<keyof TProcedures, object>> = Record<
		never,
		never
	>,
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>,
	TAudit extends object = Record<never, never>,
	const TRequired extends string = never
>(
	options: CreateFnOptions<
		TProcedures,
		TDefault,
		TExtras,
		TGuards,
		TMeta,
		TTag,
		TOtel,
		TLogger,
		TScoped,
		ReservedKeysFor<NoInfer<TAudit>>,
		TAudit & AuditConfig<TProcedures, TMeta, TAuditMeta>,
		TRequired
	> &
		FiniteExtras<NoInfer<TExtras>, ReservedKeysFor<NoInfer<TAudit>>> &
		({ requiredGuardValues?: never } | { guards: unknown })
): FnFactory<
	Definition<
		TProcedures,
		TDefault,
		TExtras,
		TGuards,
		TMeta,
		TTag,
		TOtel,
		TLogger,
		TScoped,
		AuditDefFor<TAudit, TAuditMeta>,
		TRequired
	>
> {
	const runtime = options as unknown as RuntimeOptions
	const includeErrorMessages = runtime.errorMessages !== 'none'
	const auditRuntime =
		runtime.audit !== undefined
			? createAuditRuntime(runtime.audit, includeErrorMessages)
			: undefined
	const hasAudit = auditRuntime !== undefined
	const classify = classifyExpected(
		runtime.isExpectedError,
		isExpectedClientError
	)
	const classifyError = (
		error: unknown,
		signal?: AbortSignal,
		outerSignal?: AbortSignal
	): Exclude<FnOutcome, 'success'> => {
		if (
			isAbortError(error, signal) ||
			(outerSignal !== signal && isAbortError(error, outerSignal))
		) {
			markAborted(error)
			return 'aborted'
		}
		const expected = classify(error)
		// Only the app's own rule is remembered: adapters apply the default
		// themselves, under their `errorStatusMap`.
		if (expected && runtime.isExpectedError) markExpected(error)
		return expected ? 'expected' : 'defect'
	}
	const tracing = createTracing(
		runtime.otel,
		classifyError,
		includeErrorMessages
	)
	const defaultLogger = createDefaultLogger('fn')
	const createLogger = (
		scope: string,
		span: SpanLike | undefined
	): FnLogger => {
		if (!runtime.logger) {
			return scope === 'fn' ? defaultLogger : createDefaultLogger(scope)
		}
		try {
			return protectLogger(
				runtime.logger(scope, span) ??
					(scope === 'fn' ? defaultLogger : createDefaultLogger(scope))
			)
		} catch {
			return defaultLogger
		}
	}
	if (
		runtime.errorMessages !== undefined &&
		runtime.errorMessages !== 'all' &&
		runtime.errorMessages !== 'unexpected' &&
		runtime.errorMessages !== 'none'
	)
		throw new TypeError(
			"orpc-fn: errorMessages must be 'all', 'unexpected' or 'none'"
		)
	const guards = runtime.guards ?? {}
	const isGuard = (option: string) => Object.hasOwn(guards, option)
	if (
		runtime.requiredGuardValues !== undefined &&
		!Array.isArray(runtime.requiredGuardValues)
	)
		throw new TypeError('orpc-fn: requiredGuardValues must be an array')
	const required = new Set(runtime.requiredGuardValues)
	for (const guard of required) {
		if (typeof guard !== 'string' || !isGuard(guard))
			throw new TypeError(
				'orpc-fn: requiredGuardValues must name configured guards'
			)
	}
	for (const guard of Object.keys(guards)) {
		if (typeof guards[guard] !== 'function')
			throw new TypeError(`orpc-fn: guard ${guard} must be a function`)
		if (RESERVED_OPTION_SET.has(guard)) {
			throw new Error(
				`orpc-fn: guard "${guard}" reuses a route option name; rename it`
			)
		}
	}
	if (runtime.default && !Object.hasOwn(runtime.procedures, runtime.default))
		throw new TypeError(`orpc-fn: unknown default procedure ${runtime.default}`)
	for (const [key, builder] of Object.entries(runtime.procedures)) {
		const def = procedureDefinition(builder)
		if (def.inputSchemas.length > 0 || def.outputSchemas.length > 0) {
			throw new Error(
				`orpc-fn: procedure "${key}" sets an input or output schema; set schemas on routes instead`
			)
		}
	}
	if (runtime.extrasByProcedure !== undefined) {
		for (const [key, factory] of Object.entries(runtime.extrasByProcedure)) {
			if (factory === undefined) continue
			if (!Object.hasOwn(runtime.procedures, key))
				throw new TypeError(
					`orpc-fn: extrasByProcedure references unknown procedure "${key}"`
				)
			if (typeof factory !== 'function')
				throw new TypeError(
					`orpc-fn: extrasByProcedure "${key}" must be a function`
				)
		}
	}
	const allowedTags = runtime.tags ? new Set(runtime.tags) : undefined

	const hasCustomLogger = runtime.logger !== undefined
	const hasCompletedObserver =
		hasCustomLogger || runtime.onCompleted !== undefined

	type Invocation = {
		span: SpanLike | undefined
		logger: FnLogger
		input: unknown
		context: unknown
		/** Signal received by the outer middleware (before any builder middleware overrides it). */
		outerSignal: AbortSignal | undefined
		/** Effective signal observed by guards, extras and handler. */
		signal: AbortSignal | undefined
		/** The builder's middleware and input validation passed (`handlerStarted` in `fn.completed`). */
		middlewarePassed: boolean
		/** Guards and extras passed; the route's handler was called. */
		handlerEntered: boolean
		audit: AuditInvocationHandle | undefined
	}
	// Each guarded route's guard runner, for `fnLive` to repeat before updates.
	const guardRunners = new WeakMap<object, GuardRunner>()
	// The overload-to-runtime boundary is adapted once at the returned factory.
	const fn = (routeOptions: Record<string, unknown>): AnyProcedure => {
		const {
			handler,
			input,
			output,
			name,
			procedure,
			meta,
			stream,
			errors,
			guardResolvers,
			audit: rawAudit,
			route,
			guardChecks
		} = normalizeRoute(routeOptions, isGuard, allowedTags, required)
		const key = procedure ?? runtime.default
		if (key === undefined)
			throw new Error(
				`orpc-fn: "${name}" needs a procedure; createFn has no default`
			)
		let builder = runtime.procedures[key]
		if (!builder) throw new Error(`orpc-fn: unknown procedure "${key}"`)
		const routeAudit = normalizeRouteAudit(rawAudit, name, hasAudit)

		const staticGuards = Object.fromEntries(guardChecks)
		const resolverEntries = Object.entries(guardResolvers)
		const dynamicGuards = resolverEntries.map(([guard]) => guard)
		const scopedExtras = runtime.extrasByProcedure?.[key]
		const hasExtraFactories =
			runtime.extras !== undefined || scopedExtras !== undefined
		const tags = (route.tags as string[] | undefined) ?? []
		runtime.routePolicy?.({
			name,
			procedure: key,
			guards: staticGuards,
			dynamicGuards,
			meta,
			stream,
			tags,
			audit: routeAudit.stored
		})

		const validateGuardResult = (guard: string, result: unknown) => {
			if (result === false)
				throw new ORPCError('FORBIDDEN', {
					message: `Guard "${guard}" denied this call`
				})
			if (result !== undefined && result !== true)
				throw new TypeError(
					`orpc-fn: guard "${guard}" must return void or boolean`
				)
		}
		const checkGuard = (
			guard: string,
			value: unknown,
			params: GuardParams<unknown, unknown>
		): unknown => {
			const result = guards[guard]!(value, params)
			return isPromiseLike(result)
				? result.then((resolved) => validateGuardResult(guard, resolved))
				: validateGuardResult(guard, result)
		}
		const checkResolved = (
			guard: string,
			value: unknown,
			params: GuardParams<unknown, unknown>
		) => {
			if (value !== undefined) return checkGuard(guard, value, params)
			if (required.has(guard))
				throw new ORPCError('FORBIDDEN', {
					message: `Guard "${guard}" requires a value`
				})
		}
		// Static guards, then resolved ones; may return a promise.
		const guardStep = (
			index: number,
			params: GuardParams<unknown, unknown>
		): unknown => {
			if (index < guardChecks.length) {
				const [guard, value] = guardChecks[index]!
				return checkGuard(guard, value, params)
			}
			const [guard, resolver] = resolverEntries[index - guardChecks.length]!
			const { input, context, signal } = params
			const value = resolver({ input, context, signal })
			return isPromiseLike(value)
				? value.then((resolved) => checkResolved(guard, resolved, params))
				: checkResolved(guard, value, params)
		}
		const guardCount = guardChecks.length + resolverEntries.length
		const runGuardsFrom = (
			start: number,
			params: GuardParams<unknown, unknown>
		): MaybePromise<void> => {
			for (let i = start; i < guardCount; i++) {
				const step = guardStep(i, params)
				if (isPromiseLike(step))
					return Promise.resolve(step).then(() => runGuardsFrom(i + 1, params))
			}
		}
		// Before the handler and before each live update. Synchronous until a
		// guard or resolver returns a promise.
		const runGuards: GuardRunner | undefined =
			guardCount > 0
				? ({ input, context, signal }) =>
						runGuardsFrom(0, {
							context,
							input,
							name,
							procedure: key,
							meta,
							signal
						})
				: undefined

		const stored: StoredFnMeta = {
			name,
			procedure: key,
			meta,
			stream,
			guards: staticGuards,
			dynamicGuards,
			...(routeAudit.stored !== undefined ? { audit: routeAudit.stored } : {}),
			...(hasAudit ? { auditEnabled: true as const } : {})
		}
		builder = builder.meta(
			openapiMetaPlugin({ operationId: name, ...route }),
			fnMetaPlugin(stored)
		)
		if (errors) builder = builder.errors(errors)
		if (input) builder = builder.input(input)
		if (output) builder = builder.output(output)

		type HandlerCall = {
			input: unknown
			context: Record<string | symbol, unknown>
			signal?: AbortSignal
			lastEventId?: string
			errors: ORPCErrorConstructorMap<ErrorMap>
		}
		const invokeHandler = (
			call: HandlerCall,
			state: Invocation,
			shared: object | undefined,
			scoped: object | undefined,
			overrides: object | undefined
		) => {
			if (overrides !== undefined) assertNoReservedExtra(overrides, hasAudit)
			state.handlerEntered = true
			const params: Record<string, unknown> = {
				input: call.input,
				context: call.context,
				call: createBoundCall(call.context, call.signal, tracing),
				signal: call.signal,
				span: state.span,
				logger: state.logger,
				errors: call.errors,
				lastEventId: call.lastEventId
			}
			if (state.audit !== undefined) params.audit = state.audit.recorder
			return handler(
				shared === undefined && scoped === undefined && overrides === undefined
					? params
					: { ...shared, ...scoped, ...overrides, ...params }
			)
		}

		const runAfterGuards = (
			call: HandlerCall,
			state: Invocation,
			overrides: object | undefined
		): unknown => {
			if (!hasExtraFactories) {
				return invokeHandler(call, state, undefined, undefined, overrides)
			}
			const extraParams = {
				context: call.context,
				span: state.span,
				signal: call.signal,
				name,
				procedure: key
			}
			const shared = runtime.extras?.(extraParams)
			return isPromiseLike(shared)
				? shared.then((resolved) =>
						withShared(
							call,
							state,
							overrides,
							extraParams,
							resolved as object | undefined
						)
					)
				: withShared(
						call,
						state,
						overrides,
						extraParams,
						shared as object | undefined
					)
		}
		const withShared = (
			call: HandlerCall,
			state: Invocation,
			overrides: object | undefined,
			extraParams: Record<string, unknown>,
			shared: object | undefined
		): unknown => {
			if (shared !== undefined) assertNoReservedExtra(shared, hasAudit)
			if (!scopedExtras)
				return invokeHandler(call, state, shared, undefined, overrides)
			const scoped = scopedExtras(extraParams)
			return isPromiseLike(scoped)
				? scoped.then((resolved) =>
						withScoped(
							call,
							state,
							overrides,
							shared,
							resolved as object | undefined
						)
					)
				: withScoped(
						call,
						state,
						overrides,
						shared,
						scoped as object | undefined
					)
		}
		const withScoped = (
			call: HandlerCall,
			state: Invocation,
			overrides: object | undefined,
			shared: object | undefined,
			scoped: object | undefined
		): unknown => {
			if (scoped !== undefined) assertNoReservedExtra(scoped, hasAudit)
			return invokeHandler(call, state, shared, scoped, overrides)
		}

		const built = builder.handler((params) => {
			const { context, signal } = params
			const state = context[INVOCATION] as Invocation
			const overrides = context[EXTRAS_OVERRIDE] as object | undefined
			state.context = context
			state.input = params.input
			if (signal !== undefined) state.signal = signal
			state.middlewarePassed = true

			if (runtime.spanAttributes) {
				try {
					const attributes = runtime.spanAttributes({
						context,
						name,
						procedure: key,
						meta
					})
					const activeSpan = state.span
					if (attributes && activeSpan) {
						for (const attribute in attributes) {
							const value = attributes[attribute]
							if (value !== undefined) activeSpan.setAttribute(attribute, value)
						}
					}
				} catch (error) {
					state.logger.warn('spanAttributes hook failed', {
						...(includeErrorMessages ? { error: errorMessageOf(error) } : {})
					})
				}
			}

			const guarded = runGuards?.({ input: params.input, context, signal })
			return isPromiseLike(guarded)
				? guarded.then(() => runAfterGuards(params, state, overrides))
				: runAfterGuards(params, state, overrides)
		})

		const rejectStreamMismatch = async (outputValue: unknown) => {
			if (isAsyncIteratorObject(outputValue)) {
				try {
					await outputValue.return?.()
				} catch {
					/* Release the unexpected stream. */
				}
			}
			throw new TypeError(
				`orpc-fn: ${name} returned a result inconsistent with stream; declare stream: true for iterators`
			)
		}

		const durationSince = (started: number) =>
			Math.round((performance.now() - started) * 100) / 100

		const completed = (
			state: Invocation,
			durationMs: number,
			span: SpanLike | undefined,
			...error: [] | [unknown]
		) => {
			const outcome: FnOutcome =
				error.length === 0
					? 'success'
					: classifyError(error[0], state.signal, state.outerSignal)
			logCompleted(state.logger, {
				name,
				procedure: key,
				durationMs,
				success: outcome === 'success',
				outcome,
				error: error[0],
				input: state.input,
				context: state.context,
				span,
				meta,
				handlerStarted: state.middlewarePassed
			})
		}

		// Prepending middleware shifts oRPC's validation indexes, covering auth,
		// input validation, output validation, and the final stream lifetime.
		const decorated = decorateProcedure(
			os
				.use(async ({ context, next, signal }) => {
					const started = performance.now()
					const ctxMap = context as Record<symbol, unknown>
					const parentInvocation = ctxMap[INVOCATION] as Invocation | undefined
					const callMeta = ctxMap[AUDIT_CALL_META] as AuditCallMeta | undefined
					// Nested calls run inside their caller's time.
					const requestTiming = parentInvocation
						? undefined
						: (ctxMap[REQUEST_TIMING] as InvocationTiming | undefined)
					const state: Invocation = {
						span: undefined,
						logger: defaultLogger,
						input: undefined,
						context,
						outerSignal: signal,
						signal,
						middlewarePassed: false,
						handlerEntered: false,
						audit: undefined
					}
					const auditHandle = auditRuntime?.beginInvocation({
						routeAudit,
						routeName: name,
						procedureKey: key,
						stream,
						tags,
						meta,
						callMeta,
						parent: parentInvocation?.audit?.childChain,
						startedAt: started,
						getState: () => state
					})
					state.audit = auditHandle

					// Fast path: no span, stream or audit to settle.
					if (!tracing.enabled && !stream && !auditHandle) {
						if (hasCustomLogger) state.logger = createLogger('fn', undefined)
						let output: unknown
						try {
							if (requestTiming) enterOverlap(requestTiming.running)
							try {
								output = (await next({ context: { [INVOCATION]: state } }))
									.output
								if (isAsyncIteratorObject(output))
									await rejectStreamMismatch(output)
							} finally {
								if (requestTiming) leaveTiming(requestTiming)
							}
						} catch (error) {
							completed(state, durationSince(started), undefined, error)
							throw error
						}
						if (hasCompletedObserver)
							completed(state, durationSince(started), undefined)
						return { output, context }
					}

					const result = await tracing.inSpan(
						name,
						'SERVER',
						async (span) => {
							state.span = span
							if (hasCustomLogger) state.logger = createLogger('fn', span)
							if (span) {
								span.setAttribute('fn.operation', name)
								span.setAttribute('fn.procedure', key)
							}
							let delegatedToStream = false
							let auditSettled = false
							try {
								auditHandle?.checkAdmission()
								let output: unknown
								if (requestTiming) enterOverlap(requestTiming.running)
								try {
									output = (await next({ context: { [INVOCATION]: state } }))
										.output
									if (isAsyncIteratorObject(output) !== stream)
										await rejectStreamMismatch(output)
								} finally {
									if (requestTiming) leaveTiming(requestTiming)
								}
								if (auditHandle) {
									if (stream && isAsyncIteratorObject(output)) {
										delegatedToStream = true
										return wrapAuditedStream(output, auditHandle)
									}
									auditSettled = true
									await auditHandle.settle({ success: true })
								}
								return output
							} catch (error) {
								if (auditHandle && !delegatedToStream && !auditSettled) {
									auditSettled = true
									await auditHandle.settle({ success: false, error })
								}
								throw error
							} finally {
								if (auditHandle && !delegatedToStream) {
									auditHandle.finish()
								}
							}
						},
						(span, ...error) => {
							const success = error.length === 0
							// Default logger ignores info logs; skip completion work when nothing observes a success.
							if (success && !span && !hasCompletedObserver) return
							const durationMs = durationSince(started)
							span?.setAttribute('fn.duration_ms', durationMs)
							if (success && !hasCompletedObserver) return
							completed(state, durationMs, span, ...error)
						},
						(error) =>
							state.signal?.aborted && Object.is(error, state.signal.reason)
								? state.signal
								: state.outerSignal
					)
					return { output: result, context }
				})
				.router({ route: built }).route
		)
		if (runGuards) guardRunners.set(decorated, runGuards)
		return decorated
	}

	const logCompleted = (logger: FnLogger, event: FnCompletedEvent) => {
		const { error, outcome } = event
		let extra: LogAttributes | undefined
		if (runtime.onCompleted) {
			let observedContext = event.context
			if (typeof observedContext === 'object' && observedContext !== null) {
				const {
					[INVOCATION]: _invocation,
					[EXTRAS_OVERRIDE]: _overrides,
					[AUDIT_CALL_META]: _auditCallMeta,
					...rest
				} = observedContext as Record<PropertyKey, unknown>
				observedContext = rest
			}
			try {
				event.context = observedContext
				extra = runtime.onCompleted(event)
			} catch (hookError) {
				logger.warn('onCompleted hook failed', {
					...(includeErrorMessages ? { error: errorMessageOf(hookError) } : {})
				})
			}
		}
		if ((outcome === 'success' || outcome === 'aborted') && !hasCustomLogger)
			return
		const level =
			outcome === 'defect' ? 'error' : outcome === 'expected' ? 'warn' : 'info'
		const base: LogAttributes = extra ? { ...extra } : {}
		base.event = 'fn.completed'
		base.operation = event.name
		base.procedure = event.procedure
		base.duration_ms = event.durationMs
		base.status =
			outcome === 'success'
				? 'success'
				: outcome === 'aborted'
					? 'aborted'
					: 'failed'
		if (outcome !== 'success') {
			Object.assign(
				base,
				errorAttributes(
					error,
					includeErrorMessages &&
						!(outcome !== 'defect' && runtime.errorMessages === 'unexpected')
				)
			)
		}
		logger[level]('fn.completed', base)
	}

	const auditOf = (context: unknown): AuditInvocationHandle | undefined =>
		typeof context === 'object' && context !== null
			? (
					(context as Record<symbol, unknown>)[INVOCATION] as
						| Invocation
						| undefined
				)?.audit
			: undefined

	const live = createLiveRuntime({
		fn,
		tracing,
		createLogger,
		pubsub: runtime.pubsub,
		includeErrorMessages,
		auditOf
	})

	// The runtimes are untyped; `Fn`, `FnLive`, `CreatePubSub` and
	// `CreatePublisher` are their typed surface.
	return {
		fn,
		fnLive: createFnLive({
			fn,
			createChannel: live.createChannel,
			isGuard,
			guardsOf: (procedure) => guardRunners.get(procedure),
			auditOf
		}),
		fnLivePatch,
		createPubSub: live.createPubSub,
		createPublisher: live.createPublisher,
		createRouter,
		readMeta: readFnMeta,
		createCall: <TContext>(context: TContext, signal?: AbortSignal) =>
			createBoundCall(context, signal, tracing),
		createTestCall: <TContext>(
			context: TContext,
			{ extras, signal }: { extras?: object; signal?: AbortSignal } = {}
		) =>
			createBoundCall(
				extras ? { ...context, [EXTRAS_OVERRIDE]: extras } : context,
				signal,
				tracing
			),
		shutdown: auditRuntime
			? () => auditRuntime.shutdown(() => live.shutdown())
			: live.shutdown,
		disconnectPubSubSubscribers: live.disconnectPubSubSubscribers,
		drainPubSubSubscribers: live.drainPubSubSubscribers,
		activePubSubSubscriberCount: live.activePubSubSubscriberCount
	} as unknown as FnFactory<
		Definition<
			TProcedures,
			TDefault,
			TExtras,
			TGuards,
			TMeta,
			TTag,
			TOtel,
			TLogger,
			TScoped,
			AuditDefFor<TAudit, TAuditMeta>,
			TRequired
		>
	>
}
