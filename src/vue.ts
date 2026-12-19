import {
	type DefaultError,
	type FetchQueryOptions,
	focusManager,
	hashKey,
	type InferDataFromTag,
	type InfiniteData,
	type InvalidateQueryFilters,
	type MutateOptions,
	type MutationObserverOptions,
	type UseInfiniteQueryOptions,
	type UseInfiniteQueryReturnType,
	type UseMutationReturnType,
	type UseQueryReturnType,
	type Updater,
	keepPreviousData,
	type QueryKey,
	type UseQueryOptions,
	useInfiniteQuery as useVueInfiniteQuery,
	useMutation as useVueMutation,
	useQuery as useVueQuery,
	useQueryClient
} from '@tanstack/vue-query'
import {
	type App,
	computed,
	getCurrentScope,
	hasInjectionContext,
	type InjectionKey,
	inject,
	type MaybeRefOrGetter,
	onScopeDispose,
	type Ref,
	reactive,
	ref,
	shallowRef,
	toValue,
	watch
} from 'vue'
import { userFacingErrorMessage } from './client.js'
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
	serializeInputKey,
	validateScopeKey
} from './realtime.js'
import { streamCall } from './stream-call.js'

export type { InvalidationDomain, LiveConnectionStatus } from './realtime.js'

/**
 * Register your client types once so every composable infers them:
 *
 * ```ts
 * declare module 'orpc-fn/vue' {
 *   interface Register { utils: typeof orpc; client: typeof client }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by app module augmentation
export interface Register {}

export type RegisteredOrpcUtils = Register extends { utils: infer T }
	? T
	: {
			'orpc-fn/vue: register your utils with `declare module "orpc-fn/vue" { interface Register { utils: typeof orpc } }`, or pass `orpc`': never
		}
export type RegisteredOrpcClient = Register extends { client: infer T }
	? T
	: unknown

/** An explicit `<TData>`, else the data type oRPC tagged on the key. */
type CachedData<TData, TKey extends QueryKey> = [TData] extends [never]
	? InferDataFromTag<unknown, TKey>
	: TData

/**
 * A query key whose type is never walked. `useQuery`'s options use it so a
 * recursive output type tagged on oRPC's key stays out of vue-query's deep
 * option types; `queryFn` accepts any key with it, tagged or not.
 */
// biome-ignore lint/suspicious/noExplicitAny: assignable both ways, so oRPC's tagged queryFn fits
type AnyQueryKey = any

/**
 * The query options `useQuery` and `useLiveQuery` take: vue-query's, with a
 * key of any type. oRPC 2 types `queryFn` and `throwOnError` with its tagged
 * key, so its options do not fit vue-query's plain `UseQueryOptions<T, E>`;
 * type a helper that passes options along with this instead:
 * `queryOptions: (input) => ApiQueryOptions<Snapshot, Error>`.
 */
export type ApiQueryOptions<
	TQueryFnData,
	TError = DefaultError,
	TData = TQueryFnData
> = UseQueryOptions<TQueryFnData, TError, TData, TQueryFnData, AnyQueryKey>

type ProvidedOrpc = { client: unknown; utils: unknown }
const orpcKey: InjectionKey<ProvidedOrpc> = Symbol('orpc-fn')

/**
 * Make an oRPC client and its TanStack Query utils the app's default. A
 * surface that talks to another API (an embed with its own auth) passes
 * `orpc` to each composable instead and never needs this.
 */
export function provideOrpc<TClient, TUtils>(
	app: App,
	orpc: { client: TClient; utils: TUtils }
): void {
	app.provide(orpcKey, orpc)
}

const injectedOrpc = () =>
	hasInjectionContext() ? inject(orpcKey, null) : null

const missingOrpc = () =>
	new Error(
		'orpc-fn/vue: no oRPC client provided. Call provideOrpc(app, { client, utils }) or pass `orpc` to the composable.'
	)

