import { describe, expect, test } from 'bun:test'
import { call, os } from '@orpc/server'
import { z } from 'zod'
import { quiet } from '../../tests/fixture.js'
import { createFn } from '../index.js'
import { memoryTransport } from './memory.js'
import { defineScopedChangeBus } from './scoped-change-bus.js'

const eventSchema = z.object({ docId: z.string(), n: z.number() })

function setup(
	pubsub: Partial<Parameters<typeof createFn>[0]['pubsub']> = {},
	logger = quiet
) {
	const transport = memoryTransport()
	const factory = createFn({
		procedures: { public: os.$context<{ userId?: string }>() },
		default: 'public',
		logger: () => logger,
		pubsub: { transport, ...pubsub }
	})
	const bus = factory.createPubSub({
		name: 'doc.deltas',
		authFn: ({ context }) => context.userId === 'owner',
		channel: {
			subscribe: ({ input }) => `doc:${input.docId}`,
			publish: (event) => `doc:${event.docId}`
		},
		inputSchema: z.object({ docId: z.string() }),
		eventSchema,
		useBacklog: true
	})
	return { transport, factory, bus }
}

describe('reading a bus on the server', () => {
	test('listen skips the route and its authFn; readBacklog parses the envelope', async () => {
		const { bus } = setup()
		const controller = new AbortController()
		const events = await bus.listen(
			{ docId: 'a' },
			{ signal: controller.signal }
		)
		await bus.publish({ docId: 'a', n: 1 })
		expect((await events.next()).value).toEqual({ docId: 'a', n: 1 })
		controller.abort()
		expect((await events.next()).done).toBe(true)
		expect(await bus.readBacklog({ docId: 'a' })).toEqual([
			{ docId: 'a', n: 1 }
		])
		expect(await bus.readBacklog({ docId: 'b' })).toEqual([])
	})

	test('createPublisher can listen and read its backlog too', async () => {
		const { factory } = setup()
		const publisher = factory.createPublisher({
			name: 'frames',
			channel: ({ docId }) => `frames:${docId}`,
			eventSchema,
			useBacklog: true
		})
		const events = await publisher.listen({ docId: 'x' })
		await publisher.publish({ docId: 'x', n: 2 })
		expect((await events.next()).value).toEqual({ docId: 'x', n: 2 })
		await events.return(undefined)
		expect(await publisher.readBacklog({ docId: 'x' })).toEqual([
			{ docId: 'x', n: 2 }
		])
	})

	test('the memory transport records what was published, decoded', async () => {
		const { bus, transport } = setup()
		await bus.publish({ docId: 'a', n: 1 })
		await bus.publish({ docId: 'b', n: 2 })
		expect(transport.published('doc:b')).toEqual([
			{ channel: 'doc:b', event: { docId: 'b', n: 2 } }
		])
		expect(transport.published()).toHaveLength(2)
		transport.clearPublished()
		expect(transport.published()).toEqual([])
	})

	test('returning a bus.listen() stream before the first next() still releases the subscription', async () => {
		const { bus, factory, transport } = setup()
		const events = await bus.listen({ docId: 'early' })
		expect(factory.activePubSubSubscriberCount()).toBe(1)
		expect(transport.listenerCount('doc:early')).toBe(1)
		await events.return(undefined)
		expect(factory.activePubSubSubscriberCount()).toBe(0)
		expect(transport.listenerCount('doc:early')).toBe(0)
	})

	test('memoryTransport bounds the published log when maxLogSize is set', async () => {
		const transport = memoryTransport({ maxLogSize: 2 })
		await transport.publish([
			{ channel: 'a', payload: JSON.stringify({ n: 1 }) },
			{ channel: 'a', payload: JSON.stringify({ n: 2 }) },
			{ channel: 'a', payload: JSON.stringify({ n: 3 }) }
		])
		expect(transport.published()).toEqual([
			{ channel: 'a', event: { n: 2 } },
			{ channel: 'a', event: { n: 3 } }
		])
	})
})

describe('pub/sub access', () => {
	test('createPubSub needs an authFn, which receives the context', async () => {
		const { factory, bus } = setup()
		expect(() =>
			// @ts-expect-error who may subscribe must be said
			factory.createPubSub({
				name: 'open.bus',
				channel: 'open',
				inputSchema: z.object({}),
				eventSchema
			})
		).toThrow('needs an authFn')
		const refused = await call(
			bus.subscribe,
			{ docId: 'a' },
			{ context: { userId: 'other' } }
		)
		await expect(refused.next()).rejects.toThrow('You do not have access')
	})

	test('a scoped change bus treats its scope as the access decision', async () => {
		const { factory } = setup()
		const defineBus = defineScopedChangeBus(factory.createPubSub, {
			subscribe: (context) => context.userId ?? 'anonymous',
			publish: (event: { userId: string }) => event.userId
		})
		const bus = defineBus({
			name: 'user.changes',
			prefix: 'user',
			eventSchema: z.object({ userId: z.string() })
		})
		// Defining it would throw without an authFn; the route opens for any caller.
		const stream = await call(bus.subscribe, {}, { context: { userId: 'u1' } })
		await stream.return(undefined)
	})
})

