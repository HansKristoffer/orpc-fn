// Framework-free subscription and invalidation logic shared by `orpc-fn/vue`
// and `orpc-fn/react`. Not a public subpath: each framework wraps it.
import type { FnLogger } from './logger.js'
import { EMPTY_META, rpcJson } from './rpc-json.js'

/** Stable key for subscription inputs, preserving Date/BigInt/Map/Set and key order. */
export function serializeInputKey(
	input: unknown,
	hash: (key: readonly unknown[]) => string
): string {
	const { json, meta } = rpcJson.serializeJson(input)
	return hash([json, meta ?? EMPTY_META])
}

export type LiveConnectionStatus =
	| 'idle'
	| 'connecting'
	| 'connected'
	| 'error'
	| 'closed'

const BASE_RECONNECT_DELAY_MS = 1000
const MAX_RECONNECT_DELAY_MS = 15_000

/**
 * Backoff for attempt N (1-based): exponential from 1s capped at 15s, plus
 * 0-25% jitter so a fleet of clients doesn't thundering-herd a recovering
 * server. The delay is capped, never the attempts: a dead network keeps
 * retrying at the ceiling instead of killing the stream for good.
 */
export function nextReconnectDelayMs(
	errorCount: number,
	random: () => number = Math.random
): number {
	const base = Math.min(
		BASE_RECONNECT_DELAY_MS * 2 ** (errorCount - 1),
		MAX_RECONNECT_DELAY_MS
	)
	return Math.round(base + base * 0.25 * random())
}

type SubscriptionRunnerOptions<TEvent> = {
	open: (signal: AbortSignal) => PromiseLike<AsyncIterable<TEvent>>
	onEvent: (event: TEvent, connectionId: number) => void
	onStatus: (status: LiveConnectionStatus) => void
	onConnect?: ((connectionId: number) => void) | undefined
	onError?: ((error: Error) => void) | undefined
	onClose?: ((info?: { intentional: boolean }) => void) | undefined
	/** May a stream run at all right now (e.g. the app is in the foreground)? */
	canConnect: () => boolean
	/** Reconnect with backoff after an unexpected end? Checked when scheduling and firing. */
	shouldReconnect: () => boolean
}

export type SubscriptionRunner = ReturnType<typeof createSubscriptionRunner>

/**
 * One oRPC event-iterator stream with generation-guarded connects, abortable
 * teardown and backoff reconnects. Every connect claims a new connection id;
 * a superseded attempt closes its own iterator and never reports events.
 */