type RegisteredOrpc = {
	client: RegisteredOrpcClient
	utils: RegisteredOrpcUtils
}

/**
 * The client and utils from {@link provideOrpc}. Throws when none was
 * provided, unless `optional`, which returns null instead.
 */
export function useOrpc(options: { optional: true }): RegisteredOrpc | null
export function useOrpc(options?: { optional?: false }): RegisteredOrpc
export function useOrpc(options?: {
	optional?: boolean
}): RegisteredOrpc | null {
	const provided = injectedOrpc()
	if (!provided && !options?.optional) throw missingOrpc()
	return provided as RegisteredOrpc | null
}

/** Resolve the provided utils now; fail only when they are needed and missing. */
function useUtilsGetter<TOrpc>(
	explicit: MaybeRefOrGetter<TOrpc> | undefined
): () => TOrpc {
	if (explicit) return () => toValue(explicit)
	const provided = injectedOrpc()
	return () => {
		if (!provided) throw missingOrpc()
		return provided.utils as TOrpc
	}
}

let documentVisible: Ref<boolean> | null = null
/**
 * Whether the page is visible, from TanStack's `focusManager` (which follows
 * `visibilitychange` in browsers). Live streams pause while it is false.
 */
export function useDocumentVisible(): Ref<boolean> {
	if (!documentVisible) {
		const visible = ref(focusManager.isFocused())
		focusManager.subscribe((focused) => {
			visible.value = focused
		})
		documentVisible = visible
	}
	return documentVisible
}

function gateQueryEnabled(
	gate: boolean,
	enabled: unknown
): boolean | ((query: unknown) => boolean) {
	if (!gate) return false
	if (enabled === undefined) return true
	if (typeof enabled === 'function') {
		// 0-arg functions are Vue getters; 1-arg functions are TanStack Query predicates.
		if (enabled.length === 0) return Boolean((enabled as () => unknown)())
		return (query: unknown) =>
			Boolean((enabled as (q: unknown) => unknown)(query))
	}
	return Boolean(toValue(enabled))
}

/**
 * Picks the stream to open from the utils. A procedure's `call` fits as is:
 * `(o) => o.order.watch.call`. The composable passes the input, an abort
 * signal and `streamCall` as the client context, which keeps the call out of
 * `createRpcLink`'s batches.
 */
export type OrpcSubscribeFn<TInput, TEvent, TOrpc = RegisteredOrpcUtils> = (
	orpc: TOrpc
) => (
	input: TInput,
	options: { signal: AbortSignal; context: typeof streamCall }
	// `PromiseLike` (not `Promise`) so TypeScript 7.1+ infers `TEvent` from
	// `Promise<AsyncGenerator<TEvent>>` through this type alias.
) => PromiseLike<AsyncIterable<TEvent>>

export interface UseSubscriptionOptions<TEvent, TOrpc = RegisteredOrpcUtils> {
	/** Local access scope. Changing it always replaces the subscription. */
	scopeKey?: MaybeRefOrGetter<string | undefined>
	/** Start the stream on its own (default: true). With false, call `connect()`. */
	immediate?: MaybeRefOrGetter<boolean> | undefined
	onEvent?: (event: TEvent, meta?: { connectionId: number }) => void
	onError?: ((error: Error) => void) | undefined
	/** Every successful connect; `connectionId > 1` is a reconnect. */
	onConnect?: (connectionId: number) => void
	onClose?: (info?: { intentional: boolean }) => void
	/** Events kept in `events` (default: 100). 1 keeps only `latestEvent`. */
	maxEvents?: number
	/** Reconnect when the input changes (default: true). */
	autoReconnectOnInputChange?: boolean
	/**
	 * After a connect, reconnect with backoff when the stream ends or errors
	 * unexpectedly (proxy idle timeout, network blip). Deliberate teardown
	 * does not retry. Default: true.
	 */
	autoReconnectOnClose?: boolean
	orpc?: MaybeRefOrGetter<TOrpc> | undefined
	/**
	 * Close the stream while the page is hidden (default: true), so a
	 * background tab holds no server connection. It reconnects, and a live
	 * route re-sends its snapshot, when the page is visible again.
	 */
	respectVisibility?: boolean | undefined
}

