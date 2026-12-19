import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Command, Redis } from 'ioredis'
import { ioredisTransport, type IORedisLike } from './ioredis.js'
import {
	createRedisTransport,
	type SubscriberConnection,
	type SubscriberHandlers
} from './redis.js'

// Connection lifecycle of the shared Redis core, against fake drivers.

type FakeConnection = {
	handlers: SubscriberHandlers
	closed: boolean
	failResubscribe: Set<string>
}

function fakeDriver() {
	const connections: FakeConnection[] = []
	const transport = createRedisTransport({
		send: async () => null,
		async connectSubscriber(handlers) {
			const fake: FakeConnection = {
				handlers,
				closed: false,
				failResubscribe: new Set()
			}
			connections.push(fake)
			const connection: SubscriberConnection = {
				subscribe: async () => 1,
				unsubscribe: async () => 1,
				resubscribe: async (channel) => {
					if (fake.failResubscribe.has(channel)) throw new Error('nope')
					return 1
				},
				close: () => {
					fake.closed = true
				}
			}
			return connection
		}
	})
	return { transport, connections }
}

describe('Redis connection generations', () => {
	test('a failed restore after a reconnect retires the connection', async () => {
		const { transport, connections } = fakeDriver()
		const received: string[] = []
		const lost: string[] = []
		await transport.subscribe(
			'a',
			(m) => received.push(m),
			(e) => lost.push(e.message)
		)
		await transport.subscribe(
			'b',
			() => {},
			() => {}
		)
		const first = connections[0]!
		first.failResubscribe.add('b')

		first.handlers.onReconnect()
		await Bun.sleep(0)

		expect(first.closed).toBe(true)
		expect(lost).toEqual(['nope'])
		// The retired connection can no longer deliver: no duplicates later.
		first.handlers.onMessage('a', 'stale')
		expect(received).toEqual([])

		await transport.subscribe(
			'a',
			(m) => received.push(m),
			() => {}
		)
		expect(connections).toHaveLength(2)
		connections[1]!.handlers.onMessage('a', 'fresh')
		expect(received).toEqual(['fresh'])
	})

	test("a late loss from an old connection leaves the new one's channels alone", async () => {
		const { transport, connections } = fakeDriver()
		await transport.subscribe(
			'a',
			() => {},
			() => {}
		)
		connections[0]!.handlers.onLost(new Error('gone'))

		const received: string[] = []
		const lost: string[] = []
		await transport.subscribe(
			'a',
			(m) => received.push(m),
			(e) => lost.push(e.message)
		)
		connections[0]!.handlers.onLost(new Error('late'))
		connections[1]!.handlers.onMessage('a', 'still here')

		expect(lost).toEqual([])
		expect(received).toEqual(['still here'])
		expect(connections[1]!.closed).toBe(false)
	})

	test('a reconnect restores settled channels on the same connection', async () => {
		const { transport, connections } = fakeDriver()
		await transport.subscribe(
			'a',
			() => {},
			() => {}
		)
		connections[0]!.handlers.onReconnect()
		await Bun.sleep(0)
		expect(connections[0]!.closed).toBe(false)
		expect(connections).toHaveLength(1)
	})
})

test('stats count channels and listeners and follow the connection', async () => {
	const { transport, connections } = fakeDriver()
	expect(transport.stats()).toEqual({
		channels: 0,
		listeners: 0,
		subscriberConnected: false
	})

	const stopFirst = await transport.subscribe('a', () => {})
	await transport.subscribe('a', () => {})
	await transport.subscribe('b', () => {})
	expect(transport.stats()).toEqual({
		channels: 2,
		listeners: 3,
		subscriberConnected: true
	})

	await stopFirst()
	expect(transport.stats().listeners).toBe(2)

	connections[0]!.handlers.onLost(new Error('gone'))
	expect(transport.stats()).toEqual({
		channels: 0,
		listeners: 0,
		subscriberConnected: false
	})
})

