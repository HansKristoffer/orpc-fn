import {
	focusManager,
	hashKey,
	keepPreviousData,
	type QueryKey,
	type UseQueryOptions,
	type UseQueryResult,
	useQuery,
	useQueryClient
} from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
	createInvalidationCoordinator,
	createLiveEventWriter,
	createSubscriptionRunner,
	type InvalidationStreamOptions,
	type LiveConnectionStatus,
	type LiveQueryCacheOptions,
	type LiveQueryOptionsArg,
	liveQueryOptions,
	rawQueryOptions,
	type SubscriptionRunner,
	serializeInputKey
} from './realtime.js'
import { streamCall } from './stream-call.js'

export type { InvalidationDomain, LiveConnectionStatus } from './realtime.js'

/**
 * An oRPC client procedure fits: `client.order.watch`. It gets `streamCall`
 * as its client context, which keeps it out of `createRpcLink`'s batches.
 */
export type SubscribeFn<TInput, TEvent> = (
	input: TInput,
	options: { signal: AbortSignal; context: typeof streamCall }
	// `PromiseLike` (not `Promise`) so TypeScript 7.1+ infers `TEvent` from
	// `Promise<AsyncGenerator<TEvent>>` through this type alias.
) => PromiseLike<AsyncIterable<TEvent>>

export type UseOrpcSubscriptionOptions<TInput, TEvent> = {
	/** Run the stream (default: true). */
	enabled?: boolean | undefined
	onEvent?: (
		event: TEvent,
		meta: { connectionId: number; input: TInput }
	) => void
	/** Every successful connect; `connectionId > 1` is a reconnect. */
	onConnect?: (connectionId: number) => void
	onError?: ((error: Error) => void) | undefined
	onClose?: ((info?: { intentional: boolean }) => void) | undefined
	/**
	 * Close the stream while the app is not focused (default: true). Focus is
	 * TanStack's `focusManager`: on React Native, wire it to `AppState` once.
	 */
	pauseWhenUnfocused?: boolean | undefined
}

/** Memoizes `serializeInputKey` across renders while `input` stays reference-equal. */
function useSerializedInputKey(input: unknown): string {
	const cached = useRef<{ input: unknown; key: string } | null>(null)
	if (!cached.current || !Object.is(cached.current.input, input)) {
		cached.current = { input, key: serializeInputKey(input, hashKey) }
	}
	return cached.current.key
}

const subscribeFocus = (listener: () => void) =>
	focusManager.subscribe(listener)
const getFocus = () => focusManager.isFocused()

/** Whether the app is focused, from TanStack's `focusManager`. */
function useIsFocused(): boolean {
	return useSyncExternalStore(subscribeFocus, getFocus, getFocus)
}

/**
 * An oRPC event iterator with backoff reconnects that closes while the app is
 * backgrounded. A changed input (compared as JSON) reconnects with a fresh
 * retry budget.
 */
export function useOrpcSubscription<TInput, TEvent>(
	input: TInput,
	subscribe: SubscribeFn<TInput, TEvent>,
	options: UseOrpcSubscriptionOptions<TInput, TEvent> = {}
): { status: LiveConnectionStatus } {
	const { enabled = true, pauseWhenUnfocused = true } = options
	const focused = useIsFocused()
	const shouldRun = enabled && (!pauseWhenUnfocused || focused)
	const [status, setStatus] = useState<LiveConnectionStatus>('idle')

	const latest = useRef({ input, subscribe, options, shouldRun })
	latest.current = { input, subscribe, options, shouldRun }

	const runnerRef = useRef<SubscriptionRunner | null>(null)
	if (!runnerRef.current) {
		let openedInput = input
		runnerRef.current = createSubscriptionRunner<TEvent>({
			open: (signal) => {
				openedInput = latest.current.input
				return latest.current.subscribe(openedInput, {
					signal,
					context: streamCall
				})
			},
			canConnect: () => latest.current.shouldRun,
			shouldReconnect: () => latest.current.shouldRun,
			onStatus: setStatus,
			onEvent: (event, connectionId) =>
				latest.current.options.onEvent?.(event, {
					connectionId,
					input: openedInput
				}),
			onConnect: (id) => latest.current.options.onConnect?.(id),
			onError: (error) => latest.current.options.onError?.(error),
			onClose: (info) => latest.current.options.onClose?.(info)
		})
	}
	const runner = runnerRef.current
	const serializedInput = useSerializedInputKey(input)

	// biome-ignore lint/correctness/useExhaustiveDependencies: a changed input resubscribes
	useEffect(() => {
		if (!shouldRun) return
		void runner.start()
		return () => void runner.disconnect()
	}, [runner, shouldRun, serializedInput])

	return { status }
}

type LiveQueryOptions<
	TInput,
	TRouteData,
	TStreamEvent,
	TData,
	TSubscriptionInput
> = LiveQueryCacheOptions<TInput, TRouteData, TStreamEvent, TData> & {
	/** Run the query and its stream (default: true). */
	enabled?: boolean | undefined
	/** Input for the stream when it differs from the query's. */
	subscriptionInput?: TSubscriptionInput | undefined
	onEvent?: (event: TStreamEvent, meta: { connectionId: number }) => void
	onError?: ((error: Error) => void) | undefined
	/** Close the stream while the app is not focused (default: true). */
	pauseWhenUnfocused?: boolean | undefined
}

type LiveQueryOptionsFn<TInput, TData, TError, TQueryKey extends QueryKey> = (
	input: TInput
) => UseQueryOptions<TData, TError, TData, TQueryKey>

type LiveQueryResult<TData, TError> = UseQueryResult<TData, TError> & {
	liveStatus: LiveConnectionStatus
}

