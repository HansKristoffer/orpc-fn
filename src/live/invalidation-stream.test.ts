import { describe, expect, expectTypeOf, test } from 'bun:test'
import { ORPCError } from '@orpc/server'
import { z } from 'zod'
import {
	activePubSubSubscriberCount,
	createPubSub,
	disconnectPubSubSubscribers,
	fn,
	transport,
	user
} from '../../tests/fixture.js'
import { invalidationStream } from './invalidation-stream.js'
import { defineScopedChangeBus } from './scoped-change-bus.js'

// A streaming route whose events the test pushes; `closed` settles when the
// source generator finishes (aborted, returned or failed).
function source<T>(name: string) {
	const pending: Array<IteratorResult<T> | { error: unknown }> = []
	let wake: (() => void) | undefined
	let markClosed: () => void = () => {}
	const closed = new Promise<void>((resolve) => {
		markClosed = resolve
	})
	const put = (item: IteratorResult<T> | { error: unknown }) => {
		pending.push(item)
		wake?.()
	}
	const procedure = fn({
		name,
		procedure: 'public',
		stream: true,
		input: z.object({}),
		handler: async function* ({ signal }) {
			try {
				while (!signal?.aborted) {
					const item = pending.shift()
					if (!item) {
						await new Promise<void>((resolve) => {
							wake = resolve
							signal?.addEventListener('abort', () => resolve(), { once: true })
						})
						continue
					}
					if ('error' in item) throw item.error
					if (item.done) return
					yield item.value
				}
			} finally {
				markClosed()
			}
		}
	})
	return {
		procedure,
		push: (value: T) => put({ done: false, value }),
		end: () => put({ done: true, value: undefined }),
		fail: (error: unknown) => put({ error }),
		closed
	}
}