export function createSubscriptionRunner<TEvent>(
	options: SubscriptionRunnerOptions<TEvent>
) {
	let status: LiveConnectionStatus = 'idle'
	let abortController: AbortController | null = null
	let iterator: AsyncIterator<TEvent> | null = null
	let connectPromise: Promise<void> | null = null
	// A disconnect bumps this, so a connection whose id still matches was never
	// torn down on purpose: its end or failure is unexpected and may retry.
	let activeConnectionId = 0
	let errorCount = 0
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null
	let disposed = false

	const setStatus = (next: LiveConnectionStatus) => {
		status = next
		options.onStatus(next)
	}

	function clearReconnectTimer() {
		if (reconnectTimer === null) return
		clearTimeout(reconnectTimer)
		reconnectTimer = null
	}

	function scheduleReconnect() {
		if (reconnectTimer !== null || !options.shouldReconnect()) return
		// disconnect() clears the timer, so a firing timer was never cancelled.
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null
			if (options.shouldReconnect()) void connect()
		}, nextReconnectDelayMs(errorCount))
	}

	function handleUnexpectedEnd(
		error: Error | null,
		staleIterator?: AsyncIterator<TEvent> | null
	) {
		errorCount += 1
		// Close the socket of a failed stream; on React Native an unaborted
		// expo/fetch request keeps holding a connection from the device's pool.
		abortController?.abort()
		abortController = null
		const activeIterator = staleIterator ?? iterator
		iterator = null
		if (activeIterator) void closeIterator(activeIterator)
		if (error) {
			setStatus('error')
			options.onError?.(error)
		} else {
			setStatus('closed')
			options.onClose?.({ intentional: false })
		}
		scheduleReconnect()
	}

	async function connect(): Promise<void> {
		if (disposed || !options.canConnect()) return
		if (connectPromise) return connectPromise
		if (status === 'connected') return
		clearReconnectTimer()

		const thisConnect = (async () => {
			setStatus('connecting')
			// Claim the generation and controller before awaiting, so a
			// disconnect while opening supersedes this attempt.
			const controller = new AbortController()
			abortController = controller
			const connectionId = ++activeConnectionId
			let localIterator: AsyncIterator<TEvent> | null = null
			try {
				const iterable = await options.open(controller.signal)
				localIterator = iterable[Symbol.asyncIterator]()
				if (connectionId !== activeConnectionId || controller.signal.aborted) {
					await closeIterator(localIterator)
					return
				}
				iterator = localIterator
				setStatus('connected')
				options.onConnect?.(connectionId)
				void consume(localIterator, connectionId)
			} catch (error) {
				if (connectionId !== activeConnectionId || controller.signal.aborted) {
					if (localIterator) await closeIterator(localIterator)
					return
				}
				handleUnexpectedEnd(toError(error), localIterator)
			}
		})()
		connectPromise = thisConnect
		try {
			await thisConnect
		} finally {
			if (connectPromise === thisConnect) connectPromise = null
		}
	}

	async function consume(
		localIterator: AsyncIterator<TEvent>,
		connectionId: number
	) {
		// Status leaves 'connected' only through handleUnexpectedEnd (which ends
		// this loop) or disconnect (which bumps the id), so the id check suffices.
		try {
			while (connectionId === activeConnectionId) {
				const result = await localIterator.next()
				if (connectionId !== activeConnectionId) return
				if (result.done) {
					// Proxy or idle end after a live connect: recoverable.
					handleUnexpectedEnd(null)
					return
				}
				// Reset backoff only once the stream delivers. A server that accepts
				// and then dies before yielding must keep escalating.
				errorCount = 0
				options.onEvent(result.value, connectionId)
			}
		} catch (error) {
			if (connectionId === activeConnectionId)
				handleUnexpectedEnd(toError(error), localIterator)
		}
	}

	async function disconnect(): Promise<void> {
		clearReconnectTimer()
		if (status === 'idle') return

		activeConnectionId++
		abortController?.abort()
		// A fresh connect() may start while the superseded attempt winds down.
		connectPromise = null
		const localIterator = iterator
		iterator = null
		abortController = null
		if (status !== 'closed') {
			setStatus('closed')
			options.onClose?.({ intentional: true })
		}
		await closeIterator(localIterator)
	}

	return {
		connect,
		disconnect,
		/** Connect with a fresh retry budget (input change, foreground, re-enable). */
		start() {
			errorCount = 0
			clearReconnectTimer()
			return connect()
		},
		/** Connected, connecting, or waiting to reconnect. */
		isLive: () =>
			status === 'connected' ||
			status === 'connecting' ||
			reconnectTimer !== null,
		getStatus: () => status,
		dispose() {
			disposed = true
			return disconnect()
		}
	}
}

async function closeIterator<T>(iterator: AsyncIterator<T> | null) {
	try {
		await iterator?.return?.(undefined)
	} catch {
		// Cleanup errors are not the caller's concern.
	}
}

const toError = (error: unknown) =>
	error instanceof Error ? error : new Error(String(error))

type QueryKeyLike = readonly unknown[]

/** The part of a TanStack `QueryClient` the coordinator uses. */
type InvalidatingQueryClient = {
	invalidateQueries(filters: {
		queryKey: QueryKeyLike
		refetchType?: 'active' | 'inactive' | 'all' | 'none'
		predicate?: (query: {
			meta?: Record<string, unknown> | undefined
		}) => boolean
	}): Promise<unknown>
}

export type InvalidationDomain = {
	/**
	 * Batch a burst of events into one invalidation (ms). The window runs from
	 * the first event, so a steady stream cannot postpone the refresh forever.
	 */
	debounceMs?: number
	queryKeys: readonly QueryKeyLike[]
}

export type InvalidationStreamOptions<TEvent extends { domain: string }> = {
	/** Query keys to invalidate per event `domain`. Unmapped domains are ignored. */
	domains: { [K in TEvent['domain']]?: InvalidationDomain }
	/**
	 * Passed to `invalidateQueries`. Default: TanStack's `'active'`, which marks
	 * inactive queries stale so they refetch on their next use. `'all'` also
	 * refetches every cached query of the domain now, on each event.
	 */
	refetchType?: 'active' | 'inactive' | 'all' | 'none'
	/** Every event, after its domain is invalidated (alerts, chimes). */
	onEvent?: (event: TEvent) => void
	/** Receives one `invalidation_stream.disconnected` warning per minute at most. */
	logger?: Pick<FnLogger, 'warn'>
}