/**
 * The client half of `fnLive`: the HTTP query seeds the cache, and the live
 * route's stream writes each snapshot into the same cache entry. Marked
 * `meta.live`, so invalidation streams leave it alone.
 *
 * ```tsx
 * const order = useLiveQuery({ id }, (input) => orpc.order.get.queryOptions({ input }), client.order.watch)
 * ```
 */
export function useLiveQuery<
	TInput,
	TRouteData,
	TStreamEvent,
	TData = TRouteData,
	TError = Error,
	TSubscriptionInput = TInput,
	TQueryKey extends QueryKey = QueryKey
>(
	input: TInput,
	queryOptionsFn: LiveQueryOptionsFn<TInput, TRouteData, TError, TQueryKey>,
	subscribe: SubscribeFn<NoInfer<TSubscriptionInput>, TStreamEvent>,
	...options: LiveQueryOptionsArg<
		TStreamEvent,
		TData,
		LiveQueryOptions<
			TInput,
			TRouteData,
			TStreamEvent,
			TData,
			TSubscriptionInput
		>
	>
): LiveQueryResult<TData, TError>
export function useLiveQuery<
	TInput,
	TRouteData,
	TStreamEvent,
	TData,
	TError,
	TSubscriptionInput,
	TQueryKey extends QueryKey
>(
	input: TInput,
	queryOptionsFn: LiveQueryOptionsFn<TInput, TRouteData, TError, TQueryKey>,
	subscribe: SubscribeFn<TSubscriptionInput, TStreamEvent>,
	options: LiveQueryOptions<
		TInput,
		TRouteData,
		TStreamEvent,
		TData,
		TSubscriptionInput
	> = {}
): LiveQueryResult<TData, TError> {
	const queryClient = useQueryClient()
	const focused = useIsFocused()

	const raw = rawQueryOptions<TRouteData>(queryOptionsFn(input))
	const subInput = (
		options.subscriptionInput === undefined ? input : options.subscriptionInput
	) as TSubscriptionInput
	// Scope by the subscription's own input key so changing `input` without
	// changing `subscriptionInput` keeps routing events to the new queryKey.
	const subKeyHash = useSerializedInputKey(subInput)
	const latest = useRef({ raw, subKeyHash, options })
	latest.current = { raw, subKeyHash, options }
	const [writer] = useState(() =>
		createLiveEventWriter<TStreamEvent, TData>(queryClient, hashKey, () => ({
			queryKey: latest.current.raw.queryKey,
			subscriptionKey: latest.current.subKeyHash,
			applyEvent: latest.current.options.applyEvent,
			onEvent: latest.current.options.onEvent
		}))
	)

	const { status } = useOrpcSubscription(subInput, writer.track(subscribe), {
		enabled: options.enabled,
		pauseWhenUnfocused: options.pauseWhenUnfocused,
		onError: options.onError,
		onConnect: writer.connect,
		onEvent: (event, { connectionId }) => writer.event(event, connectionId)
	})

	const runs =
		options.enabled !== false &&
		(options.pauseWhenUnfocused === false || focused)
	const query = useQuery(
		liveQueryOptions(raw, {
			input,
			options,
			enabled: runs ? (raw.enabled ?? true) : false,
			queryClient,
			placeholderData: keepPreviousData
		}) as unknown as UseQueryOptions<TData, TError, TData, QueryKey>
	)

	return Object.assign(query, { liveStatus: status })
}

/**
 * One app-wide stream of `{ domain }` change events that keeps list and count
 * queries fresh: each event invalidates its domain's query keys (debounced),
 * and a reconnect that proves healthy invalidates every domain to cover
 * events lost while it was down. Mount once, in the signed-in shell.
 *
 * ```ts
 * useInvalidationStream({}, client.realtime.subscribeChanges, {
 *   enabled: signedIn,
 *   domains: { order: { debounceMs: 100, queryKeys: [orpc.order.key()] } }
 * })
 * ```
 */
export function useInvalidationStream<
	TInput,
	TEvent extends { domain: string }
>(
	input: TInput,
	subscribe: SubscribeFn<TInput, TEvent>,
	options: InvalidationStreamOptions<TEvent> &
		Pick<
			UseOrpcSubscriptionOptions<TInput, TEvent>,
			'enabled' | 'pauseWhenUnfocused'
		>
): { status: LiveConnectionStatus } {
	const queryClient = useQueryClient()
	const latestOptions = useRef(options)
	latestOptions.current = options
	// `domains`, `refetchType` and `logger` are read on mount; `onEvent` stays current.
	const [{ dispose, ...callbacks }] = useState(() =>
		createInvalidationCoordinator<TEvent>(queryClient, {
			...options,
			onEvent: (event) => latestOptions.current.onEvent?.(event)
		})
	)
	useEffect(() => dispose, [dispose])

	return useOrpcSubscription<TInput, TEvent>(input, subscribe, {
		enabled: options.enabled,
		pauseWhenUnfocused: options.pauseWhenUnfocused,
		...callbacks
	})
}

/**
 * Clear the query cache when the signed-in owner of the cached data changes
 * (another user, another organization), so the next one never sees it.
 * `null` means signed out: signing in starts from the cache sign-out emptied.
 * Pass the same owner as the persister's `buster` so a saved cache from
 * someone else is discarded on the next launch too.
 */
export function useQueryCacheOwner(owner: string | null): void {
	const queryClient = useQueryClient()
	const previous = useRef(owner)
	useEffect(() => {
		const before = previous.current
		previous.current = owner
		if (owner !== before && before !== null) queryClient.clear()
	}, [owner, queryClient])
}
