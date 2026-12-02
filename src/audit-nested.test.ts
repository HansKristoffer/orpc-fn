import { describe, expect, test } from 'bun:test'
import { call, os } from '@orpc/server'
import { z } from 'zod'
import { quiet } from '../tests/fixture.js'
import { type AuditEvent, createFn } from './index.js'

const base = os.$context<{ actorId?: string }>()

describe('nested call audit causation (Slice 2)', () => {
	test('propagates correlationId, depth, parentEventId, and rootEventId across nested audited and unaudited calls', async () => {
		const events: AuditEvent[] = []
		let requestSeq = 0

		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.actorId ? { id: context.actorId, type: 'user' } : undefined,
				// Even if resolveRequest generates a unique ID per call, nested calls MUST
				// keep the top-level caller's correlationId.
				resolveRequest: () => ({
					correlationId: `req-${++requestSeq}`
				})
			}
		})

		const leafAudited = fn({
			name: 'payment.refund',
			input: z.object({ amount: z.number() }),
			audit: true,
			handler: ({ input }) => ({ refunded: input.amount })
		})

		const middleUnaudited = fn({
			name: 'order.helper',
			input: z.object({ amount: z.number() }),
			handler: async ({ input, call: boundCall }) =>
				boundCall(leafAudited, { amount: input.amount })
		})

		const middleAudited = fn({
			name: 'order.ledger',
			input: z.object({ amount: z.number() }),
			audit: true,
			handler: async ({ input, call: boundCall }) =>
				boundCall(middleUnaudited, { amount: input.amount })
		})

		const rootAudited = fn({
			name: 'order.cancel',
			input: z.object({ amount: z.number() }),
			audit: true,
			handler: async ({ input, call: boundCall }) =>
				boundCall(middleAudited, { amount: input.amount })
		})

		await call(rootAudited, { amount: 50 }, { context: { actorId: 'u-1' } })

		// Events emit in settlement order (innermost first, outermost last).
		expect(events).toHaveLength(3)
		const leaf = events.find((e) => e.action === 'payment.refund')!
		const mid = events.find((e) => e.action === 'order.ledger')!
		const root = events.find((e) => e.action === 'order.cancel')!

		// Top-level root: depth 0, no parent/root links.
		expect(root.correlation.depth).toBe(0)
		expect(root.correlation.parentEventId).toBeUndefined()
		expect(root.correlation.rootEventId).toBeUndefined()
		expect(root.correlation.correlationId).toBe('req-1')

		// Direct audited child: depth 1, parent & root point to root.
		expect(mid.correlation.depth).toBe(1)
		expect(mid.correlation.correlationId).toBe(root.correlation.correlationId)
		expect(mid.correlation.parentEventId).toBe(root.eventId)
		expect(mid.correlation.rootEventId).toBe(root.eventId)

		// Audited grandchild behind an unaudited intermediate (order.helper at depth 2):
		// depth is 3, correlationId preserved, parentEventId skips the unaudited intermediate
		// and links to middleAudited, rootEventId links to rootAudited.
		expect(leaf.correlation.depth).toBe(3)
		expect(leaf.correlation.correlationId).toBe(root.correlation.correlationId)
		expect(leaf.correlation.parentEventId).toBe(mid.eventId)
		expect(leaf.correlation.rootEventId).toBe(root.eventId)
	})

	test('supports nested: skip at both route and factory levels while still auditing depth 0', async () => {
		const routeEvents: AuditEvent[] = []
		const routeFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					routeEvents.push(...batch)
				},
				onError: () => {},
				resolveActor: () => ({ id: 'u-1', type: 'user' })
			}
		})

		const skippedChild = routeFactory.fn({
			name: 'internal.step',
			audit: { nested: 'skip' },
			handler: () => 'step-done'
		})
		const parent = routeFactory.fn({
			name: 'outer.op',
			audit: true,
			handler: async ({ call: boundCall }) => boundCall(skippedChild)
		})

		// Nested call: skippedChild does not emit, outer.op does.
		await call(parent, undefined, { context: {} })
		expect(routeEvents.map((e) => e.action)).toEqual(['outer.op'])

		// Direct depth 0 call: skippedChild DOES emit.
		await call(skippedChild, undefined, { context: {} })
		expect(routeEvents.map((e) => e.action)).toEqual([
			'outer.op',
			'internal.step'
		])

		// Factory-level nested: 'skip' with per-route override back to 'emit'.
		const factoryEvents: AuditEvent[] = []
		const factorySkip = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					factoryEvents.push(...batch)
				},
				onError: () => {},
				resolveActor: () => ({ id: 'u-1', type: 'user' }),
				nested: 'skip'
			}
		})

		const defaultChild = factorySkip.fn({
			name: 'child.default',
			audit: true,
			handler: () => 'a'
		})
		const alwaysEmitChild = factorySkip.fn({
			name: 'child.emit',
			audit: { nested: 'emit' },
			handler: () => 'b'
		})
		const root = factorySkip.fn({
			name: 'root.op',
			audit: true,
			handler: async ({ call: boundCall }) => {
				await boundCall(defaultChild)
				await boundCall(alwaysEmitChild)
				return 'ok'
			}
		})

		await call(root, undefined, { context: {} })
		expect(factoryEvents.map((e) => e.action)).toEqual([
			'child.emit',
			'root.op'
		])
	})
})