export interface UseSubscriptionReturn<TEvent> {
	events: Ref<TEvent[]>
	latestEvent: Ref<TEvent | undefined>
	status: Ref<LiveConnectionStatus>
	error: Ref<Error | null>
	isConnected: Ref<boolean>
	connect: () => Promise<void>
	disconnect: () => Promise<void>
	clearEvents: () => void
}

/**
 * An oRPC event iterator as reactive state, with backoff reconnects and a
 * pause while the page is hidden. Closed when the owning effect scope stops.
 */
export function useOrpcSubscription<
	TInput,
	TEvent,
	TOrpc = RegisteredOrpcUtils
>(
	input: MaybeRefOrGetter<TInput>,
	subscribeFn: OrpcSubscribeFn<TInput, TEvent, TOrpc>,
	options: UseSubscriptionOptions<TEvent, TOrpc> = {}
): UseSubscriptionReturn<TEvent> {
	const {
		immediate = true,
		maxEvents = 100,
		autoReconnectOnInputChange = true,
		autoReconnectOnClose = true,
		respectVisibility = true
	} = options
	const getUtils = useUtilsGetter(options.orpc)
	const visible = useDocumentVisible()

	// May a stream run at all? This gates a manual connect() too.
	const isStreamAllowed = computed(() => !respectVisibility || visible.value)
	// Should it start on its own? That is what `immediate` means.
	const shouldAutoConnect = computed(
		() => toValue(immediate) && isStreamAllowed.value
	)

	// Shallow: event payloads are replaced, never mutated, so deep proxies are wasted work.
	const events = shallowRef<TEvent[]>([])
	const latestEvent = shallowRef<TEvent | undefined>(undefined)
	const status = ref<LiveConnectionStatus>('idle')
	const error = ref<Error | null>(null)

	const runner = createSubscriptionRunner<TEvent>({
		open: (signal) =>
			subscribeFn(getUtils())(toValue(input), { signal, context: streamCall }),
		canConnect: () => isStreamAllowed.value,
		shouldReconnect: () => autoReconnectOnClose && shouldAutoConnect.value,
		onStatus: (next) => {
			status.value = next
			if (next === 'connecting') error.value = null
		},
		onEvent: (event, connectionId) => {
			latestEvent.value = event
			if (maxEvents > 1) {
				events.value = [...events.value.slice(-(maxEvents - 1)), event]
			}
			options.onEvent?.(event, { connectionId })
		},
		onError: (err) => {
			error.value = err
			options.onError?.(err)
		},
		onConnect: options.onConnect,
		onClose: options.onClose
	})

	function clearEvents() {
		events.value = []
		latestEvent.value = undefined
	}

	let inputChangeId = 0
	let resume = false
	const disconnect = () => {
		inputChangeId++
		resume = false
		return runner.disconnect()
	}
	const replaceSubscription = async () => {
		const changeId = ++inputChangeId
		resume ||= runner.isLive()
		clearEvents()
		error.value = null
		if (runner.getStatus() !== 'idle') {
			await runner.disconnect()
			if (changeId !== inputChangeId) return
		}
		const restart = shouldAutoConnect.value || (resume && isStreamAllowed.value)
		resume = false
		if (restart) await runner.start()
	}
	// Retire the old generation synchronously, even when automatic input watching is disabled.
	watch(
		() => validateScopeKey(toValue(options.scopeKey)),
		replaceSubscription,
		{ flush: 'sync' }
	)
	if (autoReconnectOnInputChange)
		watch(() => serializeInputKey(toValue(input), hashKey), replaceSubscription)

	// Hiding the page closes the stream in both modes; only auto mode re-opens it.
	watch(
		[isStreamAllowed, () => toValue(immediate)],
		([allowed, auto]) => {
			if (allowed && auto) void runner.start()
			else void disconnect()
		},
		{ immediate: true }
	)

	// A detached effect scope may own the stream, not just a component.
	if (getCurrentScope()) onScopeDispose(() => void runner.dispose())

	return {
		events,
		latestEvent,
		status,
		error,
		isConnected: computed(() => status.value === 'connected'),
		connect: runner.connect,
		disconnect,
		clearEvents
	}
}

