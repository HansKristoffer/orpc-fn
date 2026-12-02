import { describe, expect, test } from 'bun:test'
import { call, os } from '@orpc/server'
import { z } from 'zod'
import { quiet } from '../tests/fixture.js'
import {
	type AuditErrorPhase,
	type AuditEvent,
	createFn,
	defineMeta,
	type FnLogger
} from './index.js'

const base = os.$context<{ userId?: string }>()

describe('handler audit recorder and transactional flush (Slice 3)', () => {
	test('enriches audited events and warns on unaudited recorder mutations while allowing audit.emit', async () => {
		const events: AuditEvent<{ ticket?: string; note?: string }>[] = []
		const warnings: string[] = []
		const spyLogger: FnLogger = {
			debug() {},
			info() {},
			warn(msg) {
				warnings.push(msg)
			},
			error() {}
		}

		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => spyLogger,
			audit: {
				metadata: defineMeta<{ ticket?: string; note?: string }>(),
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		const createUser = fn({
			name: 'user.create',
			input: z.object({ name: z.string(), password: z.string() }),
			audit: {
				metadata: { ticket: 'SEC-10' }
			},
			handler: ({ input, audit }) => {
				expect(audit.enabled).toBe(true)
				audit.target([
					{ type: 'user', id: 'u-created', name: input.name },
					{ type: 'org', id: 'org-1' }
				])
				audit.changes({
					before: { password: 'old-password', role: 'viewer' },
					after: { password: input.password, role: 'admin' },
					diff: [
						{
							path: '/password',
							op: 'replace',
							before: 'old-password',
							after: input.password
						},
						{ path: '/role', op: 'replace', before: 'viewer', after: 'admin' }
					]
				})
				audit.reason('Onboarding admin')
				audit.metadata({ note: 'promoted' })
				return { id: 'u-created' }
			}
		})

		const unaudited = fn({
			name: 'auth.probe',
			handler: async ({ audit }) => {
				expect(audit.enabled).toBe(false)
				audit.target({ type: 'user', id: 'ignored' })
				audit.changes({ after: { x: 1 } })
				await audit.emit({
					action: 'auth.suspicious_token',
					outcome: 'denied',
					reasonCode: 'TOKEN_REUSE',
					targets: { type: 'session', id: 's-1' },
					metadata: { note: 'replayed' }
				})
				return 'ok'
			}
		})

		await call(
			createUser,
			{ name: 'Alice', password: 'new-secret-password' },
			{ context: { userId: 'admin-1' } }
		)
		expect(events).toHaveLength(1)
		expect(events[0]!.targets).toEqual([
			{ type: 'user', id: 'u-created', name: 'Alice' },
			{ type: 'org', id: 'org-1' }
		])
		expect(events[0]!.changes).toEqual({
			before: { password: '[REDACTED]', role: 'viewer' },
			after: { password: '[REDACTED]', role: 'admin' },
			diff: [
				{
					path: '/password',
					op: 'replace',
					before: '[REDACTED]',
					after: '[REDACTED]'
				},
				{ path: '/role', op: 'replace', before: 'viewer', after: 'admin' }
			]
		})
		expect(events[0]!.reason).toBe('Onboarding admin')
		expect(events[0]!.metadata).toEqual({ ticket: 'SEC-10', note: 'promoted' })

		await call(unaudited, undefined, { context: { userId: 'admin-1' } })
		expect(warnings).toHaveLength(2)
		expect(warnings[0]).toContain('audit.target()')
		expect(warnings[1]).toContain('audit.changes()')
		expect(events).toHaveLength(2)
		expect(events[1]!.action).toBe('auth.suspicious_token')
		expect(events[1]!.outcome).toBe('denied')
		expect(events[1]!.reasonCode).toBe('TOKEN_REUSE')
		expect(events[1]!.eventId).not.toBe(events[0]!.eventId)
	})

	test('transactional audit.flush(txSink): skips default sink on success, reuses eventId on retry, rethrows on txSink error even in open mode, and emits distinct-ID failure on post-flush throw or output validation error', async () => {
		const defaultSinkEvents: AuditEvent[] = []
		const outboxRows: AuditEvent[] = []
		const errorPhases: AuditErrorPhase[] = []

		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				onFailure: 'open',
				sink: (batch) => {
					defaultSinkEvents.push(...batch)
				},
				onError: (_err, { phase }) => {
					errorPhases.push(phase)
				},
				resolveActor: () => ({ id: 'u-1', type: 'user' })
			}
		})

		// 1. Happy path with simulated serialization retry inside DB transaction.
		const retryEvents: AuditEvent[] = []
		const nestedChild = fn({
			name: 'child.logged',
			audit: true,
			handler: () => 'child'
		})
		const transfer = fn({
			name: 'ledger.transfer',
			audit: true,
			handler: async ({ audit, call: boundCall }) => {
				await boundCall(nestedChild)
				let attempt = 0
				while (attempt < 2) {
					attempt++
					const txBuffer: AuditEvent[] = []
					audit.target({ type: 'account', id: 'acc-1' })
					const flushed = await audit.flush(async (batch) => {
						txBuffer.push(...batch)
					})
					if (flushed) retryEvents.push(flushed)
					if (attempt === 1) {
						// Simulate DB serialization conflict rolling back txBuffer.
						continue
					}
					// Attempt 2 commits!
					outboxRows.push(...txBuffer)
				}
				return { ok: true }
			}
		})

		await call(transfer, undefined, { context: {} })
		expect(outboxRows).toHaveLength(1)
		expect(retryEvents).toHaveLength(2)
		// Same stable eventId reused across retries AND matching nested child's parentEventId.
		expect(retryEvents[0]!.eventId).toBe(retryEvents[1]!.eventId)
		const childEvent = defaultSinkEvents.find(
			(e) => e.action === 'child.logged'
		)!
		expect(childEvent.correlation.parentEventId).toBe(outboxRows[0]!.eventId)
		// Default sink did NOT receive a duplicate `ledger.transfer` success event.
		expect(
			defaultSinkEvents.filter((e) => e.action === 'ledger.transfer')
		).toHaveLength(0)

		// 2. Rejected custom txSink ALWAYS rethrows (even under factory onFailure: 'open') and reports 'flush'.
		const txFail = fn({
			name: 'ledger.txFail',
			audit: true,
			handler: async ({ audit }) => {
				await audit.flush(async () => {
					throw new Error('tx insert constraint failed')
				})
				return 'unreachable'
			}
		})
		await expect(call(txFail, undefined, { context: {} })).rejects.toThrow(
			'tx insert constraint failed'
		)
		expect(errorPhases).toContain('flush')

		// 3. Handler throws AFTER audit.flush(txSink) succeeded -> default sink receives
		//    a `'failed'` event with a DISTINCT eventId so deduplicating sinks keep it.
		const flushedIds: string[] = []
		const postFlushThrow = fn({
			name: 'ledger.postFlushThrow',
			audit: true,
			handler: async ({ audit }) => {
				const ev = await audit.flush(async (batch) => {
					flushedIds.push(batch[0]!.eventId)
				})
				expect(ev?.outcome).toBe('success')
				throw new Error('post-flush failure')
			}
		})
		await expect(
			call(postFlushThrow, undefined, { context: {} })
		).rejects.toThrow('post-flush failure')
		const postThrowFailure = defaultSinkEvents.find(
			(e) => e.action === 'ledger.postFlushThrow'
		)!
		expect(postThrowFailure.outcome).toBe('failed')
		expect(postThrowFailure.eventId).not.toBe(flushedIds[0])

		// 4. Output validation fails AFTER audit.flush(txSink) -> default sink receives
		//    a `'failed'` event with a DISTINCT eventId.
		const outputFlushedIds: string[] = []
		const postFlushBadOutput = fn({
			name: 'ledger.badOutput',
			output: z.object({ total: z.number() }),
			audit: true,
			handler: async ({ audit }) => {
				await audit.flush(async (batch) => {
					outputFlushedIds.push(batch[0]!.eventId)
				})
				return { total: 'not-a-number' as unknown as number }
			}
		})
		await expect(
			call(postFlushBadOutput, undefined, { context: {} })
		).rejects.toThrow()
		const outputFailure = defaultSinkEvents.find(
			(e) => e.action === 'ledger.badOutput'
		)!
		expect(outputFailure.outcome).toBe('failed')
		expect(outputFailure.eventId).not.toBe(outputFlushedIds[0])
	})

	test('allows extra named audit when createFn({ audit }) is omitted, and rejects it at runtime when enabled', async () => {
		const legacy = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			extras: () => ({ audit: { custom: true } })
		})
		const legacyRoute = legacy.fn({
			name: 'legacy.ok',
			handler: ({ audit }) => audit.custom
		})
		expect(await call(legacyRoute, undefined, { context: {} })).toBe(true)

		const conflicting = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			// @ts-expect-error extra named audit is disallowed when createFn({ audit }) is configured
			extras: () => ({ audit: 'shadow' }),
			audit: {
				sink: () => {},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const badRoute = conflicting.fn({
			name: 'conflict.route',
			handler: () => 'ok'
		})
		await expect(call(badRoute, undefined, { context: {} })).rejects.toThrow(
			'shadows the audit recorder parameter'
		)

		// Also rejects createTestCall overriding `audit` when audit is enabled.
		const okAudited = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: () => {},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const okRoute = okAudited.fn({ name: 'ok.route', handler: () => 'ok' })
		const testCall = okAudited.createTestCall(
			{},
			{ extras: { audit: 'override' } as Record<string, unknown> }
		)
		await expect(testCall(okRoute)).rejects.toThrow(
			'shadows the audit recorder parameter'
		)
	})
})
