import type {
	AnySchema,
	ErrorMap,
	MergedErrorMap,
	Schema
} from '@orpc/contract'
import { type AnyProcedure, ORPCError } from '@orpc/server'
import type { ZodType, z } from 'zod/v4'
import { type AuditInvocationHandle, isRecord } from '../audit/runtime.js'
import { isPromiseLike } from '../stream.js'
import type {
	BrandedProcedure,
	FnContext,
	FnDefinition,
	FnRouteAudit,
	FnRouteBase,
	GuardResolvers,
	HandlerBaseParams,
	MaybePromise
} from '../types.js'
import { snapshotKey } from './codec.js'
import { createZodParser, LIVE_GAP, positiveInteger } from './lifecycle.js'
import type {
	AuthFn,
	Channel,
	ChannelDefinition,
	ChannelOptions,
	ChannelQueueOptions,
	ObjectSchema,
	PublishBacklogConfig
} from './pub-sub.js'

/** Marks a coalesce window that ended before the next event arrived. */
const TIMEOUT = Symbol('timeout')

const fnLivePatchMarker = Symbol('fnLive.patch')

/**
 * Transformer result that splits the internal accumulator from the wire
 * payload: `state` becomes the `previous` snapshot for later events while only
 * `emit` is sent to the subscriber. Lets high-frequency streams avoid
 * re-serializing the full snapshot per event.
 */
export type FnLivePatch<TOutput, TEmit> = {
	[fnLivePatchMarker]: true
	state: TOutput
	emit: TEmit
}

export function fnLivePatch<TOutput, TEmit>(
	state: TOutput,
	emit: TEmit
): FnLivePatch<TOutput, TEmit> {
	return { [fnLivePatchMarker]: true, state, emit }
}

function isFnLivePatch(value: unknown): value is FnLivePatch<unknown, unknown> {
	return (
		typeof value === 'object' && value !== null && fnLivePatchMarker in value
	)
}

export type FnLiveConfig<
	TDef extends FnDefinition,
	TInput,
	TEventSchema extends ZodType,
	TOutput,
	TKey extends keyof TDef['procedures'] & string,
	TEmit = never,
	TErrors extends ErrorMap = never
> = ChannelQueueOptions &
	PublishBacklogConfig & {
		/** Subscribe route name; default `${name}.live`. */
		name?: string
		/**
		 * Validates reducer state without reapplying an output transform. Required with a
		 * transformer. Its input may be looser than its output (e.g. branded IDs); it is
		 * checked at runtime.
		 */
		stateSchema?: Schema<unknown, TOutput>
		/** Validates patch payloads. Required when a transformer returns fnLivePatch. */
		emitSchema?: Schema<unknown, TEmit>
		/**
		 * Re-run the route's guards (static values and `guardResolvers`) before
		 * each update, so a permission or flag removed mid-stream ends the
		 * stream with the guard's error. Default: true. Idle streams keep their
		 * initial authorization.
		 */
		rerunGuards?: boolean
		/** An extra access check before each update, after the guards. */
		reauthorize?: AuthFn<TInput, FnContext<TDef, TKey>>
		eventSchema: TEventSchema
		channel: ChannelDefinition<
			TInput,
			z.output<TEventSchema>,
			FnContext<TDef, TKey>
		>
		/** Fold an event into the snapshot; without it every event re-runs the handler. */
		transformerFn?: FnLiveConfigTransformer<
			TDef,
			TInput,
			TEventSchema,
			TOutput,
			TKey,
			TEmit,
			TErrors
		>
		/** Return false to skip an event. */
		shouldUpdate?: (
			params: HandlerBaseParams<TDef, TKey, TErrors> & {
				input: TInput
				event: z.output<TEventSchema>
				previous: TOutput
			}
		) => MaybePromise<boolean>
		authFn?: AuthFn<TInput, FnContext<TDef, TKey>>
		/** Batch events arriving within this window into one snapshot update. */
		coalesceMs?: number
		/**
		 * Without a transformer, skip a rerun's snapshot when it serializes the
		 * same as the last one sent. Default: true.
		 */
		skipUnchanged?: boolean
		/** Maximum events collected in one coalescing batch (default 1000). */
		maxBatchSize?: number
		/**
		 * When a slow subscriber's queue overflows (drop-oldest), this marker is
		 * enqueued INSTEAD of the dropped event so the client resyncs. Return
		 * `null` to skip.
		 */
		overflowMarker?: (input: TInput) => z.output<TEventSchema> | null
		summary?: string
		description?: string
		/** Override the `subscribe` route's audit option (defaults to inheriting the route's `audit`). */
		audit?: FnRouteAudit<TDef, TInput, TKey>
	} & (
		| { transformerFn?: undefined }
		| {
				transformerFn: FnLiveConfigTransformer<
					TDef,
					TInput,
					TEventSchema,
					TOutput,
					TKey,
					TEmit,
					TErrors
				>
				stateSchema: Schema<unknown, TOutput>
		  }
	) &
	([TEmit] extends [never] ? object : { emitSchema: Schema<unknown, TEmit> })

