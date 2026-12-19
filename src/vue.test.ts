import { afterEach, describe, expect, mock, test } from 'bun:test'
import { ORPCError } from '@orpc/client'
import { focusManager, type QueryClient } from '@tanstack/vue-query'
import { nextTick, ref } from 'vue'
import {
	useApiClient,
	useInvalidationStream,
	useLiveQuery,
	useOrpc,
	useOrpcSubscription,
	useQueryErrorMessage,
	useQueryState
} from './vue.js'
import { createOrpcMock, createTestStream, withOrpcApp } from './vue/testing.js'

// vue-query's client is the core client at runtime; since 5.108 its
// `isMutating` filter type no longer matches what `QueryCache.build` expects.
const coreClient = (client: QueryClient) =>
	client as unknown as Parameters<
		ReturnType<QueryClient['getQueryCache']>['build']
	>[0]

type Item = { id: string; name: string }

/** Utils shaped like `createTanstackQueryUtils` output for one procedure. */
function itemUtils(fetchItem: (id: string) => Promise<Item>) {
	const stream = createTestStream<Item>()
	const utils = {
		item: {
			key: () => ['item'],
			get: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ['item', input.id],
					queryFn: () => fetchItem(input.id)
				})
			},
			watch: { call: stream.subscribe }
		}
	}
	return { utils, stream }
}

afterEach(() => focusManager.setFocused(undefined))

describe('useOrpcSubscription', () => {
	test('streams from the provided utils and closes when the scope stops', async () => {
		const stream = createTestStream<number>()
		const utils = { counter: { watch: { call: stream.subscribe } } }
		const app = withOrpcApp(
			() =>
				useApiClient<typeof utils>().useSubscription(
					{ from: 1 },
					(o) => o.counter.watch.call
				),
			{ utils }
		)
		const connection = await stream.opened()
		expect(connection.input).toEqual({ from: 1 })
		await stream.push(1)
		await stream.push(2)
		expect(app.result.events.value).toEqual([1, 2])
		expect(app.result.status.value).toBe('connected')

		app.stop()
		expect(connection.closed).toBe(true)
	})

	test('a hidden page closes the stream and a visible one reopens it', async () => {
		const stream = createTestStream<number>()
		const app = withOrpcApp(() =>
			useOrpcSubscription(undefined, () => stream.subscribe, {
				orpc: {}
			})
		)
		const first = await stream.opened(1)
		focusManager.setFocused(false)
		await nextTick()
		expect(first.closed).toBe(true)

		focusManager.setFocused(true)
		await stream.opened(2)
		app.stop()
	})

	test('an input change reconnects with the new input', async () => {
		const stream = createTestStream<number>()
		const input = ref('a')
		const app = withOrpcApp(() =>
			useOrpcSubscription(input, () => stream.subscribe, {
				orpc: {}
			})
		)
		const first = await stream.opened(1)
		input.value = 'b'
		const second = await stream.opened(2)
		expect(first.closed).toBe(true)
		expect(second.input).toBe('b')
		app.stop()
	})

	test('immediate: false waits for an explicit connect', async () => {
		const stream = createTestStream<number>()
		const app = withOrpcApp(() =>
			useOrpcSubscription(undefined, () => stream.subscribe, {
				orpc: {},
				immediate: false
			})
		)
		expect(stream.connections).toHaveLength(0)
		await app.result.connect()
		expect(stream.connections).toHaveLength(1)
		app.stop()
	})

	test('immediate: false closes on a hidden page and stays closed when shown', async () => {
		const stream = createTestStream<number>()
		const app = withOrpcApp(() =>
			useOrpcSubscription(undefined, () => stream.subscribe, {
				orpc: {},
				immediate: false
			})
		)
		await app.result.connect()
		const first = await stream.opened(1)
		focusManager.setFocused(false)
		await nextTick()
		expect(first.closed).toBe(true)

		focusManager.setFocused(true)
		await nextTick()
		expect(stream.connections).toHaveLength(1)
		expect(app.result.status.value).toBe('closed')
		app.stop()
	})
})

