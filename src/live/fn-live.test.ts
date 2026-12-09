import { describe, expect, expectTypeOf, test } from 'bun:test'
import type {
	InferRouterInputs as ORPCInferRouterInputs,
	InferRouterOutputs as ORPCInferRouterOutputs
} from '@orpc/server'
import { z } from 'zod'
import { call, ORPCError } from '@orpc/server'
import {
	activePubSubSubscriberCount,
	createRouter,
	disconnectPubSubSubscribers,
	fnLive,
	transport,
	user
} from '../../tests/fixture.js'
import { fnLivePatch } from './fn-live.js'

type AsyncIterableItem<T> = T extends AsyncIterable<infer U> ? U : never

const eventSchema = z.object({
	organizationId: z.string(),
	itemId: z.string(),
	kind: z.enum(['created', 'updated'])
})

const liveList = fnLive({
	name: 'test.liveList',
	method: 'GET',
	procedure: 'public',
	input: z.object({
		organizationId: z.string(),
		search: z.string().optional()
	}),
	handler: async ({ input }) => ({
		items: [{ id: input.organizationId, name: input.search ?? 'all' }],
		totalItems: 1
	}),
	live: {
		eventSchema,
		channel: ({ organizationId }) => `test.liveList:org:${organizationId}`
	}
})

const liveWithTransformer = fnLive({
	name: 'test.liveTransformer',
	method: 'GET',
	procedure: 'public',
	input: z.object({
		organizationId: z.string()
	}),
	output: z.object({
		items: z.array(z.object({ id: z.string() })),
		totalItems: z.number()
	}),
	handler: async () => ({
		items: [],
		totalItems: 0
	}),
	live: {
		eventSchema,
		channel: 'test.liveTransformer',
		stateSchema: z.object({
			items: z.array(z.object({ id: z.string() })),
			totalItems: z.number()
		}),
		coalesceMs: 25,
		shouldUpdate: ({ input, event }) =>
			input.organizationId === event.organizationId,
		transformerFn: ({ previous, event }) => {
			if (event.kind === 'updated') return undefined
			return {
				items: [...(previous?.items ?? []), { id: event.itemId }],
				totalItems: (previous?.totalItems ?? 0) + 1
			}
		}
	}
})

const liveRouter = createRouter({
	list: liveList.procedure,
	subscribeList: liveList.subscribe,
	listWithTransformer: liveWithTransformer.procedure,
	subscribeWithTransformer: liveWithTransformer.subscribe
})

describe('fnLive inference', () => {
	type Inputs = ORPCInferRouterInputs<typeof liveRouter>
	type Outputs = ORPCInferRouterOutputs<typeof liveRouter>

	test('procedure and subscribe use the same input', () => {
		expectTypeOf<Inputs['list']>().toEqualTypeOf<{
			organizationId: string
			search?: string | undefined
		}>()
		expectTypeOf<Inputs['subscribeList']>().toEqualTypeOf<Inputs['list']>()
	})

	test('subscribe yields the same output shape as procedure', () => {
		expectTypeOf<AsyncIterableItem<Outputs['subscribeList']>>().toEqualTypeOf<
			Outputs['list']
		>()
		expectTypeOf<Outputs['list']>().toEqualTypeOf<{
			items: { id: string; name: string }[]
			totalItems: number
		}>()
	})

	test('publish accepts raw event schema only', () => {
		type PublishEvent = Parameters<typeof liveList.publish>[0]
		expectTypeOf<PublishEvent>().toEqualTypeOf<{
			organizationId: string
			itemId: string
			kind: 'created' | 'updated'
		}>()

		const badEvent: PublishEvent = {
			organizationId: 'org_1',
			itemId: 'item_1',
			// @ts-expect-error kind must come from the raw event schema
			kind: 'x'
		}
		void badEvent
	})

	test('channel function derives channel names', () => {
		expect(
			liveList.getPublishChannelName({
				organizationId: 'org_1'
			} as never)
		).toBe('test.liveList:org:org_1')
	})
})

