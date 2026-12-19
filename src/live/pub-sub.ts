import type { Schema } from '@orpc/contract'
import { ORPCError } from '@orpc/server'
import type { ZodObject, ZodRawShape, ZodType, z } from 'zod/v4'
import type { AuditInvocationHandle } from '../audit/runtime.js'
import type { FnLogger } from '../logger.js'
import {
	errorAttributes,
	errorMessageOf,
	type SpanLike,
	type Tracing
} from '../otel.js'
import { isPromiseLike, onStreamEnd } from '../stream.js'
import type {
	BrandedProcedure,
	FnDefinition,
	FnRouteAudit,
	GuardOptions,
	GuardResolvers,
	MaybePromise,
	ProcedureOption
} from '../types.js'
import { decodeMessage, encodePayload } from './codec.js'
import {
	createZodParser,
	InitializationTimeoutError,
	LIVE_GAP,
	nonNegative,
	positiveInteger,
	safely,
	waitFor
} from './lifecycle.js'
import type {
	BacklogOptions,
	PubSubMessage,
	PubSubTransport
} from './transport.js'

// ═══════════════════════════════════════════════════════════════════════════
// Types
//
// Publishers pass an event schema's INPUT (`z.input`); subscribers, filters
// and channel resolvers see its OUTPUT (`z.output`). The raw input travels on
// the wire and every receiver parses it once.
// ═══════════════════════════════════════════════════════════════════════════

/** Any Zod object schema, including `.strict()`, `.passthrough()` and `.catchall()`. */
export type ObjectSchema = ZodObject<ZodRawShape, z.core.$ZodObjectConfig>

/**
 * Keys present on both `TInput` and `TEventData` keep their non-optional union
 * type; keys present on only one side remain optional.
 */
type SharedChannelParams<TInput, TEventData> = {
	[K in keyof TInput & keyof TEventData]: TInput[K] | TEventData[K]
} & Partial<Omit<TInput, keyof TEventData> & Omit<TEventData, keyof TInput>>

/**
 * A static channel name, or one derived from (partial) subscriber input or
 * event data.
 */
export type ChannelDefinition<TInput, TEventData, TContext = unknown> =
	| string
	| {
			subscribe: (params: { input: TInput; context: TContext }) => string
			publish: (event: TEventData) => string
	  }
	| ((
			params: SharedChannelParams<TInput, TEventData>,
			context?: TContext
	  ) => string)

/** Decides whether one event reaches one subscriber. */
export type FilterFn<TInput, TEventData> = (params: {
	input: TInput
	data: TEventData
}) => MaybePromise<boolean>

/**
 * Checked when a subscription opens, before anything is sent. `true` allows
 * everyone; a function returns false (or throws) to refuse with FORBIDDEN.
 */
export type AuthFn<TInput, TContext> =
	| ((params: {
			input: TInput
			context: TContext
			/** @deprecated Use `context`. */
			ctx: TContext
	  }) => MaybePromise<boolean>)
	| true

/** Shared publish, backlog and mirror options for `createPubSub`, `createPublisher` and `fnLive`. */
export type PublishBacklogConfig = {
	/**
	 * Store recent events in a backlog list; new subscribers receive it before
	 * live events. Default: false
	 */
	useBacklog?: boolean
	/** Maximum backlog items to keep (default: 50). */
	backlogSize?: number
	/** Backlog TTL in seconds (default: 30). */
	backlogTtl?: number
	/**
	 * Also publish every payload to this channel (with its own backlog when
	 * `useBacklog`). Subscribers still use `channel`. Equal to the primary
	 * channel means no duplicate work.
	 */
	mirrorChannel?: string
	/**
	 * Log publish failures (validation or broker) at `warn` instead of throwing
	 * them, so a publish after a committed write cannot fail the request. No
	 * retry. Default: `createFn({ pubsub: { safePublish } })`, else false.
	 */
	safePublish?: boolean
}

export type PublisherConfig = PublishBacklogConfig & {
	/** Required name for tracing (e.g. 'chat.messages'). */
	name: string
}

/** Per-definition overrides of the factory queue bounds. */
export type ChannelQueueOptions = {
	maxQueueSize?: number
	maxIngressSize?: number
	maxReplaySize?: number
}

/** Synchronous observational events; failures cannot interrupt delivery. */
export type PubSubMetric = { name: string; channel: string } & (
	| {
			type: 'queue'
			stage: 'ingress' | 'replay' | 'delivery'
			depth: number
			limit: number
	  }
	| { type: 'drop'; stage: 'ingress' | 'replay' | 'delivery'; count: number }
	| { type: 'reconnect' }
	| { type: 'parseError'; stage: 'ingress' | 'replay'; error: unknown }
)

export type PubSubOptions<
	TDef extends FnDefinition,
	TInputSchema extends ObjectSchema,
	TEventSchema extends ZodType,
	TKey extends keyof TDef['procedures'] & string
> = PublisherConfig &
	ChannelQueueOptions & {
		channel: ChannelDefinition<
			z.output<TInputSchema>,
			z.output<TEventSchema>,
			TDef['procedures'][TKey]['current']
		>
		/** What the subscriber provides. */
		inputSchema: TInputSchema
		/** What gets published. */
		eventSchema: TEventSchema
		filterFn?: FilterFn<z.output<TInputSchema>, z.output<TEventSchema>>
		/**
		 * Who may subscribe. Required: `true` says on purpose that anyone who
		 * passes the procedure builder may.
		 */
		authFn: AuthFn<z.output<TInputSchema>, TDef['procedures'][TKey]['current']>
		/**
		 * When a slow subscriber's queue overflows (drop-oldest), enqueue this
		 * marker INSTEAD of the new event so the subscriber resyncs from its
		 * cursor. A wholly dropped item leaves no per-item gap a consumer could
		 * detect, so the marker is the only reliable live signal of loss. Return
		 * null to skip.
		 */
		overflowMarker?: (
			input: z.output<TInputSchema>
		) => z.output<TEventSchema> | null
		/**
		 * End route streams this long after they opened (plus up to 10% jitter),
		 * overriding `pubsub.maxStreamAgeMs`. Pass `0`, `null`, or `Infinity` to
		 * disable for this bus.
		 */
		maxStreamAgeMs?: number | null
		tags?: TDef['tag'][]
		summary?: string
		description?: string
	}

export type PubSub<
	TDef extends FnDefinition,
	TInputSchema extends ObjectSchema,
	TEventSchema extends ZodType,
	TKey extends keyof TDef['procedures'] & string