/**
 * How long a reconnected stream must stay up, having delivered nothing, before
 * it counts as working. Waiting for an event alone would leave a quiet
 * reconnect stale until the next change; not waiting at all lets a stream that
 * dies the instant it opens refetch everything once per retry.
 */
const SETTLE_MS = 1_500
const DISCONNECT_LOG_INTERVAL_MS = 60_000

/**
 * Turns a stream of `{ domain }` change events into debounced
 * `invalidateQueries` calls. Live queries (`meta.live`) are skipped: their own
 * stream keeps them current. Events published while the stream was down are
 * lost, so a reconnect that proves healthy invalidates every mapped domain.
 */
export function createInvalidationCoordinator<
	TEvent extends { domain: string }
>(
	queryClient: InvalidatingQueryClient,
	options: InvalidationStreamOptions<TEvent>
) {
	const timers = new Map<string, ReturnType<typeof setTimeout>>()
	let settleTimer: ReturnType<typeof setTimeout> | null = null
	let catchUpPending = false
	let lastLostLogAt = Number.NEGATIVE_INFINITY

	const domainConfig = (domain: string): InvalidationDomain | undefined =>
		Object.hasOwn(options.domains, domain)
			? (options.domains as Record<string, InvalidationDomain | undefined>)[
					domain
				]
			: undefined

	function invalidate(config: InvalidationDomain) {
		for (const queryKey of config.queryKeys) {
			void queryClient.invalidateQueries({
				queryKey,
				...(options.refetchType ? { refetchType: options.refetchType } : {}),
				predicate: (query) => query.meta?.live !== true
			})
		}
	}

	function invalidateAll() {
		for (const config of Object.values(options.domains)) {
			if (config) invalidate(config as InvalidationDomain)
		}
	}

	function clearSettleTimer() {
		if (settleTimer === null) return
		clearTimeout(settleTimer)
		settleTimer = null
	}

	function markHealthy() {
		clearSettleTimer()
		if (!catchUpPending) return
		catchUpPending = false
		invalidateAll()
	}

	function lost() {
		// Reconnecting is the subscription's job; this connection can no longer settle.
		clearSettleTimer()
		const now = Date.now()
		if (now - lastLostLogAt < DISCONNECT_LOG_INTERVAL_MS) return
		lastLostLogAt = now
		options.logger?.warn('invalidation_stream.disconnected')
	}

	// Named as the subscription's callbacks, so a framework passes them as they are.
	return {
		onEvent(event: TEvent) {
			// A delivered event proves the connection; no need to wait it out.
			markHealthy()

			// The stream is typed, but a JavaScript caller or a newer server may send anything.
			const domain: unknown = (event as { domain?: unknown } | null)?.domain
			if (typeof domain !== 'string') return

			const config = domainConfig(domain)
			const delay = config?.debounceMs ?? 0
			if (config && delay <= 0) {
				invalidate(config)
			} else if (config && !timers.has(domain)) {
				const timer = setTimeout(() => {
					timers.delete(domain)
					invalidate(config)
				}, delay)
				timers.set(domain, timer)
			}

			options.onEvent?.(event)
		},
		onConnect(connectionId: number) {
			clearSettleTimer()
			catchUpPending ||= connectionId > 1
			if (catchUpPending) settleTimer = setTimeout(markHealthy, SETTLE_MS)
		},
		onError: lost,
		onClose(info?: { intentional: boolean }) {
			if (!info?.intentional) lost()
		},
		dispose() {
			clearSettleTimer()
			for (const timer of timers.values()) clearTimeout(timer)
			timers.clear()
			catchUpPending = false
		}
	}
}

/** Folds a stream event into the cached data; `undefined` skips the write. */
export type ApplyEvent<TStreamEvent, TData> = (
	event: TStreamEvent,
	previous: TData | undefined
) => TData | undefined