describe('fnLive runtime (memory transport)', () => {
	const live = fnLive({
		name: 'test.liveCounter',
		procedure: 'public',
		input: z.object({ organizationId: z.string() }),
		handler: async ({ input }) => ({
			organizationId: input.organizationId,
			count: 0
		}),
		live: {
			eventSchema,
			channel: ({ organizationId }) => `counter:${organizationId}`,
			stateSchema: z.object({ organizationId: z.string(), count: z.number() }),
			emitSchema: z.object({ bumped: z.string() }),
			shouldUpdate: ({ input, event }) =>
				input.organizationId === event.organizationId,
			transformerFn: ({ previous, event }) =>
				event.kind === 'updated' && previous
					? fnLivePatch(
							{ ...previous, count: previous.count + 1 },
							{ bumped: event.itemId }
						)
					: undefined
		}
	})

	test('streams the snapshot, then folds published events', async () => {
		const abort = new AbortController()
		const stream = await call(
			live.subscribe,
			{ organizationId: 'org_1' },
			{ context: {}, signal: abort.signal }
		)
		expect((await stream.next()).value).toEqual({
			organizationId: 'org_1',
			count: 0
		})
		const next = stream.next()
		await Bun.sleep(5)
		await live.publish({
			organizationId: 'org_1',
			itemId: 'a',
			kind: 'updated'
		})
		expect((await next).value).toEqual({ bumped: 'a' })
		abort.abort()
		await stream.return(undefined)
		expect(transport.listenerCount('counter:org_1')).toBe(0)
	})

	test('safePublish keeps a failed publish out of the publishing route', async () => {
		const safe = fnLive({
			name: 'test.liveSafe',
			procedure: 'public',
			input: z.object({}),
			handler: () => 0,
			live: { eventSchema, channel: 'safe', safePublish: true }
		})
		const invalid = {} as Parameters<typeof safe.publish>[0]
		await expect(safe.publish(invalid)).resolves.toBeUndefined()
		await expect(live.publish(invalid)).rejects.toThrow()
	})

	test('a rerun that changes nothing sends nothing', async () => {
		let version = 0
		let runs = 0
		let reran = () => {}
		const firstRerun = new Promise<void>((resolve) => {
			reran = resolve
		})
		const rerunning = fnLive({
			name: 'test.liveRerun',
			procedure: 'public',
			input: z.object({}),
			handler: () => {
				if (++runs === 2) reran()
				return { version }
			},
			live: { eventSchema, channel: 'rerun' }
		})
		const stream = await call(rerunning.subscribe, {}, { context: {} })
		expect((await stream.next()).value).toEqual({ version: 0 })
		const next = stream.next()
		const event = { organizationId: 'o', itemId: 'i', kind: 'updated' } as const
		await rerunning.publish(event)
		await firstRerun
		version = 1
		await rerunning.publish(event)
		expect((await next).value).toEqual({ version: 1 })
		await stream.return(undefined)
	})

	test('a failing initial snapshot releases the subscription', async () => {
		const failing = fnLive({
			name: 'test.liveFailing',
			procedure: 'public',
			input: z.object({ id: z.string() }),
			handler: async () => {
				throw new ORPCError('NOT_FOUND')
			},
			live: { eventSchema, channel: 'failing' }
		})
		const stream = await call(failing.subscribe, { id: 'x' }, { context: {} })
		await expect(stream.next()).rejects.toThrow(ORPCError)
		await Bun.sleep(5)
		expect(transport.listenerCount('failing')).toBe(0)
	})

	test('coalesced applyBatch short-circuits shouldUpdate on the first matching event', async () => {
		let checks = 0
		let value = 0
		const shortCircuit = fnLive({
			name: 'test.liveShortCircuit',
			procedure: 'public',
			input: z.object({}),
			handler: () => ({ value }),
			live: {
				eventSchema,
				channel: 'short-circuit',
				coalesceMs: 15,
				shouldUpdate: () => {
					checks++
					return true
				}
			}
		})
		const stream = await call(shortCircuit.subscribe, {}, { context: {} })
		expect((await stream.next()).value).toEqual({ value: 0 })
		const next = stream.next()
		value = 1
		await Promise.all(
			Array.from({ length: 5 }, (_, i) =>
				shortCircuit.publish({
					organizationId: 'o',
					itemId: String(i),
					kind: 'updated'
				})
			)
		)
		expect((await next).value).toEqual({ value: 1 })
		expect(checks).toBe(1)
		await stream.return(undefined)
	})

	test('reruns run middleware, input parsing and extras once, guards before every update, and validate output', async () => {
		const { os } = await import('@orpc/server')
		const { createFn } = await import('../index.js')
		const { memoryTransport } = await import('./memory.js')
		const { quiet } = await import('../../tests/fixture.js')

		let middlewareRuns = 0
		let inputParses = 0
		let guardRuns = 0
		let extrasRuns = 0
		let version = 1

		const factory = createFn({
			procedures: {
				public: os.use(({ next }) => {
					middlewareRuns++
					return next({ context: { middlewareRuns } })
				})
			},
			default: 'public',
			logger: () => quiet,
			extras: () => {
				extrasRuns++
				return { tag: 'v' }
			},
			guards: {
				allow: () => {
					guardRuns++
					return true
				}
			},
			pubsub: { transport: memoryTransport() }
		})

		const live = factory.fnLive({
			name: 'test.oncePipeline',
			allow: true,
			input: z.object({
				n: z.string().transform((s) => {
					inputParses++
					return Number(s)
				})
			}),
			output: z.string().transform((s) => s.toUpperCase()),
			handler: ({ input, tag }) => `${tag}${input.n}:${version}`,
			live: { eventSchema: z.object({}), channel: 'once-pipeline' }
		})

		const stream = await call(live.subscribe, { n: '7' })
		expect((await stream.next()).value).toBe('V7:1')
		const next = stream.next()
		version = 2
		await live.publish({})
		expect((await next).value).toBe('V7:2')
		// Guards ran when the stream opened, and again before the update.
		expect([middlewareRuns, inputParses, guardRuns, extrasRuns]).toEqual([
			1, 1, 2, 1
		])
		await stream.return(undefined)
		await factory.shutdown()
	})
})