> = {
	subscribe: BrandedProcedure<
		TDef['procedures'][TKey]['initial'],
		TDef['procedures'][TKey]['injected'],
		TInputSchema,
		Schema<
			AsyncGenerator<z.output<TEventSchema>, void, unknown>,
			AsyncGenerator<z.output<TEventSchema>, void, unknown>
		>,
		TDef['procedures'][TKey]['errors'],
		TDef['meta'],
		TKey
	>
	publish: (data: z.input<TEventSchema>) => Promise<void>
	/** Publish a batch in one atomic round-trip; items may target different channels. */
	publishMany: (items: readonly z.input<TEventSchema>[]) => Promise<void>
	getSubscriptionChannelName: (params: {
		input: z.output<TInputSchema>
		context: TDef['procedures'][TKey]['current']
	}) => string
	getPublishChannelName: (event: z.output<TEventSchema>) => string
	/**
	 * Read the bus on the server, without the route, its guards or `authFn`.
	 * Resolves once subscribed; the events end when `signal` aborts.
	 */
	listen: (
		input: z.output<TInputSchema>,
		options?: ListenOptions<TDef['procedures'][TKey]['current']>
	) => Promise<AsyncGenerator<z.output<TEventSchema>, void, unknown>>
	/** The parsed backlog of the channel an event goes to, oldest first. */
	readBacklog: (
		event: Partial<z.output<TEventSchema>>
	) => Promise<z.output<TEventSchema>[]>
}

export type ListenOptions<TContext = unknown> = {
	signal?: AbortSignal
	/** For a channel resolver that reads the context. */
	context?: TContext
}

export type CreatePubSub<TDef extends FnDefinition> = <
	TInputSchema extends ObjectSchema,
	TEventSchema extends ZodType,
	TKey extends keyof TDef['procedures'] & string = TDef['default']
>(
	options: PubSubOptions<TDef, TInputSchema, TEventSchema, NoInfer<TKey>> &
		GuardOptions<TDef['guards'], TDef['requiredGuardValues']> & {
			meta?: TDef['meta']
			guardResolvers?: GuardResolvers<
				TDef['guards'],
				z.output<TInputSchema>,
				TDef['procedures'][NoInfer<TKey>]['current'],
				TDef['requiredGuardValues']
			>
			audit?: FnRouteAudit<TDef, z.output<TInputSchema>, NoInfer<TKey>>
		} & /** Which `procedures` builder the subscribe route uses. */ ProcedureOption<
			TDef,
			TKey
		>
) => PubSub<TDef, TInputSchema, TEventSchema, TKey>

export type PublisherOptions<TEventSchema extends ZodType> = PublisherConfig & {
	/** Static channel name, or a resolver over (partial) parsed event data. */
	channel: string | ((params: Partial<z.output<TEventSchema>>) => string)
	eventSchema: TEventSchema
}

export type Publisher<TEventSchema extends ZodType> = {
	publish: (data: z.input<TEventSchema>) => Promise<void>
	publishMany: (items: readonly z.input<TEventSchema>[]) => Promise<void>
	getChannelName: (params: Partial<z.output<TEventSchema>>) => string
	/** Read the channel on the server. Resolves once subscribed. */
	listen: (
		params: Partial<z.output<TEventSchema>>,
		options?: Omit<ListenOptions, 'context'>
	) => Promise<AsyncGenerator<z.output<TEventSchema>, void, unknown>>
	/** The channel's parsed backlog, oldest first. */
	readBacklog: (
		params: Partial<z.output<TEventSchema>>
	) => Promise<z.output<TEventSchema>[]>
}

/**
 * Publish-only counterpart to `createPubSub`, for buses whose subscribe side
 * lives elsewhere (e.g. an `fnLive` route sharing the channel and schema).
 */
export type CreatePublisher = <TEventSchema extends ZodType>(
	options: PublisherOptions<TEventSchema>
) => Publisher<TEventSchema>

/** Metadata for an open route subscription, passed to `disconnectPubSubSubscribers`. */
export type PubSubSubscriberInfo<TContext = unknown> = {
	readonly context: TContext
	readonly channel: string
	readonly name: string
}

export type PubSubRuntimeOptions = {
	/** Queue depths, drops, successful reconnects and parse failures. */
	onMetric?: (event: PubSubMetric) => void
	/**
	 * The broker, or a function creating it on first use so importing routes
	 * opens no connection: `transport: () => bunRedisTransport(getRedis())`.
	 */
	transport: PubSubTransport | (() => PubSubTransport)
	/**
	 * Called per event dropped from ingress, replay or delivery queues.
	 * Delivery drops count events before subscriber filtering.
	 */
	onDrop?: (count: number, info: { name: string; channel: string }) => void
	/** Per-subscriber queue bound before drop-oldest (default: 1000). */
	maxQueueSize?: number
	/** Pending raw messages per channel, before asynchronous parsing. */
	maxIngressSize?: number
	/** Buffered live messages during replay. */
	maxReplaySize?: number
	/** Broker subscription and backlog wait bound (default 10000ms). */
	initializationTimeoutMs?: number
	/** Applied to channels, mirrors and therefore backlog keys. */
	namespace?: string
	/** Close this transport only when its ownership is explicitly transferred. */
	ownsTransport?: boolean
	/** Default `safePublish` for every definition of this factory. */
	safePublish?: boolean
	/**
	 * End route streams this long after they opened (plus up to 10% jitter),
	 * so a client reconnects and its context, and with it its authorization,
	 * is built again. The client helpers reconnect on their own.
	 * Default: 30 minutes (`30 * 60 * 1000`). Pass `0`, `null`, or `Infinity`
	 * to disable.
	 */
	maxStreamAgeMs?: number | null
}

/** @internal */
export type LiveRuntimeOptions = {
	fn: (options: Record<string, unknown>) => import('@orpc/server').AnyProcedure
	tracing: Tracing
	includeErrorMessages?: boolean
	createLogger: (scope: string, span: SpanLike | undefined) => FnLogger
	pubsub?: PubSubRuntimeOptions | undefined
	auditOf?: (context: unknown) => AuditInvocationHandle | undefined
}

// ═══════════════════════════════════════════════════════════════════════════
// Bounded queue
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Bounded drop-oldest FIFO with "one overflow marker per overflow episode"
 * semantics.
 *
 * On the FIRST overflow of an episode the oldest message is dropped and the
 * marker from `createOverflowMarker` is enqueued INSTEAD of the new event - the
 * subscriber's resync-from-cursor recovers the loss. While that marker is still
 * queued, further overflows drop the oldest NON-marker message (the marker
 * itself is never displaced) and enqueue the new event WITHOUT a second marker:
 * the pending marker's resync already covers every drop that happens before it
 * is delivered. Without this dedupe a sustained overflow converges the whole
 * queue to markers - one full snapshot re-run per queued slot. Dequeuing the
 * marker ends the episode; the next overflow starts a fresh one.
 *
 * `createOverflowMarker` absent (or returning null) falls back to plain
 * drop-oldest with the new event enqueued.
 */
