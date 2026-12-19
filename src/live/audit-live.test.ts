import { describe, expect, test } from 'bun:test'
import { call, eventIterator, ORPCError, os } from '@orpc/server'
import { z } from 'zod/v4'
import { quiet } from '../../tests/fixture.js'
import {
	type AuditEvent,
	createFn,
	type FnLogger,
	type RoutePolicyParams
} from '../index.js'
import { defineScopedChangeBus, fnLivePatch } from './index.js'
import { memoryTransport } from './memory.js'

type Ctx = { userId?: string; state?: { allowed: boolean }; orgId?: string }
const base = os.$context<Ctx>()

describe('live query, pub/sub, and stream auditing', () => {
	test('fnLive audits snapshots, inherits/overrides audit onto subscribe, isolates reruns, blocks closed open failures, skips early close, and audits mid-stream revocations', async () => {
		const events: AuditEvent[] = []
		const warnings: string[] = []
		const policySeen: Array<{
			name: string
			audit: RoutePolicyParams['audit']
		}> = []
		let sinkShouldThrow = false
		const transport = memoryTransport()

		const spyLogger: FnLogger = {
			debug() {},
			info() {},
			warn(msg) {
				warnings.push(msg)
			},
			error() {}
		}

		const { fnLive, readMeta, activePubSubSubscriberCount } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => spyLogger,
			guards: {
				canView: (_flag: true, { context }) => context.state?.allowed !== false
			},
			routePolicy: (route) => {
				policySeen.push({ name: route.name, audit: route.audit })
			},
			pubsub: { transport },
			audit: {
				sink: (batch) => {
					if (sinkShouldThrow) throw new Error('audit sink offline')
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		let version = 0
		const feed = fnLive({
			name: 'records.list',
			canView: true,
			input: z.object({ roomId: z.string() }),
			output: z.object({ v: z.number() }),
			audit: {
				action: 'records.read',
				target: ({ input }) => ({ type: 'room', id: input.roomId })
			},
			handler: ({ input, audit }) => {
				version++
				audit.target({ type: 'snapshot', id: `${input.roomId}:${version}` })
				return { v: version }
			},
			live: {
				eventSchema: z.object({ roomId: z.string() }),
				channel: ({ roomId }) => `room:${roomId}`
			}
		})

		const overridden = fnLive({
			name: 'metrics.list',
			input: z.object({ roomId: z.string() }),
			audit: true,
			handler: () => ({ n: 1 }),
			live: {
				eventSchema: z.object({ roomId: z.string() }),
				channel: ({ roomId }) => `metrics:${roomId}`,
				audit: {
					action: 'metrics.stream',
					onFailure: 'closed'
				}
			}
		})

		// Route policy & readMeta see both procedure and subscribe declarations.
		expect(policySeen).toEqual([
			{
				name: 'records.list',
				audit: { enabled: true, action: 'records.read' }
			},
			{
				name: 'records.list.live',
				audit: { enabled: true, action: 'records.read.live' }
			},
			{
				name: 'metrics.list',
				audit: { enabled: true, action: 'metrics.list' }
			},
			{
				name: 'metrics.list.live',
				audit: {
					enabled: true,
					action: 'metrics.stream',
					onFailure: 'closed'
				}
			}
		])
		expect(readMeta(feed.subscribe).audit).toEqual({
			enabled: true,
			action: 'records.read.live'
		})
		expect(readMeta(overridden.subscribe).audit).toEqual({
			enabled: true,
			action: 'metrics.stream',
			onFailure: 'closed'
		})

		// 1. Snapshot procedure emits regular audit event.
		await call(
			feed.procedure,
			{ roomId: 'r1' },
			{ context: { userId: 'u1', state: { allowed: true } } }
		)
		expect(events).toHaveLength(1)
		expect(events[0]!.action).toBe('records.read')
		expect(events[0]!.outcome).toBe('success')
		expect(events[0]!.route.stream).toBe(false)

		// 2. Live subscribe emits open event BEFORE yielding snapshot, isolates reruns,
		//    and emits distinct-ID revoked denial when mid-stream guard denies.
		const authState = { allowed: true }
		const iter = await call(
			feed.subscribe,
			{ roomId: 'r1' },
			{ context: { userId: 'u1', state: authState } }
		)
		const first = await iter.next()
		expect(first.done).toBe(false)
		expect(first.value).toEqual({ v: 2 })
		expect(events).toHaveLength(2)
		const openEvent = events[1]!
		expect(openEvent.action).toBe('records.read.live')
		expect(openEvent.outcome).toBe('success')
		expect(openEvent.route.stream).toBe(true)
		expect(openEvent.route.streamPhase).toBe('open')
		expect(openEvent.targets).toEqual([
			{ type: 'room', id: 'r1' },
			{ type: 'snapshot', id: 'r1:2' }
		])

		// Trigger a rerun while still allowed -> detached no-op recorder logs zero warnings
		// and does not emit duplicate open events.
		await feed.publish({ roomId: 'r1' })
		const second = await iter.next()
		expect(second.done).toBe(false)
		expect(second.value).toEqual({ v: 3 })
		expect(events).toHaveLength(2)
		expect(warnings).toEqual([])

		// Revoke access mid-stream -> guard fails -> emits distinct-ID 'denied' event with streamPhase: 'revoked'.
		authState.allowed = false
		await feed.publish({ roomId: 'r1' })
		await expect(iter.next()).rejects.toThrow('Guard "canView" denied')
		expect(events).toHaveLength(3)
		const revoked = events[2]!
		expect(revoked.outcome).toBe('denied')
		expect(revoked.reasonCode).toBe('FORBIDDEN')
		expect(revoked.route.streamPhase).toBe('revoked')
		expect(revoked.eventId).not.toBe(openEvent.eventId)
		expect(revoked.correlation.parentEventId).toBe(openEvent.eventId)
		expect(revoked.correlation.rootEventId).toBe(openEvent.eventId)

		// 3. onFailure: 'closed' blocks initial snapshot delivery and cleans up subscription.
		sinkShouldThrow = true
		const closedIter = await call(
			overridden.subscribe,
			{ roomId: 'r1' },
			{ context: { userId: 'u1' } }
		)
		await expect(closedIter.next()).rejects.toThrow('audit sink offline')
		expect(activePubSubSubscriberCount()).toBe(0)
		sinkShouldThrow = false

		// 4. Signal aborted while opening -> subscription.isClosed() returns true -> skips 'open' emission.
		const beforeCount = events.length
		const abort = new AbortController()
		const abortingLive = fnLive({
			name: 'records.aborting',
			input: z.object({ roomId: z.string() }),
			audit: true,
			handler: () => {
				abort.abort()
				return { ok: true }
			},
			live: {
				eventSchema: z.object({ roomId: z.string() }),
				channel: ({ roomId }) => `abort:${roomId}`
			}
		})
		const abortedIter = await call(
			abortingLive.subscribe,
			{ roomId: 'r1' },
			{ context: { userId: 'u1' }, signal: abort.signal }
		)
		const doneRes = await abortedIter.next()
		expect(doneRes.done).toBe(true)
		expect(events).toHaveLength(beforeCount)
	})

	test('fnLivePatch mode audits open and mid-stream reauthorize revocation identically', async () => {
		const events: AuditEvent[] = []
		const transport = memoryTransport()
		const { fnLive } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			pubsub: { transport },
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		const authState = { allowed: true }
		const patched = fnLive({
			name: 'board.state',
			input: z.object({ id: z.string() }),
			output: z.object({ items: z.array(z.string()) }),
			audit: true,
			handler: () => ({ items: ['a'] }),
			live: {
				eventSchema: z.object({ id: z.string(), add: z.string() }),
				channel: ({ id }) => `board:${id}`,
				stateSchema: z.object({ items: z.array(z.string()) }),
				emitSchema: z.object({ patch: z.string() }),
				reauthorize: ({ context }) => context.state?.allowed !== false,
				transformerFn: ({ event, previous }) =>
					fnLivePatch(
						{ items: [...previous.items, event.add] },
						{ patch: event.add }
					)
			}
		})

		const iter = await call(
			patched.subscribe,
			{ id: 'b1' },
			{ context: { userId: 'u1', state: authState } }
		)
		expect((await iter.next()).value).toEqual({ items: ['a'] })
		expect(events).toHaveLength(1)
		expect(events[0]!.route.streamPhase).toBe('open')

		await patched.publish({ id: 'b1', add: 'b' })
		expect((await iter.next()).value).toEqual({ patch: 'b' })
		expect(events).toHaveLength(1)

		authState.allowed = false
		await patched.publish({ id: 'b1', add: 'c' })
		await expect(iter.next()).rejects.toThrow()
		expect(events).toHaveLength(2)
		expect(events[1]!.outcome).toBe('denied')
		expect(events[1]!.route.streamPhase).toBe('revoked')
		expect(events[1]!.correlation.parentEventId).toBe(events[0]!.eventId)
	})

	test('createPubSub and defineScopedChangeBus audit idle open immediately, close on closed-mode failure, and audit authFn denials', async () => {
		const events: AuditEvent[] = []
		let sinkFail = false
		let openNotified!: () => void
		const openEventArrived = new Promise<void>((resolve) => {
			openNotified = resolve
		})
		const transport = memoryTransport()

		const { createPubSub, activePubSubSubscriberCount } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			pubsub: { transport },
			audit: {
				sink: (batch) => {
					if (sinkFail) throw new Error('sink blocked')
					events.push(...batch)
					if (batch.some((e) => e.route.streamPhase === 'open')) openNotified()
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		const idleBus = createPubSub({
			name: 'alerts.stream',
			channel: 'alerts',
			inputSchema: z.object({}),
			eventSchema: z.object({ msg: z.string() }),
			authFn: ({ context }) => context.state?.allowed !== false,
			audit: true
		})

		// 1. Idle channel with ZERO published messages: `next()` parks waiting for messages,
		//    yet the 'open' audit event fires immediately right after channel.open succeeds!
		const abort = new AbortController()
		const iter = await call(
			idleBus.subscribe,
			{},
			{
				context: { userId: 'u-idle', state: { allowed: true } },
				signal: abort.signal
			}
		)
		const parkedNext = iter.next()
		await openEventArrived
		expect(events).toHaveLength(1)
		expect(events[0]!.action).toBe('alerts.stream')
		expect(events[0]!.outcome).toBe('success')
		expect(events[0]!.route.streamPhase).toBe('open')
		abort.abort()
		await parkedNext

		// 2. authFn returning false -> emits 'denied' audit event.
		const deniedIter = await call(
			idleBus.subscribe,
			{},
			{ context: { userId: 'u-denied', state: { allowed: false } } }
		)
		await expect(deniedIter.next()).rejects.toThrow(
			'You do not have access to this subscription'
		)
		expect(events).toHaveLength(2)
		expect(events[1]!.outcome).toBe('denied')
		expect(events[1]!.reasonCode).toBe('FORBIDDEN')

		// 3. Closed-mode open failure closes the acquired pub/sub subscription (no leak).
		const defineChangeBus = defineScopedChangeBus(createPubSub, {
			subscribe: (context) => {
				if (!context.orgId) throw new ORPCError('FORBIDDEN')
				return context.orgId
			},
			publish: (event: { orgId: string }) => event.orgId
		})
		const scopedBus = defineChangeBus({
			name: 'org.changes',
			prefix: 'org:change',
			eventSchema: z.object({ orgId: z.string(), kind: z.string() }),
			audit: { onFailure: 'closed' }
		})

		sinkFail = true
		const closedIter = await call(
			scopedBus.subscribe,
			{},
			{ context: { userId: 'u1', orgId: 'org-1' } }
		)
		await expect(closedIter.next()).rejects.toThrow('sink blocked')
		expect(activePubSubSubscriberCount()).toBe(0)
		sinkFail = false

		// 4. Signal aborts during authFn -> channel.open returns already-closed sub -> skips open emission.
		const countBefore = events.length
		const midAbort = new AbortController()
		const abortingBus = createPubSub({
			name: 'aborting.bus',
			channel: 'aborting',
			inputSchema: z.object({}),
			eventSchema: z.object({ n: z.number() }),
			authFn: () => {
				midAbort.abort()
				return true
			},
			audit: true
		})
		const earlyClosedIter = await call(
			abortingBus.subscribe,
			{},
			{
				context: { userId: 'u1' },
				signal: midAbort.signal
			}
		)
		expect((await earlyClosedIter.next()).done).toBe(true)
		expect(events).toHaveLength(countBefore)
	})

	test('plain stream: true and eventIterator routes audit open before first chunk, skip early return(), and audit mid-stream errors', async () => {
		const events: AuditEvent[] = []
		let sinkFail = false

		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					if (sinkFail) throw new Error('audit write failed')
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		const plainStream = fn({
			name: 'export.rows',
			stream: true,
			audit: { onFailure: 'closed' },
			handler: async function* () {
				yield { row: 1 }
				throw new Error('disk read error')
			}
		})

		const schemaStream = fn({
			name: 'export.events',
			output: eventIterator(z.object({ n: z.number() })),
			audit: true,
			handler: async function* () {
				yield { n: 10 }
				yield { n: 20 }
			}
		})

		// 1. Plain stream: open audited before first yield, then mid-stream error emits fresh-ID 'error'.
		const iter = await call(plainStream, undefined, {
			context: { userId: 'u1' }
		})
		expect((await iter.next()).value).toEqual({ row: 1 })
		expect(events).toHaveLength(1)
		expect(events[0]!.outcome).toBe('success')
		expect(events[0]!.route.streamPhase).toBe('open')

		await expect(iter.next()).rejects.toThrow('disk read error')
		expect(events).toHaveLength(2)
		expect(events[1]!.outcome).toBe('failed')
		expect(events[1]!.route.streamPhase).toBe('error')
		expect(events[1]!.eventId).not.toBe(events[0]!.eventId)
		expect(events[1]!.correlation.parentEventId).toBe(events[0]!.eventId)

		// 2. Closed-mode open failure blocks first chunk delivery.
		sinkFail = true
		const blocked = await call(plainStream, undefined, {
			context: { userId: 'u1' }
		})
		await expect(blocked.next()).rejects.toThrow('audit write failed')
		sinkFail = false

		// 3. Early return() before first next() emits nothing.
		const countBefore = events.length
		const cancelled = await call(schemaStream, undefined, {
			context: { userId: 'u1' }
		})
		await cancelled.return(undefined)
		expect(events).toHaveLength(countBefore)

		// 4. eventIterator-inferred stream audits open cleanly.
		const evIter = await call(schemaStream, undefined, {
			context: { userId: 'u1' }
		})
		expect((await evIter.next()).value).toEqual({ n: 10 })
		expect((await evIter.next()).value).toEqual({ n: 20 })
		expect((await evIter.next()).done).toBe(true)
		expect(events).toHaveLength(countBefore + 1)
		expect(events.at(-1)!.action).toBe('export.events')
		expect(events.at(-1)!.route.stream).toBe(true)
		expect(events.at(-1)!.route.streamPhase).toBe('open')
	})
})

test('required permission resolution covers patch updates, subscriptions, scoped buses and plain streams', async () => {
	const transport = memoryTransport()
	const events: AuditEvent[] = []
	const factory = createFn({
		procedures: { staff: os },
		default: 'staff',
		logger: () => quiet,
		guards: { permission: (id: string) => id === 'a' },
		requiredGuardValues: ['permission'],
		audit: {
			sink: (batch) => {
				events.push(...batch)
			},
			onError: () => {},
			resolveActor: () => ({ id: 'actor', type: 'user' })
		},
		pubsub: { transport }
	})
	let granted = true
	const guarded = {
		audit: true,
		guardResolvers: {
			permission: async () => (granted ? 'a' : (undefined as never))
		}
	} as const
	const input = z.object({})
	const feed = factory.fnLive({
		...guarded,
		name: 'board',
		input,
		output: z.number(),
		handler: () => 1,
		live: {
			eventSchema: input,
			channel: 'board',
			stateSchema: z.number(),
			emitSchema: z.string(),
			transformerFn: () => fnLivePatch(2, 'update')
		}
	})
	const stream = await call(feed.subscribe, {})
	expect((await stream.next()).value).toBe(1)
	granted = false
	await feed.publish({})
	await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
	expect(events.at(-1)?.route.streamPhase).toBe('revoked')
	expect(transport.listenerCount('board')).toBe(0)
	const scoped = defineScopedChangeBus(factory.createPubSub, {
		subscribe: () => 'a',
		publish: () => 'a'
	})
	const bus = scoped({
		...guarded,
		name: 'changes',
		prefix: 'changes',
		eventSchema: input
	})
	const raw = factory.createPubSub({
		...guarded,
		name: 'raw',
		inputSchema: input,
		eventSchema: input,
		channel: 'raw',
		authFn: true
	})
	const plain = factory.fn({
		...guarded,
		name: 'plain',
		stream: true,
		input,
		handler: async function* () {
			yield 1
		}
	})
	await expect(call(plain, {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
	for (const route of [raw.subscribe, bus.subscribe]) {
		await expect(call(route, {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
	}
	expect(transport.stats().listeners).toBe(0)
	await factory.shutdown()
})