/** The `useLiveQuery` options Vue and React share; each adds its gates. */
export type LiveQueryCacheOptions<TInput, TRouteData, TStreamEvent, TData> = {
	/**
	 * Convert the route output once at fetch time into a differently typed
	 * cache; `applyEvent` then reduces stream events into that cache.
	 */
	select?: (data: TRouteData) => TData
	/**
	 * The raw route output of a seed before `select` drops fields. `input` is
	 * what the seed was fetched for, so a seed that resolves after the input
	 * moved on can be told apart.
	 */
	onSeed?: (data: TRouteData, input: TInput) => void
	/**
	 * Fold a stream event into the cached data. Required when the stream sends
	 * something other than the cached type (an `fnLive` patch route, or a
	 * `select`ed cache). Return `undefined` to skip the write.
	 */
	applyEvent?: ApplyEvent<TStreamEvent, NoInfer<TData>>
	/**
	 * Reconcile a fetched seed with what the stream already wrote. The HTTP
	 * request can resolve last, so a plain overwrite would drop events that
	 * arrived while it was in flight. Default: take the fetched value.
	 */
	mergeSeed?: (
		fetched: NoInfer<TData>,
		cached: NoInfer<TData> | undefined
	) => NoInfer<TData>
	/**
	 * Show the previous key's data while a new key loads (default: true). Pass
	 * false when the key says which entity is shown, not just how it is
	 * filtered: another conversation's timeline must not stand in for this one.
	 */
	keepPreviousData?: boolean
}

/**
 * `useLiveQuery`'s options argument: optional while the stream sends the
 * cached type, else required with `applyEvent`. A conditional rest parameter
 * on one signature, not overloads: TypeScript fixes an untyped callback's
 * parameters at the first overload it tries, which made valid calls fail.
 */
export type LiveQueryOptionsArg<TStreamEvent, TData, TOptions> = [
	TStreamEvent
] extends [TData]
	? [options?: TOptions]
	: [
			options: TOptions & {
				applyEvent: ApplyEvent<TStreamEvent, NoInfer<TData>>
			}
		]

/** The part of a TanStack `QueryClient` a live query writes through. */
type LiveQueryCache = {
	getQueryCache(): {
		find(filters: { queryKey: QueryKeyLike }):
			| {
					getObserversCount(): number
					isDisabled(): boolean
					cancel(options: { revert: boolean }): Promise<void>
			  }
			| undefined
	}
	getQueryData(queryKey: QueryKeyLike): unknown
	setQueryData(queryKey: QueryKeyLike, data: unknown): unknown
}

/**
 * Query options as `useLiveQuery` reads them. oRPC's are plain objects at
 * runtime; the framework types (vue-query wraps fields in `MaybeRefDeep`)
 * are read through this one shape.
 */
export type RawQueryOptions<TRouteData> = {
	queryKey: QueryKeyLike
	queryFn?: (context: unknown) => Promise<TRouteData>
	placeholderData?: unknown
	enabled?: unknown
	meta?: Record<string, unknown>
}

export function validateScopeKey(scopeKey: string | undefined) {
	if (scopeKey !== undefined && typeof scopeKey !== 'string')
		throw new TypeError('orpc-fn: scopeKey must be a string')
	return scopeKey
}

/** Append the local scope so route-prefix invalidation still matches. */
export function rawQueryOptions<TRouteData>(
	options: unknown,
	scopeKey?: string
): RawQueryOptions<TRouteData> {
	const raw = options as RawQueryOptions<TRouteData>
	if (validateScopeKey(scopeKey) === undefined) return raw
	if (
		('queryHash' in raw && raw.queryHash !== undefined) ||
		('queryKeyHashFn' in raw && raw.queryKeyHashFn !== undefined)
	)
		throw new TypeError(
			'orpc-fn: a scoped live query cannot use queryHash or a per-query queryKeyHashFn'
		)
	return {
		...raw,
		queryKey: [...raw.queryKey, { orpcFnScope: scopeKey }],
		meta: { ...raw.meta, orpcFnScope: scopeKey }
	}
}

/**
 * The query a live query runs: the HTTP seed (converted by `select`,
 * reported to `onSeed`, reconciled by `mergeSeed`), never stale on its own,
 * and marked `meta.live` so invalidation streams leave it alone.
 */