describe('useLiveQuery', () => {
	test('the HTTP query seeds the cache and stream snapshots overwrite it', async () => {
		const { utils, stream } = itemUtils(async (id) => ({ id, name: 'seed' }))
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					{ id: '1' },
					(input, o: typeof utils) => o.item.get.queryOptions({ input }),
					(o) => o.item.watch.call
				),
			{ utils }
		)
		await app.result.suspense()
		expect(app.result.data.value).toEqual({ id: '1', name: 'seed' })

		await stream.opened()
		await stream.push({ id: '1', name: 'live' })
		expect(app.queryClient.getQueryData<Item>(['item', '1'])).toEqual({
			id: '1',
			name: 'live'
		})
		expect(app.result.liveStatus.value).toBe('connected')
		app.stop()
	})

	test('an event from the previous input is not written into the new key', async () => {
		const { utils, stream } = itemUtils(async (id) => ({ id, name: 'seed' }))
		const input = ref({ id: '1' })
		const onEvent = mock(() => {})
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					input,
					(value, o: typeof utils) => o.item.get.queryOptions({ input: value }),
					(o) => o.item.watch.call,
					{ onEvent }
				),
			{ utils }
		)
		const first = await stream.opened(1)
		input.value = { id: '2' }
		await first.push({ id: '1', name: 'stale' })
		expect(app.queryClient.getQueryData(['item', '2'])).toBeUndefined()
		expect(onEvent).not.toHaveBeenCalled()
		app.stop()
	})

	test('mergeSeed reconciles a seed that resolves after stream events', async () => {
		let resolveSeed!: (item: Item) => void
		const { utils, stream } = itemUtils(
			() => new Promise((resolve) => (resolveSeed = resolve))
		)
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					{ id: '1' },
					(input, o: typeof utils) => o.item.get.queryOptions({ input }),
					(o) => o.item.watch.call,
					{ mergeSeed: (fetched, cached) => cached ?? fetched }
				),
			{ utils }
		)
		await stream.opened()
		await stream.push({ id: '1', name: 'from stream' })
		resolveSeed({ id: '1', name: 'older seed' })
		await app.result.suspense()
		expect(app.result.data.value).toEqual({ id: '1', name: 'from stream' })
		app.stop()
	})

	test('select converts the route output and applyEvent reduces into it', async () => {
		const { utils, stream } = itemUtils(async (id) => ({ id, name: 'a' }))
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					{ id: '1' },
					(input, o: typeof utils) => o.item.get.queryOptions({ input }),
					(o) => o.item.watch.call,
					{
						select: (item: Item) => [item.name],
						applyEvent: (event: Item, previous: string[] | undefined) =>
							previous ? [...previous, event.name] : undefined
					}
				),
			{ utils }
		)
		await app.result.suspense()
		await stream.opened()
		await stream.push({ id: '1', name: 'b' })
		expect(app.result.data.value).toEqual(['a', 'b'])
		app.stop()
	})

	test('onSeed runs alone, meta is preserved, and respectVisibility: false stays enabled when unfocused', async () => {
		const seen: Item[] = []
		const stream = createTestStream<Item>()
		const utils = {
			item: {
				get: {
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ['item', input.id],
						queryFn: async () => ({ id: input.id, name: 'seeded' }),
						meta: { custom: 'keep' }
					})
				},
				watch: { call: stream.subscribe }
			}
		}
		focusManager.setFocused(false)
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					{ id: '1' },
					(input, o: typeof utils) => o.item.get.queryOptions({ input }),
					(o) => o.item.watch.call,
					{
						respectVisibility: false,
						onSeed: (data) => seen.push(data)
					}
				),
			{ utils }
		)
		await app.result.suspense()
		expect(seen).toEqual([{ id: '1', name: 'seeded' }])
		const entry = app.queryClient
			.getQueryCache()
			.find({ queryKey: ['item', '1'] })
		expect(entry?.meta).toEqual({ custom: 'keep', live: true })
		app.stop()
	})

	test('stable subscriptionInput keeps delivering events when query input changes', async () => {
		const { utils, stream } = itemUtils(async (id) => ({ id, name: 'seed' }))
		const input = ref({ id: '1', view: 'compact' })
		const app = withOrpcApp(
			() =>
				useLiveQuery(
					input,
					(value, _o: typeof utils) => ({
						queryKey: ['item', value.id, value.view],
						queryFn: async () => ({ id: value.id, name: `seed-${value.view}` })
					}),
					(o) => o.item.watch.call,
					{ subscriptionInput: () => ({ id: input.value.id }) }
				),
			{ utils }
		)
		await stream.opened(1)
		input.value = { id: '1', view: 'full' }
		await nextTick()
		await app.result.suspense()
		await stream.push({ id: '1', name: 'updated' })
		expect(app.queryClient.getQueryData<Item>(['item', '1', 'full'])).toEqual({
			id: '1',
			name: 'updated'
		})
		expect(stream.connections).toHaveLength(1)
		app.stop()
	})
})