/** What {@link useApiClient} returns, e.g. `ApiClient['invalidate']` for a helper. */
export type ApiClient<TOrpc = RegisteredOrpcUtils> = ReturnType<
	typeof useBoundApiClient<TOrpc>
>

/**
 * TanStack Query composables that receive the oRPC utils, so call sites read
 * `useQuery((o) => o.order.get.queryOptions({ input }))`. Pass `orpc` to bind
 * another client than the provided one.
 */
export function useApiClient<TOrpc = RegisteredOrpcUtils>(clientOptions?: {
	orpc?: MaybeRefOrGetter<TOrpc> | undefined
}): ApiClient<TOrpc>
// `ReturnType<typeof useApiClient>` reads the last overload: the registered utils.
export function useApiClient(): ApiClient
export function useApiClient<TOrpc>(clientOptions?: {
	orpc?: MaybeRefOrGetter<TOrpc> | undefined
}): ApiClient<TOrpc> {
	return useBoundApiClient(clientOptions?.orpc)
}

function useBoundApiClient<TOrpc>(orpc: MaybeRefOrGetter<TOrpc> | undefined) {
	const queryClient = useQueryClient()
	const getO = useUtilsGetter(orpc)

	// Each wrapper forwards TanStack's own generics, so `select`, typed errors,
	// page params and oRPC's tagged keys infer exactly as with vue-query itself.
	// The key is `AnyQueryKey`, not inferred: oRPC's key is a `DataTag` that
	// carries the output type, and vue-query's options walk it deeply, so a
	// recursive output (`z.json()`) failed with "excessively deep" (TS2589).
	// The data and error types still come from the options.
	function useQuery<TQueryFnData, TError = DefaultError, TData = TQueryFnData>(
		optionsFn: (orpc: TOrpc) => ApiQueryOptions<TQueryFnData, TError, TData>
	): UseQueryReturnType<TData, TError> {
		// A computed is a ref at runtime; TypeScript cannot relate a computed of
		// the generic options to vue-query's MaybeRef parameter, so it is asserted.
		const options = computed(() => optionsFn(getO()))
		return useVueQuery<TQueryFnData, TError, TData, AnyQueryKey>(
			options as unknown as ApiQueryOptions<TQueryFnData, TError, TData>
		)
	}

	/** `useInfiniteQuery((o) => o.order.list.infiniteOptions({ input, initialPageParam, getNextPageParam }))` */
	function useInfiniteQuery<
		TQueryFnData,
		TError = DefaultError,
		TData = InfiniteData<TQueryFnData>,
		TQueryKey extends QueryKey = QueryKey,
		TPageParam = unknown
	>(
		optionsFn: (
			orpc: TOrpc
		) => UseInfiniteQueryOptions<
			TQueryFnData,
			TError,
			TData,
			TQueryKey,
			TPageParam
		>
	): UseInfiniteQueryReturnType<TData, TError> {
		const options = computed(() => optionsFn(getO()))
		return useVueInfiniteQuery<
			TQueryFnData,
			TError,
			TData,
			TQueryKey,
			TPageParam
		>(
			options as unknown as UseInfiniteQueryOptions<
				TQueryFnData,
				TError,
				TData,
				TQueryKey,
				TPageParam
			>
		)
	}

	/**
	 * With `initialInput`, also returns `inputData`, a ref that `mutate()` and
	 * `mutateAsync()` use when called without variables (form state). With
	 * `invalidates`, a success invalidates those keys, awaited before the
	 * options' own `onSuccess`: `{ invalidates: (o) => [o.order.key()] }`.
	 */
	// The input type comes from the route alone; `initialInput` is only checked
	// against it. `unknown`, not `void`, lets `initialInput` pass the first
	// inference pass, which runs before the `(o) => ...` callback is read.
	function useMutation<
		TData = unknown,
		TError = DefaultError,
		TVariables = unknown,
		TContext = unknown
	>(
		optionsFn: (
			orpc: TOrpc
		) => MutationObserverOptions<TData, TError, TVariables, TContext>,
		config: {
			initialInput: NoInfer<TVariables>
			invalidates?: (orpc: TOrpc) => readonly QueryKey[]
		}
	): UseMutationReturnType<TData, TError, TVariables, TContext> & {
		inputData: Ref<TVariables>
		mutate: (
			variables?: TVariables,
			mutateOptions?: MutateOptions<TData, TError, TVariables, TContext>
		) => void
		mutateAsync: (
			variables?: TVariables,
			mutateOptions?: MutateOptions<TData, TError, TVariables, TContext>
		) => Promise<TData>
	}
	function useMutation<
		TData = unknown,
		TError = DefaultError,
		TVariables = void,
		TContext = unknown
	>(
		optionsFn: (
			orpc: TOrpc
		) => MutationObserverOptions<TData, TError, TVariables, TContext>,
		config?: { invalidates?: (orpc: TOrpc) => readonly QueryKey[] }
	): UseMutationReturnType<TData, TError, TVariables, TContext>
	function useMutation<TData, TError, TVariables, TContext>(
		optionsFn: (
			orpc: TOrpc
		) => MutationObserverOptions<TData, TError, TVariables, TContext>,
		config?: {
			initialInput?: TVariables
			invalidates?: (orpc: TOrpc) => readonly QueryKey[]
		}
	) {
		const invalidates = config?.invalidates
		const mutation = useVueMutation(
			computed(() => {
				const options = optionsFn(getO())
				if (!invalidates) return options
				return {
					...options,
					onSuccess: async (
						...args: Parameters<NonNullable<typeof options.onSuccess>>
					) => {
						await Promise.all(
							invalidates(getO()).map((queryKey) =>
								queryClient.invalidateQueries({ queryKey })
							)
						)
						return options.onSuccess?.(...args)
					}
				}
			})
		)
		if (config?.initialInput === undefined) return mutation
		const initialInput = config.initialInput
		const inputData = ref(initialInput) as Ref<TVariables>
		return {
			...mutation,
			inputData,
			mutate: (
				variables?: TVariables,
				mutateOptions?: MutateOptions<TData, TError, TVariables, TContext>
			) =>
				mutateOptions === undefined
					? mutation.mutate(variables ?? inputData.value)
					: mutation.mutate(variables ?? inputData.value, mutateOptions),
			mutateAsync: (
				variables?: TVariables,
				mutateOptions?: MutateOptions<TData, TError, TVariables, TContext>
			) =>
				mutateOptions === undefined
					? mutation.mutateAsync(variables ?? inputData.value)
					: mutation.mutateAsync(variables ?? inputData.value, mutateOptions)
		}
	}

	function useSubscription<TInput, TEvent>(
		input: MaybeRefOrGetter<TInput>,
		subscribeFn: OrpcSubscribeFn<TInput, TEvent, TOrpc>,
		options: UseSubscriptionOptions<TEvent, TOrpc> = {}
	) {
		return useOrpcSubscription<TInput, TEvent, TOrpc>(input, subscribeFn, {
			...options,
			orpc: getO
		})
	}

	const keyOf = <TKey extends QueryKey>(keyFn: (orpc: TOrpc) => TKey) =>
		keyFn(getO())

	return {
		/** The utils themselves, for `queryClient.fetchQuery(orpc.x.queryOptions(...))` and the like. */
		get orpc(): TOrpc {
			return getO()
		},
		useQuery,
		useInfiniteQuery,
		useMutation,
		useSubscription,
		invalidate: (
			keyFn: (orpc: TOrpc) => QueryKey,
			filters?: Omit<InvalidateQueryFilters, 'queryKey'>
		) => queryClient.invalidateQueries({ queryKey: keyOf(keyFn), ...filters }),
		/** Route preloading and hover-to-prefetch. */
		prefetch: <
			TQueryFnData,
			TError = DefaultError,
			TData = TQueryFnData,
			TQueryKey extends QueryKey = QueryKey
		>(
			optionsFn: (
				orpc: TOrpc
			) => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>
		) => queryClient.prefetchQuery(optionsFn(getO())),
		/** Data is typed from oRPC's tagged key; pass `<TData>` for an untagged one. */
		getQueryData: <TData = never, TKey extends QueryKey = QueryKey>(
			keyFn: (orpc: TOrpc) => TKey
		): CachedData<TData, TKey> | undefined =>
			queryClient.getQueryData<CachedData<TData, TKey>>(keyOf(keyFn)),
		/** Optimistic updates, typed like `getQueryData`. */
		setQueryData: <TData = never, TKey extends QueryKey = QueryKey>(
			keyFn: (orpc: TOrpc) => TKey,
			updater: Updater<
				CachedData<TData, TKey> | undefined,
				CachedData<TData, TKey> | undefined
			>
		) =>
			queryClient.setQueryData<CachedData<TData, TKey>>(keyOf(keyFn), updater),
		cancelQueries: (keyFn: (orpc: TOrpc) => QueryKey) =>
			queryClient.cancelQueries({ queryKey: keyOf(keyFn) }),
		removeQueries: (keyFn: (orpc: TOrpc) => QueryKey) =>
			queryClient.removeQueries({ queryKey: keyOf(keyFn) }),
		isFetching: (keyFn?: (orpc: TOrpc) => QueryKey) =>
			queryClient.isFetching(keyFn ? { queryKey: keyOf(keyFn) } : {}),
		queryClient
	}
}