type FnLiveConfigTransformer<
	TDef extends FnDefinition,
	TInput,
	TEventSchema extends ZodType,
	TOutput,
	TKey extends keyof TDef['procedures'] & string,
	TEmit,
	TErrors extends ErrorMap
> = (
	params: HandlerBaseParams<TDef, TKey, TErrors> & {
		input: TInput
		event: z.output<TEventSchema>
		previous: TOutput
		rerun: () => Promise<TOutput>
	}
) => MaybePromise<TOutput | FnLivePatch<TOutput, TEmit> | undefined>

export type FnLiveReturn<
	TDef extends FnDefinition,
	TKey extends keyof TDef['procedures'] & string,
	TInput extends ObjectSchema,
	TOutputSchema extends Schema<unknown, unknown>,
	TOutput,
	TEventSchema extends ZodType,
	TEmit = never,
	TErrors extends ErrorMap = never
> = {
	procedure: BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		TInput,
		TOutputSchema,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>
	subscribe: BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		TInput,
		Schema<AsyncGenerator<TOutput | TEmit>, AsyncGenerator<TOutput | TEmit>>,
		[TErrors] extends [never]
			? TDef['procedures'][TKey]['errors']
			: MergedErrorMap<TDef['procedures'][TKey]['errors'], TErrors>,
		TDef['meta'],
		TKey
	>
	publish: (event: z.input<TEventSchema>) => Promise<void>
	getSubscriptionChannelName: (params: {
		input: z.output<TInput>
		context: TDef['procedures'][TKey]['current']
	}) => string
	getPublishChannelName: (event: z.output<TEventSchema>) => string
}

/**
 * A route plus a subscribe route that streams its result: the initial
 * snapshot, then an update for every event published on the channel.
 */
export interface FnLive<TDef extends FnDefinition> {
	<
		TInput extends ObjectSchema,
		TOutputSchema extends ZodType,
		TEventSchema extends ZodType,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TEmit = never,
		TErrors extends ErrorMap = never
	>(
		options: {
			input: TInput
			output: TOutputSchema
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				z.output<TInput>,
				TDef['procedures'][NoInfer<TKey>]['current']
			>
			audit?: FnRouteAudit<TDef, z.output<TInput>, NoInfer<TKey>>
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: z.output<TInput>
					publish: (event: z.input<TEventSchema>) => Promise<void>
				}
				// The output schema parses what the handler returns: its input type.
			) => MaybePromise<z.input<TOutputSchema>>
			live: FnLiveConfig<
				TDef,
				z.output<TInput>,
				TEventSchema,
				z.output<TOutputSchema>,
				NoInfer<TKey>,
				TEmit,
				TErrors
			>
		} & FnRouteBase<TDef, TKey>
	): FnLiveReturn<
		TDef,
		TKey,
		TInput,
		TOutputSchema,
		z.output<TOutputSchema>,
		TEventSchema,
		TEmit,
		TErrors
	>

	<
		TInput extends ObjectSchema,
		TOutput,
		TEventSchema extends ZodType,
		TKey extends keyof TDef['procedures'] & string = TDef['default'],
		TEmit = never,
		TErrors extends ErrorMap = never
	>(
		options: {
			input: TInput
			output?: undefined
			errors?: TErrors
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				z.output<TInput>,
				TDef['procedures'][NoInfer<TKey>]['current']
			>
			audit?: FnRouteAudit<TDef, z.output<TInput>, NoInfer<TKey>>
			handler: (
				params: HandlerBaseParams<TDef, NoInfer<TKey>, TErrors> & {
					input: z.output<TInput>
					publish: (event: z.input<TEventSchema>) => Promise<void>
				}
			) => MaybePromise<TOutput>
			live: FnLiveConfig<
				TDef,
				z.output<TInput>,
				TEventSchema,
				TOutput,
				NoInfer<TKey>,
				TEmit,
				TErrors
			>
		} & FnRouteBase<TDef, TKey>
	): FnLiveReturn<
		TDef,
		TKey,
		TInput,
		Schema<TOutput, TOutput>,
		TOutput,
		TEventSchema,
		TEmit,
		TErrors
	>
}