describe('useInvalidationStream', () => {
	test('invalidates the event domain and leaves live queries alone', async () => {
		const stream = createTestStream<{ domain: 'order' }>()
		const app = withOrpcApp(() =>
			useInvalidationStream(undefined, () => stream.subscribe, {
				orpc: {},
				domains: { order: { queryKeys: [['order']] } }
			})
		)
		const cache = app.queryClient.getQueryCache()
		const client = coreClient(app.queryClient)
		cache.build(client, { queryKey: ['order', 'list'] })
		cache.build(client, {
			queryKey: ['order', 'live'],
			meta: { live: true }
		})

		await stream.opened()
		await stream.push({ domain: 'order' })

		const isInvalidated = (queryKey: string[]) =>
			app.queryClient.getQueryState(queryKey)?.isInvalidated
		expect(isInvalidated(['order', 'list'])).toBe(true)
		expect(isInvalidated(['order', 'live'])).toBe(false)
		app.stop()
	})

	test('intentional disconnect does not warn as a lost stream', async () => {
		const stream = createTestStream<{ domain: 'order' }>()
		const warn = mock(() => {})
		const app = withOrpcApp(() =>
			useInvalidationStream(undefined, () => stream.subscribe, {
				orpc: {},
				domains: { order: { queryKeys: [['order']] } },
				logger: { warn }
			})
		)
		await stream.opened()
		await app.result.disconnect()
		expect(warn).not.toHaveBeenCalled()
		app.stop()
	})
})

describe('useQueryErrorMessage', () => {
	test('shows the server message only when it was marked user-safe', () => {
		const error = ref<unknown>(null)
		const { result } = withOrpcApp(() =>
			useQueryErrorMessage(error, 'Something went wrong')
		)
		expect(result.value).toBeNull()
		error.value = new ORPCError('BAD_REQUEST', { message: 'Deal has no stage' })
		expect(result.value).toBe('Something went wrong')
		error.value = new ORPCError('BAD_REQUEST', {
			data: { userMessage: 'Choose a stage first.' }
		})
		expect(result.value).toBe('Choose a stage first.')
	})
})

describe('createOrpcMock', () => {
	test('auto-mocks namespaces, keys and procedures with stable mocks', async () => {
		const orpc = createOrpcMock<{
			order: {
				key(): unknown
				get: { call(): Promise<AsyncIterable<unknown>> }
			}
			support: { key(): unknown }
		}>({ fn: mock, keys: { order: ['orders'] } })
		expect(orpc.order.key()).toEqual(['orders'])
		expect(orpc.support.key()).toEqual(['support'])
		const iterable = await orpc.order.get.call()
		for await (const _ of iterable) throw new Error('expected an empty stream')
		expect(orpc.order.get.call).toHaveBeenCalledTimes(1)
		orpc.$reset()
		expect(orpc.order.get.call).toHaveBeenCalledTimes(0)
	})
})

describe('useMutation invalidates', () => {
	test('invalidates the keys before the options run their own onSuccess', async () => {
		const order: string[] = []
		const utils = {
			order: {
				key: () => ['order'],
				save: {
					mutationOptions: () => ({
						mutationFn: async (title: string) => title,
						onSuccess: () => {
							order.push(
								`onSuccess:${String(app.queryClient.getQueryState(['order', 'list'])?.isInvalidated)}`
							)
						}
					})
				}
			}
		}
		const app = withOrpcApp(
			() =>
				useApiClient<typeof utils>().useMutation(
					(o) => o.order.save.mutationOptions(),
					{ invalidates: (o) => [o.order.key()] }
				),
			{ utils }
		)
		app.queryClient
			.getQueryCache()
			.build(coreClient(app.queryClient), { queryKey: ['order', 'list'] })
		await app.result.mutateAsync('x')
		expect(order).toEqual(['onSuccess:true'])
		app.stop()
	})

	test('initialInput forwards per-call mutateOptions to mutateAsync', async () => {
		const seen: string[] = []
		const utils = {
			order: {
				save: {
					mutationOptions: () => ({
						mutationFn: async (input: { title: string }) => input.title
					})
				}
			}
		}
		const app = withOrpcApp(
			() =>
				useApiClient<typeof utils>().useMutation(
					(o) => o.order.save.mutationOptions(),
					{ initialInput: { title: 'draft' } }
				),
			{ utils }
		)
		await app.result.mutateAsync(undefined, {
			onSuccess: (value) => seen.push(value)
		})
		expect(seen).toEqual(['draft'])
		app.stop()
	})
})