describe('ioredis with a given subscriber', () => {
	test('reconnects do not stack message listeners', async () => {
		const subscriber = Object.assign(new EventEmitter(), {
			subscribe: async () => 1,
			unsubscribe: async () => 1,
			disconnect: () => {}
		}) as unknown as IORedisLike & EventEmitter
		const client = {
			call: async () => null,
			duplicate: () => subscriber
		} as unknown as IORedisLike
		const transport = ioredisTransport(client, { subscriber })
		const received: string[] = []
		const subscribe = () =>
			transport.subscribe(
				'a',
				(m) => received.push(m),
				() => {}
			)

		await subscribe()
		subscriber.emit('end')
		await subscribe()
		subscriber.emit('message', 'a', 'once')

		expect(received).toEqual(['once'])
		expect(subscriber.listenerCount('message')).toBe(1)
	})

	test('close releases only the channels the transport still holds', async () => {
		const unsubscribed: string[][] = []
		const subscriber = Object.assign(new EventEmitter(), {
			subscribe: async () => 1,
			unsubscribe: async (...channels: string[]) => {
				unsubscribed.push(channels)
				return 1
			},
			disconnect: () => {
				throw new Error('a given subscriber stays open')
			}
		}) as unknown as IORedisLike & EventEmitter
		const transport = ioredisTransport(
			{ call: async () => null } as unknown as IORedisLike,
			{ subscriber }
		)
		await transport.subscribe('a', () => {})
		const stopB = await transport.subscribe('b', () => {})
		await stopB()
		await transport.close()
		expect(unsubscribed).toEqual([['b'], ['a']])
		expect(subscriber.listenerCount('message')).toBe(0)
	})
})

test('bunRedisTransport close removes only its listeners from a given subscriber', async () => {
	const { bunRedisTransport } = await import('./redis-bun.js')
	const unsubscribed: unknown[][] = []
	const subscriber = {
		send: async () => null,
		subscribe: async () => 1,
		unsubscribe: async (...args: unknown[]) => {
			unsubscribed.push(args)
			return 0
		},
		duplicate: async () => subscriber,
		close: () => {
			throw new Error('a given subscriber stays open')
		},
		onconnect: null,
		onclose: null
	}
	const transport = bunRedisTransport(
		{ send: async () => null },
		{ subscriber }
	)
	await transport.subscribe('a', () => {})
	const stopB = await transport.subscribe('b', () => {})
	await stopB()
	await transport.close()
	expect(unsubscribed.map(([channel]) => channel)).toEqual(['b', 'a'])
	expect(typeof unsubscribed[1]?.[1]).toBe('function')
})

test('successful Redis restoration reports a possible event gap', async () => {
	const { transport, connections } = fakeDriver()
	let gaps = 0
	const stop = await transport.subscribe('a', () => {}, undefined, {
		onReconnect: () => {
			gaps++
		}
	})
	connections[0]?.handlers.onReconnect()
	await Bun.sleep(0)
	expect(gaps).toBe(1)
	await stop()
	transport.close()
})

test('bunRedisTransport takes a send-only command client with a given subscriber', async () => {
	const { bunRedisTransport } = await import('./redis-bun.js')
	expect(() => bunRedisTransport({ send: async () => null })).toThrow(
		'needs a client with duplicate() or a subscriber'
	)
	const subscriber = {
		send: async () => null,
		subscribe: async () => 1,
		unsubscribe: async () => 0,
		duplicate: async () => subscriber,
		close: () => {},
		onconnect: null,
		onclose: null
	}
	const transport = bunRedisTransport(
		{ send: async () => null },
		{ subscriber }
	)
	const unsubscribe = await transport.subscribe('c', () => {})
	await unsubscribe()
})