export function liveQueryOptions<TInput, TRouteData, TData>(
	raw: RawQueryOptions<TRouteData>,
	live: {
		input: TInput
		options: Omit<
			LiveQueryCacheOptions<TInput, TRouteData, never, TData>,
			'applyEvent'
		>
		enabled: unknown
		queryClient: LiveQueryCache
		isCurrentScope: () => boolean
		/** TanStack's `keepPreviousData`, passed in so this file imports no TanStack package. */
		placeholderData: (previous: unknown) => unknown
	}
): Record<string, unknown> {
	const { select, onSeed, mergeSeed, keepPreviousData } = live.options
	const { queryFn: fetch, queryKey } = raw
	// The cache is read after the request resolves: stream events can arrive
	// while it is in flight.
	const scoped = raw.meta?.orpcFnScope !== undefined
	const queryFn =
		typeof fetch === 'function' && (scoped || select || onSeed || mergeSeed)
			? async (context: { signal: AbortSignal }): Promise<TData> => {
					// A prefix refetch can revisit inactive keys with the new session's credentials.
					if (scoped) {
						const { signal } = context
						const query = live.queryClient.getQueryCache().find({ queryKey })
						if (
							query &&
							(!live.isCurrentScope() ||
								(query.getObserversCount() === 0 && !query.isDisabled()))
						)
							void query.cancel({ revert: true })
						if (signal.aborted) throw signal.reason
					}
					const fetched = await fetch(context)
					if (scoped && context.signal.aborted) throw context.signal.reason
					if (live.isCurrentScope()) onSeed?.(fetched, live.input)
					// Without `select` the route output is the cache type.
					const data = select ? select(fetched) : (fetched as unknown as TData)
					return mergeSeed
						? mergeSeed(
								data,
								live.queryClient.getQueryData(queryKey) as TData | undefined
							)
						: data
				}
			: fetch
	const placeholder =
		keepPreviousData === false ? raw.placeholderData : live.placeholderData
	return {
		...raw,
		...(queryFn ? { queryFn } : {}),
		enabled: live.enabled,
		...(typeof placeholder === 'function'
			? {
					placeholderData: (
						data: unknown,
						previous?: { meta?: Record<string, unknown> }
					) =>
						previous?.meta?.orpcFnScope === raw.meta?.orpcFnScope
							? placeholder(data, previous)
							: undefined
				}
			: scoped
				? { placeholderData: undefined }
				: {}),
		staleTime: Number.POSITIVE_INFINITY,
		meta: { ...raw.meta, live: true }
	}
}

/**
 * Writes a live query's stream events into its cache entry. An event counts
 * only while the stream's own input is still the subscription input: the
 * input changes synchronously but the stream is torn down asynchronously, so
 * a frame in flight from the previous subscription would otherwise land in
 * the new key (and, with `staleTime: Infinity`, stay there). The stream's
 * input is the one it opened with, recorded by `track`.
 */
export function createLiveEventWriter<TStreamEvent, TData>(
	queryClient: LiveQueryCache,
	hash: (key: readonly unknown[]) => string,
	current: () => {
		queryKey: QueryKeyLike
		subscriptionKey: string
		applyEvent?: ApplyEvent<TStreamEvent, TData> | undefined
		onEvent?:
			| ((event: TStreamEvent, meta: { connectionId: number }) => void)
			| undefined
	}
) {
	let openingKey: string | null = null
	let openConnectionId: number | null = null
	let openKey: string | null = null
	return {
		/** Wrap the subscribe call, to record the input each stream opens with. */
		track<TArgs extends [unknown, ...unknown[]], TResult>(
			subscribe: (...args: TArgs) => TResult
		) {
			return (...args: TArgs): TResult => {
				openingKey = serializeInputKey(args[0], hash)
				return subscribe(...args)
			}
		},
		connect(connectionId: number) {
			openConnectionId = connectionId
			openKey = openingKey
		},
		event(event: TStreamEvent, connectionId: number) {
			const { queryKey, subscriptionKey, applyEvent, onEvent } = current()
			// The consumer callback must not see an event for a scope no longer shown.
			if (connectionId !== openConnectionId || openKey !== subscriptionKey)
				return
			// Without `applyEvent` the stream event is the cache type.
			const next = applyEvent
				? applyEvent(
						event,
						queryClient.getQueryData(queryKey) as TData | undefined
					)
				: (event as unknown as TData)
			if (next !== undefined) queryClient.setQueryData(queryKey, next)
			onEvent?.(event, { connectionId })
		}
	}
}