type LiveQueryOptions<
	TInput,
	TRouteData,
	TStreamEvent,
	TData,
	TOrpc,
	TSubscriptionInput
> = LiveQueryCacheOptions<TInput, TRouteData, TStreamEvent, TData> & {
	immediate?: MaybeRefOrGetter<boolean>
	orpc?: MaybeRefOrGetter<TOrpc>
	/** Local access scope for both the cache key and stream. */
	scopeKey?: MaybeRefOrGetter<string | undefined>
	/** Input for the stream when it differs from the query's. */
	subscriptionInput?: MaybeRefOrGetter<TSubscriptionInput>
	onEvent?: (event: TStreamEvent, meta?: { connectionId: number }) => void
	onError?: (error: Error) => void
	/** Pause the stream while the page is hidden (default: true). */
	respectVisibility?: boolean
}

type LiveQueryReturn<TData, TError> = ReturnType<
	typeof useVueQuery<TData, TError>
> & { liveStatus: Ref<LiveConnectionStatus> }

/**
 * The client half of `fnLive`: the HTTP query seeds the cache, and the live
 * route's stream writes each snapshot into the same cache entry. Marked
 * `meta.live`, so invalidation streams leave it alone.
 */
export function useLiveQuery<
	TInput,
	TRouteData,
	TStreamEvent,
	TData = TRouteData,
	TError = Error,
	TOrpc = RegisteredOrpcUtils,
	TSubscriptionInput = TInput
