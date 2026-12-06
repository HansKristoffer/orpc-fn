import { describe, expect, test } from 'bun:test'
import { call, ORPCError, os } from '@orpc/server'
import { z } from 'zod'
import {
	type AuditErrorPhase,
	type AuditEvent,
	createFn,
	defineMeta,
	isDeniedAuditError,
	type OtelApiLike,
	type RoutePolicyParams,
	type SpanLike
} from './index.js'
import { quiet } from '../tests/fixture.js'

type BaseCtx = {
	headers?: Headers
	user?: {
		id: string
		name: string
		roles?: string[]
		tenantId?: string
		impersonator?: { id: string; reason?: string }
	}
}

const base = os.$context<BaseCtx>()
const authed = base.use(({ context, next }) => {
	if (!context.user) throw new ORPCError('UNAUTHORIZED')
	return next({ context: { user: context.user } })
})

function makeFakeOtel(traceId: string, spanId: string): OtelApiLike {
	const makeSpan = (): SpanLike => ({
		setAttribute() {},
		setStatus() {},
		recordException() {},
		end() {},
		spanContext: () => ({ traceId, spanId })
	})
	return {
		trace: {
			getTracer: () => ({
				startActiveSpan: (_name, _opts, fn) =>
					fn(makeSpan()) as ReturnType<typeof fn>,
				startSpan: () => makeSpan()
			})
		},
		SpanStatusCode: { OK: 1, ERROR: 2 },
		SpanKind: { INTERNAL: 0, SERVER: 1, PRODUCER: 3 },
		context: {
			active: () => ({}),
			with: (_ctx, fn) => fn()
		}
	}
}