/** An `ORPCError` passes through; anything else becomes INTERNAL_SERVER_ERROR. */
function toSnapshotError(
	err: unknown,
	liveName: string
): ORPCError<string, unknown> {
	if (err instanceof ORPCError) return err
	return new ORPCError('INTERNAL_SERVER_ERROR', {
		message: `Failed to load initial snapshot for ${liveName}`,
		cause: err
	})
}

/**
 * Drives a live subscription: yields the initial snapshot, then folds each
 * inbound event into the running snapshot via `apply`, yielding after every
 * change. With `coalesceMs`, events arriving within that window are batched so
 * bursty streams apply together.
 *
 * `apply` may return an {@link FnLivePatch} to keep the full snapshot as the
 * internal accumulator while yielding only the lighter `emit` payload.
 *
 * Invariant: there is never more than one outstanding `source.next()` read. On
 * a coalesce-window timeout the still-pending read is stashed in `pending` and
 * reused by the next `readNext()` - issuing a second concurrent read would
 * strand the in-flight event behind the next one (delivering it "one behind").
 */
export async function* streamLiveSnapshots<
	TEvent,
	TOutput,
	TEmit = never
>(opts: {
	source: AsyncIterator<TEvent>
	/** Maximum events retained in one coalescing batch. */
	maxBatchSize?: number
	applyBatch?: (
		events: readonly TEvent[],
		previous: TOutput
	) => MaybePromise<TOutput | undefined>
	initial: TOutput
	coalesceMs?: number | undefined
	apply: (
		event: TEvent,
		previous: TOutput
	) => MaybePromise<TOutput | FnLivePatch<TOutput, TEmit> | undefined>
}): AsyncGenerator<TOutput | TEmit> {
	const { source, initial, coalesceMs, apply } = opts
	const maxBatchSize = positiveInteger(
		opts.maxBatchSize ?? 1000,
		'maxBatchSize'
	)
	if (
		coalesceMs !== undefined &&
		(!Number.isFinite(coalesceMs) || coalesceMs < 0)
	)
		throw new RangeError('orpc-fn: coalesceMs must be finite and nonnegative')

	let pending: Promise<IteratorResult<TEvent>> | null = null
	const readNext = () => {
		const read = pending ?? source.next()
		pending = null
		return read
	}

	let previous = initial
	yield previous

	while (true) {
		const current = await readNext()
		if (current.done) break

		if (!coalesceMs && !opts.applyBatch) {
			const rawNext = apply(current.value, previous)
			const next = isPromiseLike(rawNext) ? await rawNext : rawNext
			if (next === undefined) continue
			if (isFnLivePatch(next)) {
				previous = next.state as TOutput
				yield next.emit as TEmit
			} else {
				previous = next
				yield previous
			}
			continue
		}

		const batch: TEvent[] = [current.value]

		if (coalesceMs && batch.length < maxBatchSize) {
			const endAt = performance.now() + coalesceMs
			let timer: ReturnType<typeof setTimeout> | undefined
			const deadline = new Promise<typeof TIMEOUT>((resolve) => {
				timer = setTimeout(resolve, coalesceMs, TIMEOUT)
			})
			try {
				while (batch.length < maxBatchSize && performance.now() < endAt) {
					const read = readNext()
					const result = await Promise.race([read, deadline])

					if (result === TIMEOUT) {
						// Reuse the SAME in-flight read next iteration instead of starting
						// a new one - this is what prevents the "one behind" stranding.
						pending = read
						break
					}

					if (result.done) {
						pending = Promise.resolve(result)
						break
					}
					batch.push(result.value)
				}
			} finally {
				clearTimeout(timer)
			}
		}

		if (opts.applyBatch) {
			const rawNext = opts.applyBatch(batch, previous)
			const next = isPromiseLike(rawNext) ? await rawNext : rawNext
			if (next !== undefined) {
				previous = next
				yield previous
			}
			continue
		}
		let changed = false
		for (let i = 0; i < batch.length; i++) {
			const rawNext = apply(batch[i]!, previous)
			const next = isPromiseLike(rawNext) ? await rawNext : rawNext
			if (next === undefined) continue
			if (isFnLivePatch(next)) {
				if (changed) {
					yield previous
					changed = false
				}
				previous = next.state as TOutput
				yield next.emit as TEmit
				continue
			}
			previous = next
			changed = true
		}
		if (changed) yield previous
	}
}