>(
	input: MaybeRefOrGetter<TInput>,
	queryOptionsFn: (
		input: TInput,
		orpc: TOrpc
	) => ApiQueryOptions<TRouteData, TError> & { queryKey: QueryKey },
	subscribeFn: OrpcSubscribeFn<
		NoInfer<TSubscriptionInput>,
		TStreamEvent,
		TOrpc
	>,
	...options: LiveQueryOptionsArg<
		TStreamEvent,
		TData,
		LiveQueryOptions<
			TInput,
			TRouteData,
			TStreamEvent,
			TData,
			TOrpc,
			TSubscriptionInput
		>
	>
): LiveQueryReturn<TData, TError>
export function useLiveQuery<
	TInput,
	TRouteData,
	TStreamEvent,
	TData,
	TError,
	TOrpc,
	TSubscriptionInput
>(
	input: MaybeRefOrGetter<TInput>,
	queryOptionsFn: (
		input: TInput,
		orpc: TOrpc
	) => ApiQueryOptions<TRouteData, TError> & { queryKey: QueryKey },
	subscribeFn: OrpcSubscribeFn<TSubscriptionInput, TStreamEvent, TOrpc>,
	options: LiveQueryOptions<
		TInput,
		TRouteData,
		TStreamEvent,
		TData,
		TOrpc,
		TSubscriptionInput
	> = {}
): LiveQueryReturn<TData, TError> {
	const queryClient = useQueryClient()
	const getO = useUtilsGetter(options.orpc)
	const visible = useDocumentVisible()
	// Evaluate queryOptionsFn once per reactive change, shared by the writer and the query.
	const resolvedQuery = computed(() => {
		const inputValue = toValue(input)
		const scopeKey = toValue(options.scopeKey)
		const raw = rawQueryOptions<TRouteData>(
			queryOptionsFn(inputValue, getO()),
			scopeKey
		)
		return { inputValue, raw, scopeKey }
	})
	const subInput = computed(
		() =>
			(options.subscriptionInput === undefined
				? toValue(input)
				: toValue(options.subscriptionInput)) as TSubscriptionInput
	)
	// Scope by the subscription's own input hash: when `input` changes without
	// `subscriptionInput` changing, the existing stream stays valid for the new
	// query key; when `subscriptionInput` changes, stale frames drop immediately.
	const subHash = computed(() => serializeInputKey(subInput.value, hashKey))
	const writer = createLiveEventWriter<TStreamEvent, TData>(
		queryClient,
		hashKey,
		() => ({
			queryKey: resolvedQuery.value.raw.queryKey,
			subscriptionKey: subHash.value,
			applyEvent: options.applyEvent,
			onEvent: options.onEvent
		})
	)

	const subscription = useOrpcSubscription(
		subInput,
		(o) => writer.track(subscribeFn(o)),
		{
			immediate: options.immediate,
			scopeKey: options.scopeKey,
			respectVisibility: options.respectVisibility,
			onError: options.onError,
			maxEvents: 1,
			orpc: getO,
			onConnect: writer.connect,
			onEvent: (event, meta) => {
				if (meta) writer.event(event, meta.connectionId)
			}
		}
	)

	const query = useVueQuery<TData, TError>(
		computed(() => {
			const { inputValue, raw, scopeKey } = resolvedQuery.value
			const gate =
				(options.respectVisibility === false || visible.value) &&
				(options.immediate === undefined || Boolean(toValue(options.immediate)))
			return liveQueryOptions(raw, {
				input: inputValue,
				options,
				enabled: gateQueryEnabled(gate, raw.enabled),
				queryClient,
				isCurrentScope: () => toValue(options.scopeKey) === scopeKey,
				placeholderData: keepPreviousData
			}) as unknown as UseQueryOptions<TData, TError>
		})
	)

	return Object.assign(query, { liveStatus: subscription.status })
}