export function createBoundedEventQueue<T>(opts: {
	maxSize: number
	createOverflowMarker?: () => T | null
	/** Called once per dropped message (metrics/counters). */
	onDrop?: () => void
	onDepth?: (depth: number) => void
}) {
	const capacity = positiveInteger(opts.maxSize, 'maxSize')
	const { createOverflowMarker, onDrop, onDepth } = opts
	// Start small and grow lazily up to `capacity` so idle subscribers do not
	// allocate full `maxSize` backing arrays; all operations stay O(1) amortized.
	let bufCap = Math.min(capacity, 16)
	let items: Array<T | undefined> = new Array(bufCap)
	let head = 0
	let size = 0
	// The queued marker while an overflow episode is open. Created once per
	// episode, so identity is the exact "is this the pending marker?" test.
	let pendingOverflowMarker: T | null = null

	const pushBack = (value: T) => {
		if (size === bufCap && bufCap < capacity) {
			const nextCap = Math.min(capacity, bufCap * 2)
			const next: Array<T | undefined> = new Array(nextCap)
			for (let i = 0; i < size; i++) {
				next[i] = items[(head + i) % bufCap]
			}
			items = next
			head = 0
			bufCap = nextCap
		}
		items[(head + size) % bufCap] = value
		size++
	}

	return {
		get length() {
			return size
		},
		enqueue(data: T): void {
			if (size < capacity) {
				pushBack(data)
				if (onDepth) safely(onDepth, size)
				return
			}
			try {
				if (pendingOverflowMarker !== null) {
					// Episode already signalled: drop the oldest non-marker message
					// in O(1) and enqueue WITHOUT a second marker.
					if (items[head] === pendingOverflowMarker) {
						if (size <= 1) {
							// Degenerate maxSize === 1: the queue is just the pending marker,
							// so the new event is the drop - the marker's resync covers it.
							safely(onDrop)
							return
						}
						const nextHead = (head + 1) % bufCap
						items[nextHead] = pendingOverflowMarker
						items[head] = undefined
						head = nextHead
						size--
						safely(onDrop)
						pushBack(data)
						return
					}
					items[head] = undefined
					head = (head + 1) % bufCap
					size--
					safely(onDrop)
					pushBack(data)
					return
				}
				items[head] = undefined
				head = (head + 1) % bufCap
				size--
				safely(onDrop)
				const marker = createOverflowMarker?.() ?? null
				if (marker !== null) {
					pendingOverflowMarker = marker
					pushBack(marker)
					return
				}
				pushBack(data)
			} finally {
				if (onDepth) safely(onDepth, size)
			}
		},
		dequeue(): T | undefined {
			if (size === 0) {
				if (onDepth) safely(onDepth, 0)
				return undefined
			}
			const next = items[head] as T
			items[head] = undefined
			head = (head + 1) % bufCap
			size--
			if (onDepth) safely(onDepth, size)
			if (next === pendingOverflowMarker) {
				pendingOverflowMarker = null
			}
			return next
		}
	}
}

const OVERFLOW_MARKER = Symbol('orpc-fn.overflowMarker')
const DELIVERY_CLOSED = Symbol('orpc-fn.deliveryClosed')
type MarkedOverflow<T> = { readonly [OVERFLOW_MARKER]: true; readonly data: T }

function asMarkedOverflow<T>(value: unknown): MarkedOverflow<T> | null {
	return typeof value === 'object' && value !== null && OVERFLOW_MARKER in value
		? (value as MarkedOverflow<T>)
		: null
}

/**
 * One subscriber's ordered, bounded delivery. Events wait in a bounded
 * drop-oldest queue (see {@link createBoundedEventQueue}) BEFORE the
 * subscriber's filter runs; the filter runs in order as the consumer reads,
 * so a slow async filter neither reorders events nor lets pending work grow
 * past `maxSize`. Overflow markers skip the filter.
 */