type RuntimeParams = Record<string, unknown> & {
	input: Record<string, unknown>
	context: unknown
	signal: AbortSignal | undefined
	call: (procedure: AnyProcedure, input: unknown) => Promise<unknown>
}

/** `FnLiveConfig` with the generics erased: what the implementation reads. */
type RuntimeLiveConfig = Omit<ChannelOptions, 'name'> & {
	name?: string
	stateSchema?: AnySchema
	emitSchema?: AnySchema
	rerunGuards?: boolean
	reauthorize?: AuthFn<Record<string, unknown>, unknown>
	transformerFn?: (params: RuntimeParams & Record<string, unknown>) => unknown
	shouldUpdate?: (params: RuntimeParams & Record<string, unknown>) => unknown
	coalesceMs?: number
	maxBatchSize?: number
	skipUnchanged?: boolean
	summary?: string
	description?: string
	audit?: unknown
}

/** @internal Runs a route's guards for one call; throws when one refuses. */
export type GuardRunner = (params: {
	input: unknown
	context: unknown
	signal: AbortSignal | undefined
}) => MaybePromise<void>

/**
 * @internal Wires `fnLive` onto an `fn` and channel runtime of the same
 * instance. `createFn` returns it typed as {@link FnLive}.
 */
export function createFnLive(runtime: {
	// biome-ignore lint/suspicious/noExplicitAny: runtime half of the typed `Fn`
	fn: (options: any) => AnyProcedure
	createChannel: (options: ChannelOptions) => Channel
	isGuard: (option: string) => boolean
	/** The guards `fn` built for a procedure, if it has any. */
	guardsOf: (procedure: AnyProcedure) => GuardRunner | undefined
	auditOf?: (context: unknown) => AuditInvocationHandle | undefined
}) {
	const { fn, createChannel, isGuard, guardsOf, auditOf } = runtime

	return (
		options: {
			live: RuntimeLiveConfig
			handler: (params: RuntimeParams) => unknown
			input: ZodType
			output?: ZodType
			name: string
			procedure?: string
			summary?: string
			description?: string
			tags?: string[]
		} & Record<string, unknown>
	) => {
		const { live, handler, input, output, name, ...routeConfig } = options
		if (live.transformerFn && !live.stateSchema)
			throw new TypeError(
				'orpc-fn: live transformers require a stateSchema for parsed state'
			)
		if (
			live.coalesceMs !== undefined &&
			(!Number.isFinite(live.coalesceMs) || live.coalesceMs < 0)
		)
			throw new RangeError('orpc-fn: coalesceMs must be finite and nonnegative')
		if (live.maxBatchSize !== undefined)
			positiveInteger(live.maxBatchSize, 'maxBatchSize')
		const liveName = live.name ?? `${name}.live`
		const liveSummary =
			live.summary ?? `Live updates of ${routeConfig.summary ?? name}`
		const liveDescription = live.description ?? routeConfig.description

		// `createChannel` reads only the channel keys of the live config.
		const channel = createChannel({ ...live, name: liveName })

		const runHandler = (params: RuntimeParams) =>
			handler({ ...params, publish: channel.publish })

		const procedure = fn({
			...routeConfig,
			name,
			input,
			output,
			handler: runHandler
		})

		const parseOutput = output ? createZodParser(output) : undefined
		const validate = (schema: AnySchema, value: unknown): unknown => {
			const raw = schema['~standard'].validate(value)
			const finish = (
				result: Awaited<ReturnType<AnySchema['~standard']['validate']>>
			) => {
				if (result.issues)
					throw new ORPCError('INTERNAL_SERVER_ERROR', {
						message: 'Invalid live state or patch',
						cause: result.issues
					})
				return result.value
			}
			return isPromiseLike(raw) ? raw.then(finish) : finish(raw)
		}
		const runSnapshot = async (params: RuntimeParams) => {
			// `subscribe` already ran builder middleware, input parsing, guards and
			// extras; invoke the handler directly and validate through `output` so
			// initial snapshots and reruns do not double-run the procedure pipeline.
			const value = await runHandler(params)
			if (!parseOutput) return value
			try {
				const parsed = parseOutput(value)
				return isPromiseLike(parsed) ? await parsed : parsed
			} catch (err) {
				throw new ORPCError('INTERNAL_SERVER_ERROR', {
					message: 'Output validation failed',
					cause: err
				})
			}
		}
		// Generated streams inherit access policies and metadata; tool adapters reject streams.

		const rerunGuards = live.rerunGuards ?? true
		if (typeof rerunGuards !== 'boolean')
			throw new TypeError('orpc-fn: live.rerunGuards must be a boolean')
		// Assigned below; the handler only reads it once the stream is open.
		let subscribeGuards: GuardRunner | undefined
		const guardOptions = Object.fromEntries(
			Object.entries(routeConfig).filter(([option]) => isGuard(option))
		)
		const resolveSubscribeAudit = () => {
			if (live.audit !== undefined) return live.audit
			const inherited = routeConfig.audit
			if (inherited === undefined || typeof inherited === 'boolean')
				return inherited
			if (isRecord(inherited)) {
				if (inherited.enabled === false) return inherited
				return {
					...inherited,
					action:
						typeof inherited.action === 'string' && inherited.action
							? `${inherited.action}.live`
							: liveName
				}
			}
			return inherited
		}
		const subscribeAudit = resolveSubscribeAudit()
		const subscribe = fn({
			...guardOptions,
			guardResolvers: routeConfig.guardResolvers,
			errors: routeConfig.errors,
			meta: routeConfig.meta,
			...(subscribeAudit !== undefined ? { audit: subscribeAudit } : {}),
			stream: true,
			procedure: routeConfig.procedure,
			tags: routeConfig.tags,
			name: liveName,
			method: 'GET',
			input,
			summary: liveSummary,
			description: liveDescription,
			handler: async function* (params: RuntimeParams) {
				const auditHandle = auditOf?.(params.context)
				// Authorize and subscribe before the snapshot: a refused subscriber
				// gets nothing, and events published while it loads are queued.
				const subscription = await channel.open({
					input: params.input,
					context: params.context,
					signal: params.signal,
					recoverGaps: true
				})
				try {
					if (subscription.isClosed()) {
						auditHandle?.suppressStreamOpen()
						return
					}
					let initial: unknown
					try {
						initial = await runSnapshot(params)
					} catch (err) {
						// `fn.completed` logs it, at the level `isExpectedError` picks.
						throw toSnapshotError(err, liveName)
					}
					if (subscription.isClosed()) {
						auditHandle?.suppressStreamOpen()
						return
					}
					if (auditHandle) {
						await auditHandle.markStreamOpened()
						if (subscription.isClosed()) return
					}

					const rerunParams = auditHandle
						? { ...params, audit: auditHandle.detachedRecorder }
						: params
					const rerun = () => runSnapshot(rerunParams)
					const hasReauthorize =
						live.reauthorize !== undefined && live.reauthorize !== true
					const needsAuthorize =
						(rerunGuards && subscribeGuards !== undefined) || hasReauthorize
					const authorize = async () => {
						// A rerun calls the snapshot handler directly, past the
						// procedure's middleware, so the guards run here.
						if (rerunGuards && subscribeGuards)
							await subscribeGuards({
								input: params.input,
								context: params.context,
								signal: params.signal
							})
						if (hasReauthorize) {
							const raw = (
								live.reauthorize as Exclude<
									typeof live.reauthorize,
									true | undefined
								>
							)({
								input: params.input,
								context: params.context,
								ctx: params.context
							})
							const ok = isPromiseLike(raw) ? await raw : raw
							if (!ok) throw new ORPCError('FORBIDDEN')
						}
					}
					const apply = async (event: unknown, previous: unknown) => {
						if (needsAuthorize) await authorize()
						if (event === LIVE_GAP) return rerun()
						if (live.shouldUpdate) {
							const rawShould = live.shouldUpdate({
								...params,
								event,
								previous
							})
							const should = isPromiseLike(rawShould)
								? await rawShould
								: rawShould
							if (!should) return undefined
						}
						if (!live.transformerFn) return rerun()
						const rawNext = live.transformerFn({
							...params,
							event,
							previous,
							rerun
						})
						const next = isPromiseLike(rawNext) ? await rawNext : rawNext
						if (next === undefined) return undefined
						if (isFnLivePatch(next)) {
							if (!live.emitSchema)
								throw new TypeError('orpc-fn: live patches require emitSchema')
							const validState = validate(
								live.stateSchema as AnySchema,
								next.state
							)
							const validEmit = validate(live.emitSchema, next.emit)
							return fnLivePatch(
								isPromiseLike(validState) ? await validState : validState,
								isPromiseLike(validEmit) ? await validEmit : validEmit
							)
						}
						const validNext = validate(live.stateSchema as AnySchema, next)
						return isPromiseLike(validNext) ? await validNext : validNext
					}
					// What the client last received, to skip a rerun that changed nothing.
					let sent: string | undefined
					const applyBatch = live.transformerFn
						? undefined
						: async (events: readonly unknown[], previous: unknown) => {
								if (needsAuthorize) await authorize()
								let invalidated = false
								for (let i = 0; i < events.length; i++) {
									const event = events[i]
									if (event === LIVE_GAP || !live.shouldUpdate) {
										invalidated = true
										break
									}
									const rawShould = live.shouldUpdate({
										...params,
										event,
										previous
									})
									if (isPromiseLike(rawShould) ? await rawShould : rawShould) {
										invalidated = true
										break
									}
								}
								if (!invalidated) return undefined
								const next = await rerun()
								if (live.skipUnchanged === false) return next
								sent ??= snapshotKey(previous)
								const key = snapshotKey(next)
								if (key !== undefined && key === sent) return undefined
								sent = key
								return next
							}

					yield* streamLiveSnapshots({
						source: subscription.events,
						initial,
						coalesceMs: live.coalesceMs,
						...(live.maxBatchSize !== undefined
							? { maxBatchSize: live.maxBatchSize }
							: {}),
						apply,
						...(applyBatch ? { applyBatch } : {})
					})
				} finally {
					subscription.close()
				}
			}
		})

		subscribeGuards = guardsOf(subscribe)

		return {
			procedure,
			subscribe,
			publish: channel.publish,
			getSubscriptionChannelName: channel.getSubscriptionChannelName,
			getPublishChannelName: channel.getPublishChannelName
		}
	}
}