describe('live updates repeat the route guards', () => {
	const event = { organizationId: 'o', itemId: 'i', kind: 'updated' } as const
	const Count = z.object({ count: z.number() })
	const route = {
		name: 'test.guarded',
		procedure: 'protected' as const,
		neededFeatureFlags: ['live'],
		input: z.object({}),
		output: Count,
		handler: () => ({ count: 0 })
	}
	const fold = {
		stateSchema: Count,
		transformerFn: ({ previous }: { previous: { count: number } }) => ({
			count: previous.count + 1
		})
	}
	const open = async (subscribe: Parameters<typeof call>[0]) => {
		const member = user({ featureFlags: ['live'] })
		const stream = (await call(
			subscribe,
			{},
			{
				context: { user: member }
			}
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 0 })
		return { member, stream }
	}

	test('a flag removed mid-stream ends a rerun stream with the guard error', async () => {
		const live = fnLive({
			...route,
			live: { eventSchema, channel: 'guarded:rerun' }
		})
		const { member, stream } = await open(live.subscribe)
		// The rerun would send nothing new; the guard must still refuse it.
		member.featureFlags = []
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: "Feature flag 'live' is not available"
		})
		expect(transport.listenerCount('guarded:rerun')).toBe(0)
	})

	test('a transformer stream is refused before it folds the event', async () => {
		const live = fnLive({
			...route,
			live: { eventSchema, channel: 'guarded:fold', ...fold }
		})
		const { member, stream } = await open(live.subscribe)
		await live.publish(event)
		expect((await stream.next()).value).toEqual({ count: 1 })
		member.featureFlags = []
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
	})

	test('rerunGuards: false keeps the authorization the stream opened with', async () => {
		const live = fnLive({
			...route,
			live: {
				eventSchema,
				channel: 'guarded:open',
				rerunGuards: false,
				...fold
			}
		})
		const { member, stream } = await open(live.subscribe)
		member.featureFlags = []
		await live.publish(event)
		expect((await stream.next()).value).toEqual({ count: 1 })
		await stream.return(undefined)
		expect(() =>
			fnLive({
				...route,
				// @ts-expect-error a boolean
				live: { eventSchema, channel: 'guarded:bad', rerunGuards: 'sometimes' }
			})
		).toThrow('live.rerunGuards must be a boolean')
	})
})