test('bunRedisTransport resubscribe only removes its own dispatch listener', async () => {
	const { bunRedisTransport } = await import('./redis-bun.js')
	const unsubscribeArgs: unknown[][] = []
	const subscriber = {
		send: async () => null,
		subscribe: async () => 1,
		unsubscribe: async (...args: unknown[]) => {
			unsubscribeArgs.push(args)
			return 0
		},
		duplicate: async () => subscriber,
		close: () => {},
		onconnect: null as (() => void) | null,
		onclose: null as ((err?: unknown) => void) | null
	}
	const transport = bunRedisTransport(
		{ send: async () => null },
		{ subscriber }
	)
	const stop = await transport.subscribe('c', () => {})
	// Simulate reconnect (second onconnect)
	subscriber.onconnect?.()
	subscriber.onconnect?.()
	await Bun.sleep(0)
	expect(unsubscribeArgs.length).toBeGreaterThanOrEqual(1)
	expect(unsubscribeArgs[0]?.[0]).toBe('c')
	expect(typeof unsubscribeArgs[0]?.[1]).toBe('function')
	await stop()
})

test('ioredisTransport skips redundant resubscribe unless autoResubscribe is false', async () => {
	const subscribeCalls: string[] = []
	const subscriber = Object.assign(new EventEmitter(), {
		subscribe: async (ch: string) => {
			subscribeCalls.push(ch)
			return 1
		},
		unsubscribe: async () => 1,
		disconnect: () => {}
	}) as unknown as IORedisLike & EventEmitter
	const client = {
		call: async () => null,
		duplicate: () => subscriber
	} as unknown as IORedisLike
	const transport = ioredisTransport(client, { subscriber })
	await transport.subscribe('a', () => {})
	// Default autoResubscribe is true, so ready does not issue a duplicate SUBSCRIBE.
	subscriber.emit('ready')
	await Bun.sleep(0)
	expect(subscribeCalls).toEqual(['a'])
})

test('subscribe during a failing unsubscribe still succeeds cleanly', async () => {
	let releaseUnsub!: () => void
	let markUnsubStarted!: () => void
	const unsubStarted = new Promise<void>((r) => {
		markUnsubStarted = r
	})
	let unsubCalls = 0
	const transport = createRedisTransport({
		send: async () => null,
		async connectSubscriber() {
			return {
				subscribe: async () => 1,
				unsubscribe: async () => {
					unsubCalls++
					if (unsubCalls === 1) {
						markUnsubStarted()
						await new Promise<void>((r) => {
							releaseUnsub = r
						})
						throw new Error('transient unsub failure')
					}
					return 1
				},
				close: () => {}
			}
		}
	})
	const stop1 = await transport.subscribe('ch', () => {})
	const stopping = stop1().catch(() => {})
	await unsubStarted
	const resub = transport.subscribe('ch', () => {})
	releaseUnsub()
	await stopping
	const stop2 = await resub
	expect(transport.stats().channels).toBe(1)
	await stop2()
})

test('cluster tags reject mixed batches before sending and cannot contain braces', async () => {
	const sent: string[] = []
	const driver = {
		send: async (command: string) => {
			sent.push(command)
		},
		connectSubscriber: async () => {
			throw Error('unused')
		}
	}
	expect(() =>
		createRedisTransport({ ...driver, clusterHashTag: '{bad}' })
	).toThrow('clusterHashTag')
	const transport = createRedisTransport({
		...driver,
		clusterHashTag: (channel) => channel
	})
	await expect(
		transport.publish([
			{ channel: 'a', payload: '1' },
			{ channel: 'b', payload: '2' }
		])
	).rejects.toThrow('one clusterHashTag')
	await expect(transport.readBacklog('')).rejects.toThrow('clusterHashTag')
	expect(sent).toEqual([])
	await transport.close()
})

test('ioredis can route tagged scripts and backlog reads directly to their slot', async () => {
	const slots: Array<number | null> = []
	const client: IORedisLike = new Redis({ lazyConnect: true })
	client.call = async (command: string, ...args: string[]) => {
		if (command.toLowerCase() === 'script') return 'digest'
		slots.push(new Command(command, args).getSlot())
		return []
	}
	const transport = ioredisTransport(client, { clusterHashTag: 'north' })
	await transport.publish([{ channel: 'board', payload: 'update' }], {
		size: 1,
		ttlSeconds: 10
	})
	await transport.readBacklog('board')
	expect(slots[0]).toBeNumber()
	expect(slots[1]).toBe(slots[0])
	await transport.close()
	client.disconnect()
})