describe('invalidationStream', () => {
	test('tags each event with its domain and forwards mapped fields', async () => {
		const deals = source<{ kind: 'won' | 'lost'; dealId: string }>('test.deals')
		const items = source<{ id: string }>('test.items')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure, workItem: items.procedure },
			events: {
				deal: (event) =>
					event.kind === 'won' ? { dealId: event.dealId } : undefined
			}
		})
		expectTypeOf<
			Extract<
				Awaited<ReturnType<typeof stream.next>>['value'],
				{ domain: 'deal' }
			>
		>().toEqualTypeOf<{ domain: 'deal' } & { dealId?: string }>()

		deals.push({ kind: 'won', dealId: 'd1' })
		expect((await stream.next()).value).toEqual({
			domain: 'deal',
			dealId: 'd1'
		})
		items.push({ id: 'i1' })
		expect((await stream.next()).value).toEqual({ domain: 'workItem' })
		deals.push({ kind: 'lost', dealId: 'd2' })
		expect((await stream.next()).value).toEqual({ domain: 'deal' })

		await stream.return(undefined)
		await Promise.all([deals.closed, items.closed])
	})

	test('equal events collapse while the consumer is busy', async () => {
		const deals = source<{ id: string }>('test.dealsBurst')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure }
		})
		deals.push({ id: '1' })
		expect((await stream.next()).value).toEqual({ domain: 'deal' })
		deals.push({ id: '2' })
		deals.push({ id: '3' })
		deals.end()
		// The source closes only after the stream has read all three.
		await deals.closed
		// The two queued invalidations are one; then the ended source ends the stream.
		expect((await stream.next()).value).toEqual({ domain: 'deal' })
		expect((await stream.next()).done).toBe(true)
	})

	test('one source ending ends the stream and closes the others', async () => {
		const deals = source<{ id: string }>('test.dealsEnd')
		const items = source<{ id: string }>('test.itemsEnd')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure, workItem: items.procedure }
		})
		deals.end()
		expect((await stream.next()).done).toBe(true)
		await items.closed
	})

	test('one source failing fails the stream and closes the others', async () => {
		const deals = source<{ id: string }>('test.dealsFail')
		const items = source<{ id: string }>('test.itemsFail')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure, workItem: items.procedure }
		})
		deals.fail(new Error('broker gone'))
		await expect(stream.next()).rejects.toThrow('broker gone')
		await items.closed
	})

	test('aborting the caller signal ends the stream', async () => {
		const abort = new AbortController()
		const deals = source<{ id: string }>('test.dealsAbort')
		const stream = invalidationStream({
			context: {},
			signal: abort.signal,
			sources: { deal: deals.procedure }
		})
		deals.push({ id: '1' })
		await stream.next()
		const next = stream.next()
		abort.abort()
		expect((await next).done).toBe(true)
		await deals.closed
	})

	test('supports BigInt in mapped events, bounds maxQueueSize, and ends immediately on empty sources', async () => {
		const empty = invalidationStream({ context: {}, sources: {} })
		expect((await empty.next()).done).toBe(true)

		const deals = source<{ id: bigint }>('test.dealsBigInt')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure },
			events: { deal: (event) => ({ id: event.id }) },
			maxQueueSize: 2
		})
		deals.push({ id: 1n })
		expect((await stream.next()).value).toEqual({ domain: 'deal', id: 1n })
		deals.push({ id: 2n })
		deals.push({ id: 3n })
		deals.push({ id: 4n })
		deals.end()
		await deals.closed
		// maxQueueSize: 2 drops 2n and keeps 3n, 4n.
		expect((await stream.next()).value).toEqual({ domain: 'deal', id: 3n })
		expect((await stream.next()).value).toEqual({ domain: 'deal', id: 4n })
		expect((await stream.next()).done).toBe(true)
	})

	test('validates skipForbidden at runtime', async () => {
		const deals = source<{ id: string }>('test.dealsBadOption')
		const stream = invalidationStream({
			context: {},
			sources: { deal: deals.procedure },
			// @ts-expect-error boolean option
			skipForbidden: 'yes'
		})
		await expect(stream.next()).rejects.toThrow(
			'orpc-fn: skipForbidden must be a boolean'
		)
	})

	describe('skipForbidden', () => {
		const orgEvent = z.object({ organizationId: z.string(), id: z.string() })
		const defineChangeBus = defineScopedChangeBus(createPubSub, {
			subscribe: (context) => {
				if (!context.user) throw new ORPCError('UNAUTHORIZED')
				return `org-${context.user.id}`
			},
			publish: (event: { organizationId: string }) => event.organizationId
		})

		const allowedBus = defineChangeBus({
			name: 'invalidation.allowed',
			prefix: 'inv:allowed',
			eventSchema: orgEvent
		})
		const permissionBus = defineChangeBus({
			name: 'invalidation.permission',
			prefix: 'inv:permission',
			permission: { billing: ['read'] },
			eventSchema: orgEvent
		})
		const featureBus = defineChangeBus({
			name: 'invalidation.feature',
			prefix: 'inv:feature',
			neededFeatureFlags: ['beta'],
			eventSchema: orgEvent
		})
		const authFnBus = defineChangeBus({
			name: 'invalidation.authFn',
			prefix: 'inv:authFn',
			authFn: () => false,
			eventSchema: orgEvent
		})

		const memberWithoutExtras = () =>
			user({
				id: 'u1',
				featureFlags: [],
				canPermission: () => {
					throw new ORPCError('FORBIDDEN', { message: 'Missing billing:read' })
				}
			})

		test('fails fast on FORBIDDEN by default', async () => {
			const beforeCount = activePubSubSubscriberCount()
			const stream = invalidationStream({
				context: { user: memberWithoutExtras() },
				sources: {
					allowed: allowedBus.subscribe,
					billing: permissionBus.subscribe
				}
			})
			await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
			expect(activePubSubSubscriberCount()).toBe(beforeCount)
			expect(transport.listenerCount('inv:allowed:org-u1')).toBe(0)
		})

		test('skips FORBIDDEN sources from guards and authFn while streaming authorized buses', async () => {
			const beforeCount = activePubSubSubscriberCount()
			const member = memberWithoutExtras()
			const stream = invalidationStream({
				context: { user: member },
				sources: {
					allowed: allowedBus.subscribe,
					billing: permissionBus.subscribe,
					feature: featureBus.subscribe,
					authDenied: authFnBus.subscribe
				},
				events: {
					allowed: (event) => ({ id: event.id })
				},
				skipForbidden: true
			})

			const pending = stream.next()
			// Wait until the authorized bus has subscribed on the transport.
			while (transport.listenerCount('inv:allowed:org-u1') === 0)
				await Promise.resolve()

			expect(activePubSubSubscriberCount()).toBe(beforeCount + 1)
			expect(transport.listenerCount('inv:permission:org-u1')).toBe(0)
			expect(transport.listenerCount('inv:feature:org-u1')).toBe(0)
			expect(transport.listenerCount('inv:authFn:org-u1')).toBe(0)

			await allowedBus.publish({ organizationId: 'org-u1', id: 'a1' })
			expect((await pending).value).toEqual({ domain: 'allowed', id: 'a1' })

			await stream.return(undefined)
			expect(activePubSubSubscriberCount()).toBe(beforeCount)
			expect(transport.listenerCount('inv:allowed:org-u1')).toBe(0)
		})

		test('ends cleanly when every source is FORBIDDEN', async () => {
			const beforeCount = activePubSubSubscriberCount()
			const stream = invalidationStream({
				context: { user: memberWithoutExtras() },
				sources: {
					billing: permissionBus.subscribe,
					feature: featureBus.subscribe,
					authDenied: authFnBus.subscribe
				},
				skipForbidden: true
			})
			expect((await stream.next()).done).toBe(true)
			expect(activePubSubSubscriberCount()).toBe(beforeCount)
		})

		test('fails fast on UNAUTHORIZED, unexpected errors, and non-ORPC errors even with skipForbidden', async () => {
			const beforeCount = activePubSubSubscriberCount()
			const publicBus = createPubSub({
				name: 'invalidation.public',
				procedure: 'public',
				channel: 'inv:public',
				authFn: true,
				inputSchema: z.object({}),
				eventSchema: z.object({ id: z.string() })
			})
			const unauthorized = invalidationStream({
				context: {},
				sources: {
					pub: publicBus.subscribe,
					allowed: allowedBus.subscribe
				},
				skipForbidden: true
			})
			await expect(unauthorized.next()).rejects.toMatchObject({
				code: 'UNAUTHORIZED'
			})
			expect(activePubSubSubscriberCount()).toBe(beforeCount)
			expect(transport.listenerCount('inv:public')).toBe(0)

			const other = source<{ id: string }>('test.skipInternalOther')
			const broken = source<{ id: string }>('test.skipInternalBroken')
			const internal = invalidationStream({
				context: {},
				sources: { other: other.procedure, broken: broken.procedure },
				skipForbidden: true
			})
			other.push({ id: 'ready' })
			expect((await internal.next()).value).toEqual({ domain: 'other' })
			broken.fail(new ORPCError('INTERNAL_SERVER_ERROR', { message: 'boom' }))
			await expect(internal.next()).rejects.toMatchObject({
				code: 'INTERNAL_SERVER_ERROR'
			})
			await other.closed

			const plainOther = source<{ id: string }>('test.skipPlainOther')
			const plainBroken = source<{ id: string }>('test.skipPlainBroken')
			const plainForbidden = Object.assign(new Error('not orpc'), {
				code: 'FORBIDDEN'
			})
			const plainStream = invalidationStream({
				context: {},
				sources: {
					other: plainOther.procedure,
					broken: plainBroken.procedure
				},
				skipForbidden: true
			})
			plainOther.push({ id: 'ready' })
			expect((await plainStream.next()).value).toEqual({ domain: 'other' })
			plainBroken.fail(plainForbidden)
			await expect(plainStream.next()).rejects.toThrow('not orpc')
			await plainOther.closed
		})

		test('skips a source revoked mid-stream with FORBIDDEN while other sources keep running', async () => {
			const deals = source<{ id: string }>('test.midstreamDeals')
			const items = source<{ id: string }>('test.midstreamItems')
			const stream = invalidationStream({
				context: {},
				sources: { deal: deals.procedure, workItem: items.procedure },
				skipForbidden: true
			})
			deals.push({ id: 'd1' })
			expect((await stream.next()).value).toEqual({ domain: 'deal' })

			deals.fail(new ORPCError('FORBIDDEN', { message: 'revoked' }))
			await deals.closed

			items.push({ id: 'i1' })
			expect((await stream.next()).value).toEqual({ domain: 'workItem' })

			items.end()
			expect((await stream.next()).done).toBe(true)
			await items.closed
		})

		test('disconnectPubSubSubscribers terminates matching user invalidationStreams without affecting others', async () => {
			const u1 = user({ id: 'u-disconnect-1' })
			const u2 = user({ id: 'u-disconnect-2' })
			const stream1 = invalidationStream({
				context: { user: u1 },
				sources: { allowed: allowedBus.subscribe }
			})
			const stream2 = invalidationStream({
				context: { user: u2 },
				sources: { allowed: allowedBus.subscribe }
			})
			const pending1 = stream1.next()
			const pending2 = stream2.next()
			while (
				transport.listenerCount('inv:allowed:org-u-disconnect-1') === 0 ||
				transport.listenerCount('inv:allowed:org-u-disconnect-2') === 0
			)
				await Promise.resolve()

			expect(
				disconnectPubSubSubscribers(
					({ context }) => context.user?.id === 'u-disconnect-1'
				)
			).toBe(1)
			expect((await pending1).done).toBe(true)
			expect(transport.listenerCount('inv:allowed:org-u-disconnect-1')).toBe(0)

			await allowedBus.publish({
				organizationId: 'org-u-disconnect-2',
				id: 'still-alive'
			})
			expect((await pending2).value).toEqual({ domain: 'allowed' })
			await stream2.return(undefined)
			expect(transport.listenerCount('inv:allowed:org-u-disconnect-2')).toBe(0)
		})
	})
})