describe('live runtime lifecycle', () => {
	test('maxStreamAgeMs ends a route stream cleanly', async () => {
		const { bus } = setup({ maxStreamAgeMs: 1 })
		const stream = await call(
			bus.subscribe,
			{ docId: 'a' },
			{ context: { userId: 'owner' } }
		)
		const received: unknown[] = []
		for await (const event of stream) received.push(event)
		expect(received).toEqual([])
	})

	test('a staggered drain closes every stream and resolves with the count', async () => {
		const { bus, factory } = setup()
		const streams = [
			await bus.listen({ docId: 'a' }),
			await bus.listen({ docId: 'b' })
		]
		const ended = streams.map(async (stream) => {
			for await (const _ of stream) {
				/* drained */
			}
		})
		await expect(factory.drainPubSubSubscribers({ overMs: 5 })).resolves.toBe(2)
		await Promise.all(ended)
		expect(factory.activePubSubSubscriberCount()).toBe(0)
	})

	test('the factory safePublish default turns a failed publish into a warning', async () => {
		const warnings: string[] = []
		const { bus } = setup(
			{ safePublish: true },
			{ ...quiet, warn: (message) => warnings.push(message) }
		)
		// @ts-expect-error an invalid event fails validation
		await expect(bus.publish({ docId: 'a' })).resolves.toBeUndefined()
		expect(warnings).toContain('pubsub.publish_failed')
	})

	test('memoryTransport ring buffer wraps past maxLogSize in order and tracks listener stats', async () => {
		const t = memoryTransport({ maxLogSize: 100 })
		const unsubA = await t.subscribe('a', () => {})
		const unsubB = await t.subscribe('b', () => {})
		expect(t.stats()).toEqual({
			channels: 2,
			listeners: 2,
			subscriberConnected: true
		})
		for (let i = 0; i < 250; i++) {
			await t.publish([
				{ channel: i % 2 === 0 ? 'a' : 'b', payload: JSON.stringify({ i }) }
			])
		}
		const all = t.published()
		expect(all).toHaveLength(100)
		expect(all[0]).toEqual({ channel: 'a', event: { i: 150 } })
		expect(all.at(-1)).toEqual({ channel: 'b', event: { i: 249 } })
		expect(t.published('a')).toHaveLength(50)
		t.clearPublished()
		expect(t.published()).toEqual([])
		await unsubA()
		await unsubB()
		expect(t.stats().listeners).toBe(0)
	})

	test('async event schemas validate once on valid payloads and reject invalid ones', async () => {
		const t = memoryTransport({ maxLogSize: 0 })
		const factory = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			pubsub: { transport: t }
		})
		let calls = 0
		const asyncEvent = z
			.object({ id: z.string(), ok: z.boolean() })
			.superRefine(async (val, ctx) => {
				calls++
				await Promise.resolve()
				if (!val.ok) {
					ctx.addIssue({ code: 'custom', message: 'not ok' })
				}
			})
		const bus = factory.createPubSub({
			name: 'async.events',
			authFn: true,
			channel: 'async:1',
			inputSchema: z.object({}),
			eventSchema: asyncEvent
		})
		const stream = await bus.listen({})
		await bus.publish({ id: '1', ok: true })
		const next = await stream.next()
		expect(next.value).toEqual({ id: '1', ok: true })
		// One validation on publish, one on ingress (never doubled by sync-then-async retry).
		expect(calls).toBe(2)
		await expect(bus.publish({ id: '2', ok: false })).rejects.toThrow('not ok')
		await stream.return(undefined)
		await factory.shutdown()
	})

	test('concurrent backlog subscribers coalesce broker reads and share parsed entries', async () => {
		const base = memoryTransport({ maxLogSize: 0 })
		let backlogReads = 0
		const transport = {
			...base,
			readBacklog: async (channel: string) => {
				backlogReads++
				return base.readBacklog(channel)
			}
		}
		let parseErrors = 0
		const factory = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			pubsub: {
				transport,
				onMetric: (m) => {
					if (m.type === 'parseError' && m.stage === 'replay') parseErrors++
				}
			}
		})
		let parses = 0
		const countedSchema = z.object({ n: z.number() }).transform((v) => {
			parses++
			return v
		})
		const bus = factory.createPubSub({
			name: 'coalesced.replay',
			authFn: true,
			channel: 'storm:1',
			useBacklog: true,
			backlogSize: 20,
			inputSchema: z.object({}),
			eventSchema: countedSchema
		})
		await bus.publishMany(Array.from({ length: 10 }, (_, n) => ({ n })))
		// Inject a malformed entry into the backlog to verify errors are not cached.
		await base.publish([{ channel: 'storm:1', payload: '{bad-json' }], {
			size: 20,
			ttlSeconds: 30
		})
		parses = 0
		const streams = await Promise.all(
			Array.from({ length: 8 }, () => bus.listen({}))
		)
		const received = await Promise.all(
			streams.map(async (s) => {
				const out: number[] = []
				for (let i = 0; i < 10; i++) out.push((await s.next()).value!.n)
				await s.return(undefined)
				return out
			})
		)
		expect(backlogReads).toBe(1)
		expect(parses).toBe(10)
		expect(parseErrors).toBe(8)
		for (const items of received) {
			expect(items).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
		}
		await factory.shutdown()
	})
})