/**
 * Treat a stream as a "something changed" ping: invalidate `keyFn` on each
 * event. Prefer {@link useLiveQuery} when the stream carries the data itself.
 */
export function useSubscriptionInvalidates<
	TInput,
	TEvent,
	TOrpc = RegisteredOrpcUtils
>(
	input: MaybeRefOrGetter<TInput>,
	subscribeFn: OrpcSubscribeFn<TInput, TEvent, TOrpc>,
	keyFn: (orpc: TOrpc) => QueryKey,
	options: Pick<
		UseSubscriptionOptions<TEvent, TOrpc>,
		'immediate' | 'maxEvents' | 'respectVisibility' | 'orpc' | 'scopeKey'
	> & {
		onEvent?: (event: TEvent) => void
		/** Return false to skip invalidation for this event. */
		shouldInvalidate?: (event: TEvent) => boolean
	} = {}
): UseSubscriptionReturn<TEvent> {
	const { onEvent, shouldInvalidate, ...subscriptionOptions } = options
	const { useSubscription, invalidate } = useApiClient<TOrpc>({
		orpc: options.orpc
	})
	return useSubscription(input, subscribeFn, {
		...subscriptionOptions,
		onEvent: (event) => {
			onEvent?.(event)
			if (shouldInvalidate?.(event) === false) return
			void invalidate(keyFn)
		}
	})
}