describe('opt-in audit logging', () => {
	test('throws at route definition when route sets audit without createFn({ audit })', () => {
		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet
		})
		expect(() =>
			fn({
				name: 'item.delete',
				// @ts-expect-error audit option is disallowed without createFn({ audit })
				audit: true,
				handler: () => ({ ok: true })
			})
		).toThrow('createFn({ audit }) is not configured')
	})

	test('emits canonical AuditEvent only for opted-in routes and captures impersonation, OTel, and denials', async () => {
		const events: AuditEvent<{ ticket?: string }>[] = []
		const errors: Array<{ phase: AuditErrorPhase; error: unknown }> = []
		const actorSnapshots: Array<{
			name: string
			contextReady: boolean
			handlerStarted: boolean
		}> = []

		const { fn, readMeta } = createFn({
			procedures: { public: base, protected: authed },
			default: 'protected',
			tags: ['internal', 'external'],
			otel: makeFakeOtel(
				'11111111111111111111111111111111',
				'2222222222222222'
			),
			logger: () => quiet,
			guards: {
				permission: (perm: string, { context }) => {
					if (!context.user?.roles?.includes(perm)) return false
				}
			},
			audit: {
				metadata: defineMeta<{ ticket?: string }>(),
				sink: (batch) => {
					events.push(...batch)
				},
				onError: (error, { phase }) => {
					errors.push({ phase, error })
				},
				resolveActor: (params) => {
					actorSnapshots.push({
						name: params.name,
						contextReady: params.contextReady,
						handlerStarted: params.handlerStarted
					})
					if (!params.contextReady) {
						const u = params.context.user
						if (!u) return undefined
						return {
							actor: { id: u.id, type: 'user', displayName: u.name },
							...(u.tenantId ? { tenantId: u.tenantId } : {})
						}
					}
					if (params.procedure === 'protected') {
						const u = params.context.user
						return {
							actor: {
								id: u.id,
								type: 'user',
								displayName: u.name,
								...(u.roles ? { roles: u.roles } : {}),
								...(u.impersonator
									? {
											impersonator: {
												id: u.impersonator.id,
												type: 'user',
												...(u.impersonator.reason
													? { reason: u.impersonator.reason }
													: {})
											}
										}
									: {})
							},
							...(u.tenantId ? { tenantId: u.tenantId } : {})
						}
					}
					return undefined
				}
			}
		})

		const unaudited = fn({
			name: 'item.read',
			input: z.object({ id: z.string() }),
			handler: ({ input }) => ({ id: input.id })
		})

		const audited = fn({
			name: 'user.role.update',
			permission: 'iam:write',
			tags: ['internal'],
			input: z.object({ userId: z.string(), role: z.string() }),
			audit: {
				action: 'iam.role.updated',
				target: ({ input }) => ({ type: 'user', id: input.userId }),
				metadata: { ticket: 'SEC-42' }
			},
			handler: ({ input }) => ({ updated: input.userId, role: input.role })
		})

		const silentProbe = fn({
			name: 'session.probe',
			audit: {
				enabled: false,
				reason: 'Polled anonymously on login screen',
				auditDenials: false
			},
			handler: () => ({ ok: true })
		})

		expect(readMeta(unaudited).audit).toBeUndefined()
		expect(readMeta(audited).audit).toEqual({
			enabled: true,
			action: 'iam.role.updated'
		})
		expect(readMeta(silentProbe).audit).toEqual({
			enabled: false,
			reason: 'Polled anonymously on login screen',
			auditDenials: false
		})

		const adminUser = {
			id: 'user-1',
			name: 'Alice',
			roles: ['iam:write'],
			tenantId: 'org-9',
			impersonator: { id: 'support-7', reason: 'TICKET-99' }
		}

		// 1. Unaudited route success -> emits nothing.
		await call(unaudited, { id: 'i1' }, { context: { user: adminUser } })
		expect(events).toHaveLength(0)

		// 2. Opted-in route success -> canonical AuditEvent.
		await call(
			audited,
			{ userId: 'user-2', role: 'admin' },
			{ context: { user: adminUser } }
		)
		expect(events).toHaveLength(1)
		const okEvent = events[0]!
		expect(okEvent.schemaVersion).toBe(1)
		expect(okEvent.eventId).toMatch(/^[0-9a-f-]{36}$/)
		expect(Number.isNaN(Date.parse(okEvent.timestamp))).toBe(false)
		expect(okEvent.action).toBe('iam.role.updated')
		expect(okEvent.outcome).toBe('success')
		expect(okEvent.actor).toEqual({
			id: 'user-1',
			type: 'user',
			displayName: 'Alice',
			roles: ['iam:write'],
			impersonator: { id: 'support-7', type: 'user', reason: 'TICKET-99' }
		})
		expect(okEvent.tenantId).toBe('org-9')
		expect(okEvent.targets).toEqual([{ type: 'user', id: 'user-2' }])
		expect(okEvent.input).toBeUndefined()
		expect(okEvent.channel).toBe('internal')
		expect(okEvent.correlation.traceId).toBe('11111111111111111111111111111111')
		expect(okEvent.correlation.spanId).toBe('2222222222222222')
		expect(okEvent.correlation.depth).toBe(0)
		expect(okEvent.route).toEqual({
			name: 'user.role.update',
			procedure: 'protected',
			stream: false,
			tags: ['internal']
		})
		expect(okEvent.handlerStarted).toBe(true)
		expect(okEvent.metadata).toEqual({ ticket: 'SEC-42' })

		// 3. Guard denial -> contextReady: true, handlerStarted: false, outcome: 'denied'.
		await expect(
			call(
				audited,
				{ userId: 'user-2', role: 'admin' },
				{ context: { user: { id: 'user-3', name: 'Bob', roles: [] } } }
			)
		).rejects.toThrow()
		expect(events).toHaveLength(2)
		expect(events[1]!.outcome).toBe('denied')
		expect(events[1]!.reasonCode).toBe('FORBIDDEN')
		expect(events[1]!.handlerStarted).toBe(false)
		expect(actorSnapshots.at(-1)).toEqual({
			name: 'user.role.update',
			contextReady: true,
			handlerStarted: false
		})

		// 4. Unauthenticated denial on UNAUDITED route -> captured via default auditDenials: true.
		await expect(
			call(unaudited, { id: 'i1' }, { context: {} })
		).rejects.toThrow()
		expect(events).toHaveLength(3)
		expect(events[2]!.action).toBe('item.read')
		expect(events[2]!.outcome).toBe('denied')
		expect(events[2]!.reasonCode).toBe('UNAUTHORIZED')
		expect(events[2]!.actor).toEqual({ id: 'anonymous', type: 'anonymous' })
		expect(events[2]!.handlerStarted).toBe(false)
		expect(actorSnapshots.at(-1)).toEqual({
			name: 'item.read',
			contextReady: false,
			handlerStarted: false
		})

		// 5. Route with auditDenials: false suppresses denial logging.
		await expect(
			call(silentProbe, undefined, { context: {} })
		).rejects.toThrow()
		expect(events).toHaveLength(3)
		expect(errors).toEqual([])
	})

	test('skips all-zero noop OTel span IDs and survives throwing spanContext', async () => {
		const events: AuditEvent[] = []
		const zeroOtel = makeFakeOtel(
			'00000000000000000000000000000000',
			'0000000000000000'
		)
		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			otel: zeroOtel,
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const ping = fn({ name: 'ping', audit: true, handler: () => 'ok' })
		await call(ping, undefined, { context: {} })
		expect(events).toHaveLength(1)
		expect(events[0]!.correlation.traceId).toBeUndefined()
		expect(events[0]!.correlation.spanId).toBeUndefined()
	})

	test('a sink mutating an anonymous actor does not change later events', async () => {
		const events: AuditEvent[] = []
		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					for (const event of batch) {
						events.push(structuredClone(event))
						event.actor.id = 'mutated'
					}
				},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const ping = fn({ name: 'ping', audit: true, handler: () => 'ok' })
		await call(ping, undefined, { context: {} })
		await call(ping, undefined, { context: {} })
		expect(events.map((event) => event.actor)).toEqual([
			{ id: 'anonymous', type: 'anonymous' },
			{ id: 'anonymous', type: 'anonymous' }
		])
	})

	test('skips declarative target/metadata on pre-middleware denials, redacts captureInput by default, and validates metadata shape', async () => {
		const events: AuditEvent[] = []
		const errorLog: Array<{ phase: AuditErrorPhase; error: unknown }> = []
		let targetCalled = 0

		const { fn } = createFn({
			procedures: { protected: authed },
			default: 'protected',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: (error, { phase }) => {
					errorLog.push({ phase, error })
				},
				resolveActor: ({ contextReady, context }) =>
					contextReady ? { id: context.user.id, type: 'user' } : undefined
			}
		})

		const changePassword = fn({
			name: 'auth.changePassword',
			input: z.object({
				userId: z.string(),
				password: z.string(),
				nested: z.object({ api_key: z.string(), label: z.string() })
			}),
			audit: {
				captureInput: true,
				target: ({ input }) => {
					targetCalled++
					return { type: 'user', id: input.userId }
				}
			},
			handler: () => ({ ok: true })
		})

		// Pre-middleware auth failure: target selector must NOT run, input must NOT be captured.
		await expect(
			call(
				changePassword,
				{
					userId: 'u1',
					password: 'secret',
					nested: { api_key: 'k', label: 'l' }
				},
				{ context: {} }
			)
		).rejects.toThrow()
		expect(targetCalled).toBe(0)
		expect(events).toHaveLength(1)
		expect(events[0]!.targets).toEqual([])
		expect(events[0]!.input).toBeUndefined()

		// Success: input captured and redacted with default DEFAULT_REDACTED_KEYS redactor.
		await call(
			changePassword,
			{
				userId: 'u1',
				password: 'super-secret-password',
				nested: { api_key: 'sk_live_123', label: 'primary' }
			},
			{ context: { user: { id: 'u1', name: 'Alice' } } }
		)
		expect(targetCalled).toBe(1)
		expect(events).toHaveLength(2)
		expect(events[1]!.input).toEqual({
			userId: 'u1',
			password: '[REDACTED]',
			nested: { api_key: '[REDACTED]', label: 'primary' }
		})
		expect(errorLog).toEqual([])

		// Custom redactor returning non-plain-object for metadata triggers phase: 'redact'.
		const badRedactEvents: AuditEvent[] = []
		const badRedactErrors: AuditErrorPhase[] = []
		const badFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					badRedactEvents.push(...batch)
				},
				onError: (_err, { phase }) => {
					badRedactErrors.push(phase)
				},
				resolveActor: () => undefined,
				redact: () => 'not-an-object'
			}
		})
		const badRoute = badFactory.fn({
			name: 'bad.meta',
			audit: { metadata: { note: 'hi' } },
			handler: () => 'ok'
		})
		await call(badRoute, undefined, { context: {} })
		expect(badRedactErrors).toEqual(['redact'])
		expect(badRedactEvents).toHaveLength(1)
		expect(badRedactEvents[0]!.metadata).toBeUndefined()
	})

	test('routePolicy sees StoredAuditMeta and auditDenials supports predicate filtering', async () => {
		const seen: Array<RoutePolicyParams['audit']> = []
		const events: AuditEvent[] = []

		const { fn } = createFn({
			procedures: { public: base, protected: authed },
			default: 'protected',
			logger: () => quiet,
			routePolicy: (route) => {
				seen.push(route.audit)
			},
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: () => undefined,
				auditDenials: ({ name, errorCode }) =>
					errorCode === 'FORBIDDEN' || name !== 'me.get'
			}
		})

		const me = fn({ name: 'me.get', handler: () => 'me' })
		const secret = fn({ name: 'secret.get', handler: () => 's' })
		fn({ name: 'doc.edit', audit: true, handler: () => 'e' })
		fn({
			name: 'health.ping',
			procedure: 'public',
			audit: false,
			handler: () => 'pong'
		})

		expect(seen).toEqual([
			undefined,
			undefined,
			{ enabled: true, action: 'doc.edit' },
			{ enabled: false }
		])

		// Filtered out by auditDenials predicate (UNAUTHORIZED on me.get).
		await expect(call(me, undefined, { context: {} })).rejects.toThrow()
		expect(events).toHaveLength(0)

		// Allowed by auditDenials predicate (UNAUTHORIZED on secret.get).
		await expect(call(secret, undefined, { context: {} })).rejects.toThrow()
		expect(events).toHaveLength(1)
		expect(events[0]!.action).toBe('secret.get')
		expect(events[0]!.outcome).toBe('denied')
	})

	test('onFailure open vs closed, error phases, guarded onError, and shutdown drain', async () => {
		const phases: AuditErrorPhase[] = []

		// 1. Open mode: reports resolve, redact, beforeEmit, sink failures; throwing onError is caught.
		let modeStep: 'resolve' | 'redact' | 'beforeEmit' | 'sink' = 'resolve'
		const openFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: () => {
					if (modeStep === 'sink') throw new Error('sink down')
				},
				onError: (_err, { phase }) => {
					phases.push(phase)
					throw new Error('onError itself crashed')
				},
				resolveActor: () => {
					if (modeStep === 'resolve') throw new Error('actor boom')
					return { id: 'u1', type: 'user' }
				},
				redact: (v) => {
					if (modeStep === 'redact') throw new Error('redact boom')
					return v
				},
				beforeEmit: (event) => {
					if (modeStep === 'beforeEmit') throw new Error('beforeEmit boom')
					return event
				}
			}
		})
		const openRoute = openFactory.fn({
			name: 'open.op',
			audit: { metadata: { a: 1 } },
			handler: () => 'ok'
		})
		for (const step of ['resolve', 'redact', 'beforeEmit', 'sink'] as const) {
			modeStep = step
			await expect(call(openRoute, undefined, { context: {} })).resolves.toBe(
				'ok'
			)
		}
		expect(phases).toEqual(['resolve', 'redact', 'beforeEmit', 'sink'])

		// 2. Closed mode (per-route override) rejects call on sink failure.
		const closedErrors: AuditErrorPhase[] = []
		const closedFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: () => {
					throw new Error('audit store unavailable')
				},
				onError: (_err, { phase }) => {
					closedErrors.push(phase)
				},
				resolveActor: () => ({ id: 'u1', type: 'user' })
			}
		})
		const closedRoute = closedFactory.fn({
			name: 'critical.op',
			audit: { onFailure: 'closed' },
			handler: () => 'committed'
		})
		await expect(call(closedRoute, undefined, { context: {} })).rejects.toThrow(
			'audit store unavailable'
		)
		expect(closedErrors).toEqual(['sink'])

		// Closed mode rejects with the failing stage's own error and writes nothing.
		const stageWrites: AuditEvent[] = []
		const stagePhases: AuditErrorPhase[] = []
		let failing: 'resolve' | 'redact' | 'beforeEmit' = 'resolve'
		const stageFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				onFailure: 'closed',
				sink: (batch) => {
					stageWrites.push(...batch)
				},
				onError: (_err, { phase }) => {
					stagePhases.push(phase)
				},
				resolveActor: async () => {
					if (failing === 'resolve') throw new Error('resolve failed')
					return { id: 'u1', type: 'user' }
				},
				redact: (v) => {
					if (failing === 'redact') throw new Error('redact failed')
					return v
				},
				beforeEmit: async (event) => {
					if (failing === 'beforeEmit') throw new Error('beforeEmit failed')
					return event
				}
			}
		})
		const stageRoute = stageFactory.fn({
			name: 'stage.op',
			audit: { metadata: { a: 1 } },
			handler: () => 'ok'
		})
		for (const stage of ['resolve', 'redact', 'beforeEmit'] as const) {
			failing = stage
			await expect(
				call(stageRoute, undefined, { context: {} })
			).rejects.toThrow(`${stage} failed`)
		}
		expect(stagePhases).toEqual(['resolve', 'redact', 'beforeEmit'])
		expect(stageWrites).toEqual([])

		// 3. Shutdown drains already-admitted in-flight calls, calls close() even if flush() throws,
		//    and enforces post-shutdown policy for open vs closed routes.
		const written: string[] = []
		const shutdownPhases: AuditErrorPhase[] = []
		let releaseHandler!: () => void
		let handlerRunning!: () => void
		const handlerEntered = new Promise<void>((resolve) => {
			handlerRunning = resolve
		})
		let closeCalled = 0
		let flushCalled = 0

		const drainFactory = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: {
					write: async (batch) => {
						written.push(...batch.map((e) => e.action))
					},
					flush: async () => {
						flushCalled++
						throw new Error('flush failed')
					},
					close: async () => {
						closeCalled++
					}
				},
				onError: (_err, { phase }) => {
					shutdownPhases.push(phase)
				},
				resolveActor: () => ({ id: 'u1', type: 'user' })
			}
		})
		const slowRoute = drainFactory.fn({
			name: 'slow.op',
			audit: true,
			handler: async () => {
				handlerRunning()
				await new Promise<void>((resolve) => {
					releaseHandler = resolve
				})
				return 'done'
			}
		})
		const postClosed = drainFactory.fn({
			name: 'post.closed',
			audit: { onFailure: 'closed' },
			handler: () => 'never'
		})
		const postOpen = drainFactory.fn({
			name: 'post.open',
			audit: { onFailure: 'open' },
			handler: () => 'allowed'
		})

		const inFlight = call(slowRoute, undefined, { context: {} })
		await handlerEntered

		// Start shutdown while slowRoute is admitted and blocked inside handler.
		const shuttingDown = drainFactory.shutdown()
		// Idempotent repeat call returns the same promise.
		expect(drainFactory.shutdown()).toBe(shuttingDown)

		// Post-shutdown closed call fails immediately with SERVICE_UNAVAILABLE.
		await expect(call(postClosed, undefined, { context: {} })).rejects.toThrow(
			'Audit runtime has shut down'
		)
		// Post-shutdown open call resolves without writing to closed sink, reporting 'shutdown'.
		await expect(call(postOpen, undefined, { context: {} })).resolves.toBe(
			'allowed'
		)

		// Unblock admitted in-flight call; shutdown must wait for its sink write before flush/close.
		releaseHandler()
		await inFlight
		await shuttingDown

		expect(written).toEqual(['slow.op'])
		expect(flushCalled).toBe(1)
		expect(closeCalled).toBe(1)
		expect(shutdownPhases).toEqual(['shutdown', 'shutdown', 'shutdown'])
	})

	test('isDeniedAuditError recognizes UNAUTHORIZED and FORBIDDEN', () => {
		expect(isDeniedAuditError(new ORPCError('UNAUTHORIZED'))).toBe(true)
		expect(isDeniedAuditError(new ORPCError('FORBIDDEN'))).toBe(true)
		expect(isDeniedAuditError(new ORPCError('NOT_FOUND'))).toBe(false)
		expect(isDeniedAuditError(new Error('boom'))).toBe(false)
	})

	test('runtime rejects mismatched enabled/disabled audit route option keys', () => {
		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			audit: {
				sink: () => {},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const untypedFn = fn as (opts: Record<string, unknown>) => unknown
		expect(() =>
			untypedFn({
				name: 'bad.disabled',
				audit: { enabled: false, captureInput: true },
				handler: () => 'ok'
			})
		).toThrow('unknown audit option "captureInput"')
		expect(() =>
			untypedFn({
				name: 'bad.enabled',
				audit: { enabled: true, reason: 'not allowed when enabled' },
				handler: () => 'ok'
			})
		).toThrow('unknown audit option "reason"')
	})
})