describe('useQueryState', () => {
	test('turns a query into status, message and retry props', async () => {
		const query = {
			status: ref<'pending' | 'error' | 'success'>('error'),
			error: ref<unknown>(new Error('boom')),
			isFetching: ref(true),
			failureCount: ref(1),
			refetch: mock(async () => {})
		}
		const { result } = withOrpcApp(() =>
			useQueryState(query, { fallback: 'Could not load deals' })
		)
		expect(result.status).toBe('error')
		expect(result.errorMessage).toBe('Could not load deals')
		expect(result.isRetrying).toBe(true)
		result.retry()
		expect(query.refetch).toHaveBeenCalledTimes(1)
		query.status.value = 'success'
		query.error.value = null
		query.isFetching.value = false
		expect(result.errorMessage).toBeNull()
		expect(result.isRetrying).toBe(false)
	})
})

test('useOrpc({ optional: true }) returns null without a provider', () => {
	expect(useOrpc({ optional: true })).toBeNull()
	expect(() => useOrpc()).toThrow('no oRPC client provided')
})

test('a reactive scope replaces the live stream, drops previous data and isolates writes', async () => {
	const stream = createTestStream<string>()
	const scope = ref('north')
	const next = Promise.withResolvers<string>()
	const app = withOrpcApp(() =>
		useLiveQuery(
			{},
			() => ({
				queryKey: ['board'],
				queryFn: async () => (scope.value === 'north' ? 'north' : next.promise)
			}),
			() => stream.subscribe,
			{ scopeKey: scope, orpc: {} }
		)
	)
	const first = await stream.opened()
	await app.result.suspense()
	expect(app.result.data.value).toBe('north')
	scope.value = 'south'
	await nextTick()
	const second = await stream.opened(2)
	expect(first.closed).toBe(true)
	expect(app.result.data.value).toBeUndefined()
	next.resolve('south')
	await app.result.suspense()
	await second.push('new event')
	expect(app.result.data.value).toBe('new event')
	await app.queryClient.refetchQueries({ queryKey: ['board'] })
	expect(app.result.data.value).toBe('south')
	expect(
		app.queryClient.getQueryData<string>(['board', { orpcFnScope: 'north' }])
	).toBe('north')
	app.stop()
	expect(second.closed).toBe(true)
})

test('manual streams clear retained events on a scope change with input watching disabled', async () => {
	const stream = createTestStream<string>()
	const scope = ref('north')
	const app = withOrpcApp(() =>
		useOrpcSubscription({}, () => stream.subscribe, {
			scopeKey: scope,
			orpc: {},
			immediate: false,
			autoReconnectOnInputChange: false
		})
	)
	await app.result.connect()
	const first = await stream.opened()
	await first.push('old')
	scope.value = 'south'
	expect(app.result.latestEvent.value).toBeUndefined()
	expect(app.result.events.value).toEqual([])
	const second = await stream.opened(2)
	expect(first.closed).toBe(true)
	await second.push('new')
	expect(app.result.latestEvent.value).toBe('new')
	app.stop()
	expect(second.closed).toBe(true)
})

test('manual streams keep the latest scope and input until explicitly disconnected', async () => {
	const stream = createTestStream<string>()
	const scope = ref('north')
	const input = ref('one')
	const app = withOrpcApp(() =>
		useOrpcSubscription(input, () => stream.subscribe, {
			scopeKey: scope,
			orpc: {},
			immediate: false
		})
	)
	try {
		await app.result.connect()
		scope.value = 'west'
		scope.value = 'south'
		input.value = 'two'
		await nextTick()
		const second = await stream.opened(2)
		expect(second.input).toBe('two')
		scope.value = 'north'
		await app.result.disconnect()
		await nextTick()
		expect(stream.connections).toHaveLength(2)
		expect(second.closed).toBe(true)
	} finally {
		app.stop()
	}
})

test('sign-out cancels a scope replacement before it can reopen the stream', async () => {
	const stream = createTestStream<string>()
	const session = ref<string | undefined>('north')
	const app = withOrpcApp(() =>
		useOrpcSubscription(session, () => stream.subscribe, {
			orpc: {},
			scopeKey: session,
			immediate: () => !!session.value,
			autoReconnectOnInputChange: false
		})
	)
	try {
		const first = await stream.opened()
		await app.result.connect()
		session.value = undefined
		await nextTick()
		expect(first.closed).toBe(true)
		await nextTick()
		expect(app.result.status.value).toBe('closed')
		expect(stream.connections).toHaveLength(1)
	} finally {
		app.stop()
	}
})