/**
 * One app-wide stream of `{ domain }` change events that keeps list and count
 * queries fresh: each event invalidates its domain's query keys (debounced),
 * and a reconnect that proves healthy invalidates every domain to cover
 * events lost while it was down. Call once, in the signed-in shell.
 *
 * ```ts
 * useInvalidationStream({}, (o) => o.realtime.subscribeChanges.call, {
 *   domains: { order: { debounceMs: 100, queryKeys: [orpc.order.key()] } }
 * })
 * ```
 */
export function useInvalidationStream<
	TInput,
	TEvent extends { domain: string },
	TOrpc = RegisteredOrpcUtils
>(
	input: MaybeRefOrGetter<TInput>,
	subscribe: OrpcSubscribeFn<TInput, TEvent, TOrpc>,
	options: InvalidationStreamOptions<TEvent> &
		Pick<
			UseSubscriptionOptions<TEvent, TOrpc>,
			'immediate' | 'respectVisibility' | 'orpc' | 'scopeKey'
		>
): UseSubscriptionReturn<TEvent> {
	const { dispose, ...callbacks } = createInvalidationCoordinator(
		useQueryClient(),
		options
	)
	watch(() => toValue(options.scopeKey), dispose, { flush: 'sync' })
	if (getCurrentScope()) onScopeDispose(dispose)
	return useOrpcSubscription<TInput, TEvent, TOrpc>(input, subscribe, {
		immediate: options.immediate,
		scopeKey: options.scopeKey,
		respectVisibility: options.respectVisibility,
		orpc: options.orpc,
		maxEvents: 1,
		...callbacks
	})
}

/** Localized text for a failed query: your fallback unless the server marked its message user-safe. */
export function useQueryErrorMessage(
	error: MaybeRefOrGetter<unknown>,
	fallback: MaybeRefOrGetter<string>
) {
	return computed(() => {
		const err = toValue(error)
		return err ? userFacingErrorMessage(err, toValue(fallback)) : null
	})
}

/** The parts of a query `useQueryState` reads. */
export type QueryStateSource = {
	status: Ref<'pending' | 'error' | 'success'>
	error: Ref<unknown>
	isFetching: Ref<boolean>
	failureCount: Ref<number>
	refetch: () => Promise<unknown>
}

/**
 * A query as the props a list or loading component takes, in one reactive
 * object: `<ListStates v-bind="useQueryState(query, { fallback })" />`.
 * `errorMessage` follows {@link useQueryErrorMessage}.
 */
export function useQueryState(
	query: QueryStateSource,
	options: { fallback: MaybeRefOrGetter<string> }
) {
	const errorMessage = useQueryErrorMessage(query.error, options.fallback)
	return reactive({
		status: query.status,
		error: query.error,
		errorMessage,
		isRetrying: computed(
			() =>
				query.isFetching.value &&
				(query.status.value === 'error' || query.failureCount.value > 0)
		),
		retry: () => {
			void query.refetch()
		}
	})
}