export function createSubscriberDelivery<T>(options: {
	maxSize: number
	accept?: ((data: T) => MaybePromise<boolean>) | undefined
	overflowMarker?: (() => T | null) | undefined
	onFilterError: (error: unknown) => void
	onDrop: () => void
	onDepth?: (depth: number) => void
	onClose?: () => void
}) {
	type Slot = T | MarkedOverflow<T>
	const { accept, overflowMarker, onFilterError, onDrop, onDepth, onClose } =
		options
	const queue = createBoundedEventQueue<Slot>({
		maxSize: options.maxSize,
		...(overflowMarker
			? {
					createOverflowMarker: () => {
						const marker = overflowMarker()
						return marker === null
							? null
							: { [OVERFLOW_MARKER]: true, data: marker }
					}
				}
			: {}),
		onDrop,
		...(onDepth && { onDepth })
	})
	let closed = false
	let failure: unknown
	let waiting: ((slot: Slot | typeof DELIVERY_CLOSED) => void) | null = null

	async function* events(): AsyncGenerator<T, void, unknown> {
		try {
			while (!closed) {
				let slot: Slot | typeof DELIVERY_CLOSED
				if (queue.length > 0) {
					slot = queue.dequeue() as Slot
				} else {
					slot = await new Promise<Slot | typeof DELIVERY_CLOSED>((resolve) => {
						waiting = resolve
					})
					if (closed || slot === DELIVERY_CLOSED) break
				}
				const marked = asMarkedOverflow<T>(slot)
				const data = marked ? marked.data : (slot as T)
				if (!marked && accept) {
					try {
						const raw = accept(data)
						const accepted = isPromiseLike(raw) ? await raw : raw
						if (!accepted) continue
					} catch (error) {
						safely(onFilterError, error)
						continue
					}
					if (closed) break
				}
				yield data
			}
			if (failure !== undefined) throw failure
		} finally {
			onClose?.()
		}
	}

	return {
		push(data: T, marker = false) {
			if (closed) return
			const slot: Slot = marker ? { [OVERFLOW_MARKER]: true, data } : data
			if (waiting) {
				// Deliver directly to a parked reader so a synchronous burst never
				// displaces an item the consumer is already waiting for.
				const resolve = waiting
				waiting = null
				resolve(slot)
				return
			}
			queue.enqueue(slot)
		},
		events: events(),
		/** Stop delivering; a parked read ends at once. */
		close(error?: unknown) {
			if (closed) return
			failure = error
			closed = true
			if (onDepth) safely(onDepth, 0)
			if (waiting) {
				const resolve = waiting
				waiting = null
				resolve(DELIVERY_CLOSED)
			}
		}
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Runtime (internal: the typed surface is what `createFn` returns)
// ═══════════════════════════════════════════════════════════════════════════

const DEFAULT_MAX_QUEUE_SIZE = 1000
const DEFAULT_MAX_STREAM_AGE_MS = 30 * 60 * 1000
const MAX_TIMEOUT_MS = 2_147_483_647

function resolveMaxStreamAge(
	value: number | null | undefined,
	fallback: number | undefined
): number | undefined {
	if (value === undefined) return fallback
	if (value === null || value === 0 || value === Number.POSITIVE_INFINITY)
		return undefined
	return positiveInteger(value, 'maxStreamAgeMs')
}

// Exponential resubscribe backoff with jitter so reconnecting subscribers don't stampede the broker.
const RESUBSCRIBE_BASE_DELAY_MS = 1000
const RESUBSCRIBE_MAX_DELAY_MS = 30_000
const RESUBSCRIBE_MAX_JITTER_MS = 250

function getResubscribeDelayMs(attempt: number): number {
	const base = Math.min(
		RESUBSCRIBE_BASE_DELAY_MS * 2 ** attempt,
		RESUBSCRIBE_MAX_DELAY_MS
	)
	return base + Math.floor(Math.random() * RESUBSCRIBE_MAX_JITTER_MS)
}

type Input = Record<string, unknown>

type QueueStage = 'ingress' | 'replay' | 'delivery'

type LocalSubscriber = {
	isActive: () => boolean
	push: (data: unknown, id?: string) => void
	gap: () => void
	fail: (error: unknown) => void
}

type ParsedBacklogEntry = { id: string | undefined; parsed: unknown }

type Hub = {
	subscribers: Set<LocalSubscriber>
	/** Resolves after a successful broker subscription (or closure). */
	ready: Promise<void>
	/** Coalesces concurrent backlog reads started in the same reconnect burst. */
	readBacklog: () => Promise<string[]>
	/** Parsed valid backlog entries shared across replaying subscribers on this hub. */
	parsedBacklog: Map<string, ParsedBacklogEntry>
	close: () => void
}

/** An open subscription: registered, authorized and subscribed. */
export type LiveSubscription = {
	/** Live events, after the backlog replay. Ends when closed or aborted. */
	events: AsyncGenerator<unknown, void, unknown>
	/** Release everything; safe to call more than once, and before `events` runs. */
	close: () => void
	isClosed: () => boolean
}

/** @internal Untyped options; `PubSubOptions` is the typed surface. */
export type ChannelOptions = PublisherConfig &
	ChannelQueueOptions & {
		channel: ChannelDefinition<Input, unknown>
		eventSchema: ZodType
		filterFn?: FilterFn<Input, unknown>
		authFn?: AuthFn<Input, unknown>
		overflowMarker?: (input: Input) => unknown
		maxStreamAgeMs?: number | null
	}

type OpenOptions = {
	input: Input
	context: unknown
	signal: AbortSignal | undefined
	recoverGaps?: boolean
	/** An in-process reader: no `authFn`, no maximum age. */
	server?: boolean
}

/** @internal */
export type Channel = {
	/** Authorize and subscribe; resolves once events can be delivered. */
	open: (options: OpenOptions) => Promise<LiveSubscription>
	publish: (data: unknown) => Promise<void>
	publishMany: (items: readonly unknown[]) => Promise<void>
	readBacklog: (event: Input) => Promise<unknown[]>
	getSubscriptionChannelName: (params: {
		input: Input
		context: unknown
	}) => string
	getPublishChannelName: (event: Input) => string
}

const resolveChannel = (
	channel: ChannelDefinition<Input, unknown>,
	params: Input,
	context?: unknown,
	publishing = false
) => {
	if (typeof channel === 'string') return channel
	if (typeof channel === 'function') return channel(params, context)
	return publishing
		? channel.publish(params)
		: channel.subscribe({ input: params, context })
}

/**
 * @internal The body of a subscribe route. Opens on the first read, so a
 * stream nobody reads holds nothing. The stream counts as opened for audit
 * only once the subscription is live and `start` (fnLive's snapshot), when
 * given, has succeeded; it is always closed at the end.
 */
export async function* streamSubscription(
	audit: AuditInvocationHandle | undefined,
	open: () => Promise<LiveSubscription>,
	/** What to stream instead of the subscription's own events. */
	start?: (
		subscription: LiveSubscription
	) => Promise<AsyncGenerator<unknown, void, unknown>>
): AsyncGenerator<unknown, void, unknown> {
	const subscription = await open()
	try {
		if (!subscription.isClosed()) {
			const events = start ? await start(subscription) : subscription.events
			if (!subscription.isClosed()) {
				if (audit) {
					await audit.markStreamOpened()
					if (subscription.isClosed()) return
				}
				yield* events
				return
			}
		}
		audit?.suppressStreamOpen()
	} finally {
		subscription.close()
	}
}

async function* emptyAsyncGenerator(): AsyncGenerator<never, void, unknown> {}

function closedSubscription(): LiveSubscription {
	return {
		events: emptyAsyncGenerator(),
		close: () => {},
		isClosed: () => true
	}
}

type ActiveSubscriber = {
	stop: () => void
	server: boolean
	info: PubSubSubscriberInfo
}

type OpeningSubscriber = {
	stop: () => void
	server: boolean
	activated: boolean
	disconnected: boolean
	info: PubSubSubscriberInfo | undefined
}

/** @internal */
export function createLiveRuntime(options: LiveRuntimeOptions) {
	const { tracing, createLogger } = options
	const errorDetail = (error: unknown) =>
		options.includeErrorMessages === false
			? {}
			: { error: errorMessageOf(error) }
	const logger = createLogger('pubsub', undefined)
	let terminated = false
	let shutdownPromise: Promise<void> | undefined
	const releases = new Set<Promise<void>>()
	// Opens still in flight, with the handle that stops their initialization.
	const opening = new Map<Promise<LiveSubscription>, OpeningSubscriber>()
	// Deploy drain and targeted disconnect: every open subscription registers
	// its close and metadata here. On SIGTERM or revocation the app ends them
	// deliberately instead of letting the socket linger: the generator returns,
	// oRPC closes the SSE response and clients reconnect with fresh auth.
	const activeSubscribers = new Set<ActiveSubscriber>()
	const defaultMaxQueue = positiveInteger(
		options.pubsub?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE,
		'maxQueueSize'
	)
	const defaultMaxIngress = positiveInteger(
		options.pubsub?.maxIngressSize ?? defaultMaxQueue,
		'maxIngressSize'
	)
	const defaultMaxReplay = positiveInteger(
		options.pubsub?.maxReplaySize ?? defaultMaxQueue,
		'maxReplaySize'
	)
	const initializationTimeout = positiveInteger(
		options.pubsub?.initializationTimeoutMs ?? 10000,
		'initializationTimeoutMs'
	)
	const defaultMaxStreamAge = resolveMaxStreamAge(
		options.pubsub?.maxStreamAgeMs,
		DEFAULT_MAX_STREAM_AGE_MS
	)
	const onMetric = options.pubsub?.onMetric
	const onDropGlobal = options.pubsub?.onDrop

	/** `onMetric` and `onDrop` for one definition's channel. */
	const createReporter = (name: string, channel: string) => {
		const queue = (stage: QueueStage, depth: number, limit: number) => {
			if (onMetric)
				safely(onMetric, { type: 'queue', stage, depth, limit, name, channel })
		}
		return {
			queue,
			/** A queue's `onDepth`, left out without `onMetric` so the queue skips it. */
			depthOption: (
				stage: QueueStage,
				limit: number
			): { onDepth?: (depth: number) => void } =>
				onMetric ? { onDepth: (depth) => queue(stage, depth, limit) } : {},
			drop: (stage: QueueStage) => {
				if (onMetric)
					safely(onMetric, { type: 'drop', stage, count: 1, name, channel })
				if (onDropGlobal) safely(() => onDropGlobal(1, { name, channel }))
			},
			parseError: (stage: 'ingress' | 'replay', error: unknown) => {
				if (onMetric)
					safely(onMetric, { type: 'parseError', stage, error, name, channel })
			},
			reconnect: () => {
				if (onMetric) safely(onMetric, { type: 'reconnect', name, channel })
			}
		}
	}

	const namespace = options.pubsub?.namespace
	const qualify = (name: string) => (namespace ? `${namespace}:${name}` : name)
	const assertOpen = () => {
		if (terminated)
			throw new ORPCError('SERVICE_UNAVAILABLE', {
				message: 'Live runtime has shut down'
			})
	}
	const releaseTransport = (release: (() => Promise<void>) | null) => {
		if (!release) return
		const task = Promise.resolve(release()).catch((error) => {
			logger.warn('Failed to release subscription', errorDetail(error))
		})
		releases.add(task)
		void task.finally(() => releases.delete(task))
	}

	let transport: PubSubTransport | undefined
	const requireTransport = () => {
		if (!options.pubsub) {
			throw new Error(
				'orpc-fn: live routes need a transport, pass createFn({ pubsub: { transport } })'
			)
		}
		if (transport) return transport
		// A lazy transport is never created during or after shutdown.
		assertOpen()
		const configured = options.pubsub.transport
		transport = typeof configured === 'function' ? configured() : configured
		return transport
	}

	/**
	 * Shared publish pipeline: validate the raw event, resolve the channel from
	 * the parsed event, then publish the raw event (atomically maintaining the
	 * backlog when enabled) inside a producer span.
	 */
	function createChannelPublisher(
		config: PublisherConfig & {
			eventSchema: ZodType
			getChannelName: (data: Input) => string
		}
	) {
		const { name, eventSchema, getChannelName } = config
		const mirrorChannel = config.mirrorChannel
			? qualify(config.mirrorChannel)
			: undefined
		if (config.backlogSize !== undefined)
			positiveInteger(config.backlogSize, 'backlogSize')
		if (config.backlogTtl !== undefined)
			positiveInteger(config.backlogTtl, 'backlogTtl')
		const backlog: BacklogOptions | undefined = config.useBacklog
			? { size: config.backlogSize ?? 50, ttlSeconds: config.backlogTtl ?? 30 }
			: undefined

		const parseEvent = createZodParser(eventSchema)
		const toMessages = async (items: readonly unknown[]) => {
			const messages: PubSubMessage[] = []
			for (let i = 0; i < items.length; i++) {
				const item = items[i]
				const raw = parseEvent(item)
				const data = (isPromiseLike(raw) ? await raw : raw) as Input
				const channel = getChannelName(data)
				const payload = encodePayload(item)
				messages.push({ channel, payload })
				if (mirrorChannel && mirrorChannel !== channel) {
					messages.push({ channel: mirrorChannel, payload })
				}
			}
			return messages
		}

		const send = (
			operation: 'publish' | 'publishMany',
			items: readonly unknown[]
		) =>
			tracing.inSpan(`${name}:${operation}`, 'PRODUCER', async (span) => {
				assertOpen()
				const startTime = performance.now()
				try {
					span?.setAttribute('pubsub.operation', operation)
					span?.setAttribute('pubsub.name', name)
					span?.setAttribute('pubsub.batch_size', items.length)
					const messages = await toMessages(items)
					const first = messages[0]
					if (first) {
						span?.setAttribute('pubsub.channel', first.channel)
						span?.setAttribute('pubsub.payload_size', first.payload.length)
					}
					await requireTransport().publish(messages, backlog)
				} finally {
					span?.setAttribute(
						'pubsub.duration_ms',
						performance.now() - startTime
					)
				}
			})

		const safePublish = config.safePublish ?? options.pubsub?.safePublish
		const guarded = async (
			operation: 'publish' | 'publishMany',
			items: readonly unknown[]
		) => {
			if (!safePublish) return send(operation, items)
			try {
				await send(operation, items)
			} catch (error) {
				logger.warn('pubsub.publish_failed', {
					name,
					...errorAttributes(error, options.includeErrorMessages)
				})
			}
		}

		return {
			publish: (data: unknown) => guarded('publish', [data]),
			publishMany: async (items: readonly unknown[]) => {
				if (items.length > 0) await guarded('publishMany', items)
			}
		}
	}

	/**
	 * Hubs for one pub/sub definition, keyed by channel. Many subscribers can
	 * share a channel (an org with many open tabs); one hub decodes and parses
	 * each payload once and fans the event out to every local subscriber,
	 * applying each subscriber's own filter. The hub also owns the broker
	 * subscription and its resubscribe backoff.
	 */
	function createChannelHubs(config: {
		parseEvent: (value: unknown) => unknown | Promise<unknown>
		name: string
		maxIngress: number
	}) {
		const { parseEvent, maxIngress } = config
		const hubs = new Map<string, Hub>()

		const createHub = (channel: string): Hub => {
			const report = createReporter(config.name, channel)
			const subscribers = new Set<LocalSubscriber>()
			let closed = false
			let unsubscribe: (() => Promise<void>) | null = null
			let attempt = 0
			let timer: ReturnType<typeof setTimeout> | null = null
			let markReady = () => {}
			let connectedOnce = false
			let connected = false
			let ready: Promise<void>
			const markPending = () => {
				ready = new Promise<void>((resolve) => {
					markReady = resolve
				})
			}
			markPending()

			const notifyGap = () => {
				for (const sub of [...subscribers]) {
					try {
						sub.gap()
					} catch (error) {
						safely(() => sub.fail(error))
					}
				}
			}
			const reconnected = () => {
				report.reconnect()
				notifyGap()
			}

			let parsing = false
			const ingress = createBoundedEventQueue<string>({
				maxSize: maxIngress,
				...report.depthOption('ingress', maxIngress),
				onDrop: () => {
					report.drop('ingress')
					notifyGap()
				}
			})
			const parsePending = async () => {
				if (parsing) return
				parsing = true
				try {
					let syncCount = 0
					while (!closed) {
						const raw = ingress.dequeue()
						if (raw === undefined) break
						try {
							const message = decodeMessage(raw)
							const maybeParsed = parseEvent(message.value)
							const parsed = isPromiseLike(maybeParsed)
								? await maybeParsed
								: maybeParsed
							if (closed) break
							for (const sub of subscribers) {
								if (sub.isActive()) {
									try {
										sub.push(parsed, message.id)
									} catch (error) {
										safely(() => sub.fail(error))
									}
								}
							}
							// Yield occasionally during large synchronous bursts so I/O stays responsive.
							if (!isPromiseLike(maybeParsed) && ++syncCount >= 64) {
								syncCount = 0
								await Promise.resolve()
							}
						} catch (error) {
							report.parseError('ingress', error)
							logger.warn('pubsub.message_dropped', {
								channel,
								...errorAttributes(error, options.includeErrorMessages)
							})
						}
					}
				} finally {
					parsing = false
				}
			}

			const scheduleResubscribe = (reason: string) => {
				if (closed || timer) return
				const delayMs = getResubscribeDelayMs(attempt)
				attempt++
				logger.warn('pubsub.resubscribe_scheduled', {
					channel,
					reason,
					attempt,
					delayMs
				})
				timer = setTimeout(() => {
					timer = null
					if (closed) return
					releaseTransport(unsubscribe)
					unsubscribe = null
					void connect()
				}, delayMs)
			}

			const connect = async () => {
				try {
					const next = await requireTransport().subscribe(
						channel,
						(raw) => {
							if (closed) return
							ingress.enqueue(raw)
							void parsePending()
						},
						(error) => {
							if (connected) {
								connected = false
								markPending()
							}
							logger.error('pubsub.subscription_lost', {
								channel,
								...errorAttributes(error, options.includeErrorMessages)
							})
							scheduleResubscribe('lost')
						},
						{
							onReconnect: () => {
								if (!closed) reconnected()
							}
						}
					)
					if (closed) return releaseTransport(next)
					unsubscribe = next
					connected = true
					if (connectedOnce) reconnected()
					connectedOnce = true
					markReady()
					attempt = 0
					logger.debug('pubsub.subscribed', { channel })
				} catch (error) {
					logger.error('pubsub.subscribe_failed', {
						channel,
						...errorAttributes(error, options.includeErrorMessages)
					})
					scheduleResubscribe('subscribe-failed')
				}
			}

			let pendingBacklog: Promise<string[]> | null = null
			const parsedBacklog = new Map<string, ParsedBacklogEntry>()
			const readBacklog = (): Promise<string[]> => {
				if (!pendingBacklog) {
					// Defer by one microtask so concurrent reconnects already subscribed
					// on this hub share a single broker read with zero missed events.
					pendingBacklog = new Promise<string[]>((resolve, reject) => {
						queueMicrotask(() => {
							pendingBacklog = null
							requireTransport().readBacklog(channel).then(resolve, reject)
						})
					})
				}
				return pendingBacklog
			}

			void connect()

			return {
				subscribers,
				get ready() {
					return ready
				},
				readBacklog,
				parsedBacklog,
				close: () => {
					closed = true
					parsedBacklog.clear()
					report.queue('ingress', 0, maxIngress)
					if (timer) clearTimeout(timer)
					timer = null
					markReady()
					releaseTransport(unsubscribe)
					unsubscribe = null
				}
			}
		}

		return function addLocalSubscriber(
			channel: string,
			subscriber: LocalSubscriber
		) {
			let hub = hubs.get(channel)
			if (!hub) {
				hub = createHub(channel)
				hubs.set(channel, hub)
			}
			hub.subscribers.add(subscriber)
			const current = hub
			return {
				ready: current.ready,
				readBacklog: current.readBacklog,
				parsedBacklog: current.parsedBacklog,
				remove: () => {
					current.subscribers.delete(subscriber)
					if (current.subscribers.size === 0 && hubs.get(channel) === current) {
						current.close()
						hubs.delete(channel)
					}
				}
			}
		}
	}

	/** Publish and open subscriptions on one channel definition. */
	function createChannel(channelOptions: ChannelOptions): Channel {
		const {
			name,
			channel,
			eventSchema,
			filterFn,
			authFn,
			overflowMarker,
			useBacklog = false
		} = channelOptions

		const getChannelName = (params: Input, context?: unknown) =>
			qualify(resolveChannel(channel, params, context))
		const getPublishChannel = (params: Input) =>
			qualify(resolveChannel(channel, params, undefined, true))
		const maxQueue = positiveInteger(
			channelOptions.maxQueueSize ?? defaultMaxQueue,
			'maxQueueSize'
		)
		const maxIngress = positiveInteger(
			channelOptions.maxIngressSize ?? defaultMaxIngress,
			'maxIngressSize'
		)
		const maxReplay = positiveInteger(
			channelOptions.maxReplaySize ?? defaultMaxReplay,
			'maxReplaySize'
		)
		const maxStreamAge = resolveMaxStreamAge(
			channelOptions.maxStreamAgeMs,
			defaultMaxStreamAge
		)
		const parseEvent = createZodParser(eventSchema)
		const addLocalSubscriber = createChannelHubs({
			parseEvent,
			name,
			maxIngress
		})

		const openInternal = async (
			{
				input,
				context,
				signal,
				recoverGaps = false,
				server = false
			}: OpenOptions,
			initializing: AbortController,
			openingEntry: OpeningSubscriber
		): Promise<LiveSubscription> => {
			assertOpen()
			signal?.throwIfAborted()
			requireTransport()
			const channelName = getChannelName(input, context)
			const info: PubSubSubscriberInfo = {
				context,
				channel: channelName,
				name
			}
			openingEntry.info = info
			const startTime = performance.now()
			const span = tracing.startSpan(`${name}:subscribe`, 'SERVER', {
				'pubsub.channel': channelName,
				'pubsub.operation': 'subscribe',
				'pubsub.name': name
			})
			const subscriberLogger = createLogger('pubsub', span)

			if (!server && authFn !== undefined && authFn !== true) {
				try {
					const rawAuth = authFn({ input, context, ctx: context })
					const allowed = isPromiseLike(rawAuth)
						? await waitFor(
								Promise.resolve(rawAuth),
								initializationTimeout,
								initializing.signal
							)
						: rawAuth
					if (!allowed) {
						throw new ORPCError('FORBIDDEN', {
							message: 'You do not have access to this subscription'
						})
					}
				} catch (error) {
					if (openingEntry.disconnected) {
						tracing.end(span)
						return closedSubscription()
					}
					tracing.end(span, error, { signal })
					throw error
				}
			}
			if (openingEntry.disconnected) {
				tracing.end(span)
				return closedSubscription()
			}

			subscriberLogger.debug('pubsub.subscribing', { channel: channelName })

			const report = createReporter(name, channelName)
			let messageCount = 0
			let droppedCount = 0
			let closed = false
			let ageTimer: ReturnType<typeof setTimeout> | undefined
			// What stands in for lost events: fnLive reloads its snapshot, a raw
			// stream gets the app's marker or, without one, fails.
			const lossMarker: (() => unknown) | undefined = recoverGaps
				? () => LIVE_GAP
				: overflowMarker && (() => overflowMarker(input))
			const lostEvents = (message: string) =>
				new ORPCError('SERVICE_UNAVAILABLE', { message })
			const delivery = createSubscriberDelivery<unknown>({
				maxSize: maxQueue,
				...report.depthOption('delivery', maxQueue),
				accept: filterFn && ((data) => filterFn({ input, data })),
				overflowMarker: lossMarker,
				onFilterError: (error) =>
					subscriberLogger.error(
						'Error processing message',
						errorDetail(error)
					),
				onDrop: () => {
					droppedCount++
					report.drop('delivery')
					if (!lossMarker)
						queueMicrotask(() =>
							close(
								lostEvents('Subscription queue overflow; reconnect and resync')
							)
						)
				},
				onClose: () => close()
			})

			// Live events wait here while the backlog replays.
			let replayGap = false
			let replay = useBacklog
				? createBoundedEventQueue<{ data: unknown; id: string | undefined }>({
						maxSize: maxReplay,
						onDrop: () => {
							replayGap = true
							report.drop('replay')
						}
					})
				: null
			// Overlap exists only between the backlog and live events that arrive
			// while it replays, so ids are recorded only then: at most twice
			// `maxReplay`, and nothing at all without a backlog.
			const seen = useBacklog ? new Set<string>() : null
			const dedupe = (id: string | undefined) => {
				if (!id || !seen) return false
				if (seen.has(id)) return true
				if (replay) seen.add(id)
				return false
			}
			const push = (data: unknown, id?: string) => {
				messageCount++
				if (replay) {
					replay.enqueue({ data, id })
					report.queue('replay', replay.length, maxReplay)
				} else if (!dedupe(id)) delivery.push(data)
			}
			const gap = () => {
				if (replay) replayGap = true
				else if (!lossMarker)
					close(lostEvents('Subscription lost events; reconnect and resync'))
				else {
					const marker = lossMarker()
					if (marker !== null) delivery.push(marker, true)
				}
			}

			// The one way a subscription ends, whatever ends it: abort, drain, the
			// stream finishing, or `close()`. Releases everything at once, even
			// while the stream is parked or not yet read.
			function close(...error: [] | [unknown]) {
				if (closed) return
				closed = true
				clearTimeout(ageTimer)
				initializing.abort(error[0] ?? new Error('Subscription closed'))
				delivery.close(error[0])
				activeSubscribers.delete(subscriber)
				signal?.removeEventListener('abort', stop)
				local.remove()
				const durationMs = performance.now() - startTime
				span?.setAttribute('pubsub.duration_ms', durationMs)
				span?.setAttribute('pubsub.message_count', messageCount)
				span?.setAttribute('pubsub.dropped_count', droppedCount)
				if (error.length > 0) tracing.end(span, error[0], { signal })
				else tracing.end(span)
				subscriberLogger.debug('pubsub.unsubscribed', {
					channel: channelName,
					messageCount,
					droppedCount,
					durationMs: Math.round(durationMs)
				})
			}
			const stop = () => close()
			const subscriber: ActiveSubscriber = { stop, server, info }
			const local = addLocalSubscriber(channelName, {
				isActive: () => !closed,
				push,
				gap,
				fail: (error) => close(error)
			})
			openingEntry.activated = true
			activeSubscribers.add(subscriber)
			signal?.addEventListener('abort', stop)
			if (signal?.aborted || initializing.signal.aborted) close()
			if (maxStreamAge !== undefined && !server && !closed) {
				const delayMs = Math.min(
					MAX_TIMEOUT_MS,
					maxStreamAge * (1 + Math.random() * 0.1)
				)
				ageTimer = setTimeout(stop, delayMs)
				;(ageTimer as { unref?: () => void }).unref?.()
			}

			const replayBacklog = async () => {
				const items = await waitFor(
					local.readBacklog(),
					initializationTimeout,
					initializing.signal
				)
				span?.setAttribute('pubsub.backlog_count', items.length)
				const cache = local.parsedBacklog
				for (
					let i = Math.max(0, items.length - maxReplay);
					i < items.length;
					i++
				) {
					if (closed || initializing.signal.aborted) break
					const raw = items[i]!
					let entry = cache.get(raw)
					if (entry === undefined) {
						try {
							const message = decodeMessage(raw)
							if (dedupe(message.id)) continue
							const parsed = parseEvent(message.value)
							entry = {
								id: message.id,
								parsed: isPromiseLike(parsed)
									? await waitFor(
											Promise.resolve(parsed),
											initializationTimeout,
											initializing.signal
										)
									: parsed
							}
						} catch (error) {
							if (
								closed ||
								initializing.signal.aborted ||
								error instanceof InitializationTimeoutError
							)
								throw error
							report.parseError('replay', error)
							continue
						}
						if (cache.size >= maxReplay * 2) {
							const oldest = cache.keys().next().value
							if (oldest !== undefined) cache.delete(oldest)
						}
						cache.set(raw, entry)
					} else if (dedupe(entry.id)) continue
					messageCount++
					delivery.push(entry.parsed)
				}
				if (items.length > maxReplay) replayGap = true
			}

			try {
				await waitFor(local.ready, initializationTimeout, initializing.signal)
				if (replay && !closed) {
					try {
						await replayBacklog()
					} catch (error) {
						if (closed || initializing.signal.aborted) throw error
						replayGap = true
						subscriberLogger.warn('pubsub.replay_failed', {
							channel: channelName,
							...errorAttributes(error, options.includeErrorMessages)
						})
					}
				}
				if (replay) {
					for (let entry = replay.dequeue(); entry; entry = replay.dequeue())
						if (!dedupe(entry.id)) delivery.push(entry.data)
					replay = null
					report.queue('replay', 0, maxReplay)
				}
				if (replayGap && !closed) gap()
			} catch (error) {
				if (!closed) {
					close(error)
					throw new ORPCError('SERVICE_UNAVAILABLE', {
						message: 'Unable to establish subscription',
						cause: error
					})
				}
			}

			// Wrap `delivery.events` directly with `onStreamEnd` so `.return()` before
			// the first `.next()` (e.g. from `bus.listen()`) releases the subscription
			// without adding an extra `yield*` generator hop per event.
			const stream = onStreamEnd(delivery.events, () =>
				close()
			) as AsyncGenerator<unknown, void, unknown>
			return { events: stream, close: () => close(), isClosed: () => closed }
		}

		const { publish, publishMany } = createChannelPublisher({
			...channelOptions,
			getChannelName: getPublishChannel
		})

		const readBacklog = async (event: Input) => {
			const channelName = getPublishChannel(event)
			const events: unknown[] = []
			for (const raw of await requireTransport().readBacklog(channelName)) {
				try {
					const maybeParsed = parseEvent(decodeMessage(raw).value)
					events.push(
						isPromiseLike(maybeParsed) ? await maybeParsed : maybeParsed
					)
				} catch (error) {
					createReporter(name, channelName).parseError('replay', error)
				}
			}
			return events
		}

		const open: Channel['open'] = (params) => {
			const initializing = new AbortController()
			const { signal, server = false } = params
			const stopInitializing = () =>
				initializing.abort(
					signal?.reason ??
						new DOMException(
							'Subscription initialization stopped',
							'AbortError'
						)
				)
			signal?.addEventListener('abort', stopInitializing, { once: true })
			const openingEntry: OpeningSubscriber = {
				stop: stopInitializing,
				server,
				activated: false,
				disconnected: false,
				info: undefined
			}
			const task = openInternal(params, initializing, openingEntry)
			opening.set(task, openingEntry)
			const settle = () => {
				opening.delete(task)
				signal?.removeEventListener('abort', stopInitializing)
			}
			void task.then(settle, settle)
			return task
		}
		return {
			open,
			publish,
			publishMany,
			readBacklog,
			getSubscriptionChannelName: ({ input, context }) =>
				getChannelName(input, context),
			getPublishChannelName: getPublishChannel
		}
	}

	function createPubSub(
		pubsubOptions: ChannelOptions & {
			inputSchema: ZodType
			procedure?: string
			tags?: string[]
			summary?: string
			description?: string
		}
	) {
		const { name } = pubsubOptions
		if (pubsubOptions.authFn === undefined)
			throw new TypeError(
				`orpc-fn: pub/sub ${name} needs an authFn; pass authFn: true to let every caller of its procedure subscribe`
			)
		const channel = createChannel(pubsubOptions)

		const {
			channel: _channel,
			eventSchema: _eventSchema,
			inputSchema,
			filterFn: _filterFn,
			authFn: _authFn,
			overflowMarker: _overflowMarker,
			useBacklog: _useBacklog,
			backlogSize: _backlogSize,
			backlogTtl: _backlogTtl,
			mirrorChannel: _mirrorChannel,
			safePublish: _safePublish,
			maxQueueSize: _maxQueueSize,
			maxIngressSize: _maxIngressSize,
			maxReplaySize: _maxReplaySize,
			maxStreamAgeMs: _maxStreamAgeMs,
			...routeOptions
		} = pubsubOptions
		const subscribe = options.fn({
			...routeOptions,
			name,
			stream: true,
			method: 'GET',
			input: inputSchema,
			summary: pubsubOptions.summary ?? `Subscribe to ${name}`,
			handler: ({
				input,
				context,
				signal
			}: {
				input: Input
				context: unknown
				signal: AbortSignal | undefined
			}) =>
				streamSubscription(options.auditOf?.(context), () =>
					channel.open({ input, context, signal })
				)
		})

		return {
			subscribe,
			publish: channel.publish,
			publishMany: channel.publishMany,
			getSubscriptionChannelName: channel.getSubscriptionChannelName,
			getPublishChannelName: channel.getPublishChannelName,
			listen: listener(channel),
			readBacklog: channel.readBacklog
		}
	}

	function createPublisher(publisherOptions: PublisherOptions<ZodType>) {
		const channel = createChannel(publisherOptions)
		return {
			publish: channel.publish,
			publishMany: channel.publishMany,
			getChannelName: channel.getPublishChannelName,
			listen: (params: Input, listenOptions: { signal?: AbortSignal } = {}) =>
				listener(channel)(params, listenOptions),
			readBacklog: channel.readBacklog
		}
	}

	const listener =
		(channel: Channel) =>
		async (
			input: Input,
			{ signal, context }: { signal?: AbortSignal; context?: unknown } = {}
		) =>
			(await channel.open({ input, context, signal, server: true })).events

	return {
		createChannel,
		shutdown: () => {
			if (shutdownPromise) return shutdownPromise
			terminated = true
			for (const entry of [...opening.values()]) safely(entry.stop)
			for (const subscriber of [...activeSubscribers]) safely(subscriber.stop)
			shutdownPromise = (async () => {
				await Promise.allSettled([...opening.keys()])
				await Promise.all([...releases])
				if (options.pubsub?.ownsTransport) await transport?.close?.()
			})()
			return shutdownPromise
		},
		createPubSub,
		createPublisher,
		/** Open subscriptions of this instance (drain progress, gauges). */
		activePubSubSubscriberCount: () => activeSubscribers.size,
		/** End open route subscriptions matching `predicate`; returns how many were closed. */
		disconnectPubSubSubscribers: (
			predicate: (subscriber: PubSubSubscriberInfo) => boolean
		): number => {
			if (typeof predicate !== 'function')
				throw new TypeError(
					'orpc-fn: disconnectPubSubSubscribers requires a predicate function'
				)
			let closedCount = 0
			for (const subscriber of [...activeSubscribers]) {
				if (subscriber.server || !activeSubscribers.has(subscriber)) continue
				let matched = false
				try {
					matched = Boolean(predicate(subscriber.info))
				} catch (error) {
					logger.warn(
						'Subscriber predicate failed during disconnect',
						errorDetail(error)
					)
					continue
				}
				if (!matched || !activeSubscribers.has(subscriber)) continue
				try {
					subscriber.stop()
					closedCount++
				} catch (error) {
					logger.warn(
						'Subscriber cleanup failed during disconnect',
						errorDetail(error)
					)
				}
			}
			for (const entry of [...opening.values()]) {
				if (
					entry.activated ||
					entry.disconnected ||
					entry.server ||
					!entry.info
				)
					continue
				let matched = false
				try {
					matched = Boolean(predicate(entry.info))
				} catch (error) {
					logger.warn(
						'Subscriber predicate failed during disconnect',
						errorDetail(error)
					)
					continue
				}
				if (!matched || entry.activated || entry.disconnected) continue
				entry.disconnected = true
				try {
					entry.stop()
					closedCount++
				} catch (error) {
					logger.warn(
						'Subscriber cleanup failed during disconnect',
						errorDetail(error)
					)
				}
			}
			return closedCount
		},
		/** End every open subscription; returns how many were closed. */
		drainPubSubSubscribers: (drain?: {
			overMs: number
		}): number | Promise<number> => {
			const subscribers = [...activeSubscribers]
			const run = (cleanup: () => void) => {
				try {
					cleanup()
				} catch (error) {
					// A failed cleanup must not stop the drain.
					logger.warn(
						'Subscriber cleanup failed during drain',
						errorDetail(error)
					)
				}
			}
			if (drain === undefined) {
				activeSubscribers.clear()
				for (const subscriber of subscribers) run(subscriber.stop)
				return subscribers.length
			}
			const { overMs } = drain
			nonNegative(overMs, 'overMs')
			const step = overMs / Math.max(1, subscribers.length - 1)
			return (async () => {
				let closedCount = 0
				for (const subscriber of subscribers) {
					if (terminated) break
					if (!activeSubscribers.has(subscriber)) continue
					if (closedCount > 0) {
						await new Promise<void>((resolve) => {
							const timer = setTimeout(resolve, step)
							;(timer as { unref?: () => void }).unref?.()
						})
						if (terminated || !activeSubscribers.has(subscriber)) continue
					}
					run(subscriber.stop)
					closedCount++
				}
				return closedCount
			})()
		}
	}
}