describe('fnLive reauthorization and targeted disconnect', () => {
	const Count = z.object({ count: z.number() })
	const Patch = z.object({ delta: z.number() })
	const event = {
		organizationId: 'org-1',
		itemId: 'i1',
		kind: 'updated' as const
	}

	test('defaults to re-running function authFn before fnLivePatch updates and stops before shouldUpdate/transformerFn', async () => {
		let allowed = true
		let shouldUpdateCalls = 0
		let transformerCalls = 0
		const live = fnLive({
			name: 'test.reauthDefaultPatch',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: 0 }),
			live: {
				eventSchema,
				channel: 'reauth:defaultPatch',
				authFn: () => allowed,
				stateSchema: Count,
				emitSchema: Patch,
				shouldUpdate: () => {
					shouldUpdateCalls++
					return true
				},
				transformerFn: ({ previous }) => {
					transformerCalls++
					return fnLivePatch({ count: previous.count + 1 }, { delta: 1 })
				}
			}
		})

		const stream = (await call(
			live.subscribe,
			{},
			{ context: { user: user() } }
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 0 })

		await live.publish(event)
		expect((await stream.next()).value).toEqual({ delta: 1 })
		expect(shouldUpdateCalls).toBe(1)
		expect(transformerCalls).toBe(1)

		allowed = false
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
		expect(shouldUpdateCalls).toBe(1)
		expect(transformerCalls).toBe(1)
		expect(transport.listenerCount('reauth:defaultPatch')).toBe(0)
	})

	test('defaults to re-running function authFn before rerun updates without invoking handler again', async () => {
		let allowed = true
		let handlerCalls = 0
		const live = fnLive({
			name: 'test.reauthDefaultRerun',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: ++handlerCalls }),
			live: {
				eventSchema,
				channel: 'reauth:defaultRerun',
				authFn: async () => allowed
			}
		})

		const stream = (await call(
			live.subscribe,
			{},
			{ context: { user: user() } }
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 1 })

		allowed = false
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
		expect(handlerCalls).toBe(1)
		expect(transport.listenerCount('reauth:defaultRerun')).toBe(0)
	})

	test('reauthorize: true re-runs authFn and propagates custom ORPCError', async () => {
		let revoked = false
		const live = fnLive({
			name: 'test.reauthTrue',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: 0 }),
			live: {
				eventSchema,
				channel: 'reauth:true',
				authFn: () => {
					if (revoked)
						throw new ORPCError('FORBIDDEN', { message: 'Access revoked' })
					return true
				},
				reauthorize: true,
				stateSchema: Count,
				transformerFn: ({ previous }) => ({ count: previous.count + 1 })
			}
		})

		const stream = (await call(
			live.subscribe,
			{},
			{ context: { user: user() } }
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 0 })

		revoked = true
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: 'Access revoked'
		})
		expect(transport.listenerCount('reauth:true')).toBe(0)
	})

	test('reauthorize: false opts out of re-running authFn before updates', async () => {
		let allowed = true
		let authCalls = 0
		const live = fnLive({
			name: 'test.reauthFalse',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: 0 }),
			live: {
				eventSchema,
				channel: 'reauth:false',
				authFn: () => {
					authCalls++
					return allowed
				},
				reauthorize: false,
				stateSchema: Count,
				transformerFn: ({ previous }) => ({ count: previous.count + 1 })
			}
		})

		const stream = (await call(
			live.subscribe,
			{},
			{ context: { user: user() } }
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 0 })
		expect(authCalls).toBe(1)

		allowed = false
		await live.publish(event)
		expect((await stream.next()).value).toEqual({ count: 1 })
		expect(authCalls).toBe(1)
		await stream.return(undefined)
	})

	test('custom reauthorize function runs instead of double-running authFn', async () => {
		let authCalls = 0
		let reauthCalls = 0
		let keepAlive = true
		const live = fnLive({
			name: 'test.reauthCustom',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: 0 }),
			live: {
				eventSchema,
				channel: 'reauth:custom',
				authFn: () => {
					authCalls++
					return true
				},
				reauthorize: () => {
					reauthCalls++
					return keepAlive
				},
				stateSchema: Count,
				transformerFn: ({ previous }) => ({ count: previous.count + 1 })
			}
		})

		const stream = (await call(
			live.subscribe,
			{},
			{ context: { user: user() } }
		)) as AsyncGenerator<unknown>
		expect((await stream.next()).value).toEqual({ count: 0 })
		expect(authCalls).toBe(1)
		expect(reauthCalls).toBe(0)

		await live.publish(event)
		expect((await stream.next()).value).toEqual({ count: 1 })
		expect(authCalls).toBe(1)
		expect(reauthCalls).toBe(1)

		keepAlive = false
		await live.publish(event)
		await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
		expect(authCalls).toBe(1)
		expect(reauthCalls).toBe(2)
	})

	test('validates live.reauthorize at route definition time', () => {
		expect(() =>
			fnLive({
				name: 'test.reauthTrueNoAuth',
				input: z.object({}),
				output: Count,
				handler: () => ({ count: 0 }),
				live: {
					eventSchema,
					channel: 'reauth:bad1',
					reauthorize: true
				}
			})
		).toThrow('live.reauthorize: true requires a function live.authFn')

		expect(() =>
			fnLive({
				name: 'test.reauthTrueAuthTrue',
				input: z.object({}),
				output: Count,
				handler: () => ({ count: 0 }),
				live: {
					eventSchema,
					channel: 'reauth:bad2',
					authFn: true,
					reauthorize: true
				}
			})
		).toThrow('live.reauthorize: true requires a function live.authFn')

		expect(() =>
			fnLive({
				name: 'test.reauthInvalid',
				input: z.object({}),
				handler: () => ({ count: 0 }),
				live: {
					eventSchema,
					channel: 'reauth:bad3',
					// @ts-expect-error function or boolean
					reauthorize: 'always'
				}
			})
		).toThrow('live.reauthorize must be a function or boolean')
	})

	test('disconnectPubSubSubscribers terminates parked fnLive streams for a target user immediately', async () => {
		const beforeCount = activePubSubSubscriberCount()
		const live = fnLive({
			name: 'test.liveDisconnect',
			input: z.object({}),
			output: Count,
			handler: () => ({ count: 0 }),
			live: {
				eventSchema,
				channel: 'live:disconnect',
				stateSchema: Count,
				transformerFn: ({ previous }) => ({ count: previous.count + 1 })
			}
		})

		const u1 = user({ id: 'live-user-1' })
		const u2 = user({ id: 'live-user-2' })
		const stream1 = (await call(
			live.subscribe,
			{},
			{ context: { user: u1 } }
		)) as AsyncGenerator<unknown>
		const stream2 = (await call(
			live.subscribe,
			{},
			{ context: { user: u2 } }
		)) as AsyncGenerator<unknown>
		expect((await stream1.next()).value).toEqual({ count: 0 })
		expect((await stream2.next()).value).toEqual({ count: 0 })
		expect(activePubSubSubscriberCount()).toBe(beforeCount + 2)

		// Both streams are idle with no event published; disconnect u1 immediately.
		const pending1 = stream1.next()
		const pending2 = stream2.next()
		expect(
			disconnectPubSubSubscribers(
				({ context, name }) =>
					context.user?.id === 'live-user-1' &&
					name === 'test.liveDisconnect.live'
			)
		).toBe(1)
		expect((await pending1).done).toBe(true)
		expect(activePubSubSubscriberCount()).toBe(beforeCount + 1)

		// u2 continues receiving updates untouched.
		await live.publish(event)
		expect((await pending2).value).toEqual({ count: 1 })

		await stream2.return(undefined)
		expect(activePubSubSubscriberCount()).toBe(beforeCount)
		expect(transport.listenerCount('live:disconnect')).toBe(0)
	})
})
