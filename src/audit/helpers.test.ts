import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { call, os } from '@orpc/server'
import { z } from 'zod/v4'
import { quiet } from '../../tests/fixture.js'
import { createFn } from '../index.js'
import { defineScopedChangeBus } from '../live/index.js'
import { memoryTransport } from '../live/memory.js'
import {
	createAuditManifest,
	createAuditManifestAsync,
	createAuditReport,
	createMemoryAuditSink,
	createRedactor,
	DEFAULT_REDACTED_KEYS,
	diffChanges,
	extractClientIp,
	hashSensitiveValue,
	redact,
	renderAuditManifest
} from './index.js'

const base = os.$context<{ orgId?: string }>()

describe('orpc-fn/audit compliance helpers (Slice 6)', () => {
	test('redact and createRedactor mask sensitive keys recursively without mutating inputs', () => {
		const createdAt = new Date('2026-12-02T12:00:00.000Z')
		const circular: Record<string, unknown> = {
			name: 'Alice',
			password: 'p1',
			access_token: 'tok-1',
			nested: { apiKey: 'sk-123', safe: 42 },
			items: [{ client_secret: 'cs-1', ok: true }],
			createdAt
		}
		circular.self = circular

		const out = redact(circular) as Record<string, unknown>
		// Return type is honestly `unknown` (compile check).
		const checkUnknown: unknown = redact({ a: 1 })
		void checkUnknown

		expect(out.name).toBe('Alice')
		expect(out.password).toBe('[REDACTED]')
		expect(out.access_token).toBe('[REDACTED]')
		expect(out.nested).toEqual({ apiKey: '[REDACTED]', safe: 42 })
		expect(out.items).toEqual([{ client_secret: '[REDACTED]', ok: true }])
		expect(out.createdAt).toBeInstanceOf(Date)
		expect((out.createdAt as Date).toISOString()).toBe(createdAt.toISOString())
		expect(out.self).toBe('[CIRCULAR]')
		// Input was not mutated.
		expect(circular.password).toBe('p1')

		// allowPaths + extraDenyKeys + maxDepth + custom.
		const customRedact = createRedactor({
			allowPaths: ['user.id', 'user.email', 'user.ssn'],
			extraDenyKeys: ['taxNumber'],
			replacement: '***',
			custom: (key, value) =>
				key === 'email' && typeof value === 'string'
					? value.replace(/^[^@]+/, 'redacted')
					: undefined
		})
		expect(
			customRedact({
				user: {
					id: 'u1',
					email: 'alice@example.com',
					ssn: '123-45-6789',
					ignored: 'drop-me'
				},
				other: 'drop-me-too'
			})
		).toEqual({
			user: { id: 'u1', email: 'redacted@example.com', ssn: '***' }
		})

		const shallow1 = createRedactor({ maxDepth: 1 })
		expect(shallow1({ a: { b: { c: 1 } } })).toEqual({
			a: '[MAX_DEPTH]'
		})
		const shallow2 = createRedactor({ maxDepth: 2 })
		expect(shallow2({ a: { b: { c: 1 } } })).toEqual({
			a: { b: '[MAX_DEPTH]' }
		})
		expect(DEFAULT_REDACTED_KEYS).toContain('password')
	})

	test('hashSensitiveValue returns deterministic keyed HMAC-SHA256 digests', () => {
		const h1 = hashSensitiveValue('session-abc-123', 'hmac-secret-1')
		const h2 = hashSensitiveValue('session-abc-123', 'hmac-secret-1')
		const h3 = hashSensitiveValue('session-abc-123', 'hmac-secret-2')
		expect(h1).toBe(h2)
		expect(h1).not.toBe(h3)
		expect(h1).toMatch(/^[0-9a-f]{64}$/)
		expect(h1).not.toContain('session-abc-123')
		expect(() => hashSensitiveValue('x', '')).toThrow('non-empty secret')
	})

	test('diffChanges diffs raw state first so secret rotations appear redacted, handles circular/depth/snapshots', () => {
		const before = {
			role: 'member',
			password: 'old-password',
			settings: { mfa: false, api_key: 'k1', untouched: 'same' },
			tags: ['a'],
			removedKey: 'gone'
		}
		const after = {
			role: 'admin',
			password: 'new-password',
			settings: { mfa: true, api_key: 'k1', untouched: 'same' },
			tags: ['a', 'b'],
			addedKey: 'new'
		}

		const changes = diffChanges(before, after)
		expect(changes.before).toBeUndefined()
		expect(changes.after).toBeUndefined()
		expect(changes.diff).toEqual([
			{ path: '/role', op: 'replace', before: 'member', after: 'admin' },
			// Password rotated -> diff entry IS emitted, with BOTH values redacted!
			{
				path: '/password',
				op: 'replace',
				before: '[REDACTED]',
				after: '[REDACTED]'
			},
			{ path: '/settings/mfa', op: 'replace', before: false, after: true },
			{ path: '/tags', op: 'replace', before: ['a'], after: ['a', 'b'] },
			{ path: '/removedKey', op: 'remove', before: 'gone' },
			{ path: '/addedKey', op: 'add', after: 'new' }
		])
		// Unchanged secret `settings.api_key` must NOT appear in diff.
		expect(changes.diff?.some((d) => d.path === '/settings/api_key')).toBe(
			false
		)

		// includeSnapshots includes redacted before/after snapshots.
		const withSnapshots = diffChanges(before, after, {
			includeSnapshots: true
		})
		expect(withSnapshots.before?.password).toBe('[REDACTED]')
		expect(withSnapshots.after?.password).toBe('[REDACTED]')

		// Circular refs and maxDepth do not throw or infinite-loop.
		const c1: Record<string, unknown> = { label: 'a' }
		c1.self = c1
		const c2: Record<string, unknown> = { label: 'b' }
		c2.self = c2
		const circDiff = diffChanges(c1, c2)
		expect(circDiff.diff?.some((d) => d.path === '/label')).toBe(true)
		expect(circDiff.diff?.find((d) => d.path === '/self')).toEqual({
			path: '/self',
			op: 'replace',
			before: '[CIRCULAR]',
			after: '[CIRCULAR]'
		})

		// Escapes RFC 6901 special characters (~ and /).
		const pointerDiff = diffChanges({ 'a/b~c': 1 }, { 'a/b~c': 2 })
		expect(pointerDiff.diff?.[0]?.path).toBe('/a~1b~0c')

		// maxDepth: 0 with includeSnapshots still returns plain records, not a string marker.
		const zeroDepth = diffChanges(
			{ a: { nested: 1 }, secret: 'x' },
			{ a: { nested: 2 }, secret: 'y' },
			{ includeSnapshots: true, maxDepth: 0, redact: false }
		)
		expect(zeroDepth.before).toEqual({ a: '[MAX_DEPTH]', secret: 'x' })
		expect(zeroDepth.after).toEqual({ a: '[MAX_DEPTH]', secret: 'y' })
	})

	test('extractClientIp ignores x-forwarded-for unless trustProxy is true and counts hops from the right', () => {
		const headers = new Headers({
			'x-forwarded-for': '198.51.100.99, 203.0.113.5, 10.0.0.1',
			'x-real-ip': '203.0.113.7'
		})

		// Default trustProxy: false -> ignores forwarded headers, uses socket remoteAddress.
		expect(extractClientIp(headers, { remoteAddress: '127.0.0.1' })).toBe(
			'127.0.0.1'
		)
		expect(extractClientIp(headers)).toBeUndefined()

		// trustProxy: true, default 1 hop -> rightmost entry (proxy peer).
		expect(extractClientIp(headers, { trustProxy: true })).toBe('10.0.0.1')
		// trustProxy: true, 2 hops -> real client IP behind 1 internal proxy + 1 edge proxy,
		// immune to leftmost spoofed IP (198.51.100.99).
		expect(
			extractClientIp(headers, { trustProxy: true, trustedProxyHops: 2 })
		).toBe('203.0.113.5')
		// Falls back to x-real-ip when x-forwarded-for is absent.
		expect(
			extractClientIp(new Headers({ 'x-real-ip': '203.0.113.7' }), {
				trustProxy: true
			})
		).toBe('203.0.113.7')
	})

	test('createMemoryAuditSink captures and clears events; createAuditManifest and createAuditReport inspect nested, live, pubsub, scoped bus, and lazy routers', async () => {
		const sink = createMemoryAuditSink()
		const transport = memoryTransport()
		const { fn, fnLive, createPubSub, createRouter } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			guards: { perm: (_p: string) => true },
			pubsub: { transport },
			audit: {
				sink,
				onError: () => {},
				resolveActor: () => ({ id: 'u1', type: 'user' })
			}
		})

		const enabledRoute = fn({
			name: 'users.delete',
			perm: 'users:delete',
			audit: {
				action: 'user.deleted',
				onFailure: 'closed',
				captureInput: true
			},
			handler: () => ({ ok: true })
		})
		const disabledRoute = fn({
			name: 'health.ping',
			audit: { enabled: false, reason: 'Health probe', auditDenials: false },
			handler: () => ({ pong: true })
		})
		const unsetRoute = fn({
			name: 'docs.read',
			handler: () => ({ ok: true })
		})
		const live = fnLive({
			name: 'orders.list',
			input: z.object({}),
			audit: true,
			handler: () => [],
			live: {
				eventSchema: z.object({ id: z.string() }),
				channel: 'orders'
			}
		})
		const defineBus = defineScopedChangeBus(createPubSub, {
			subscribe: (ctx) => ctx.orgId ?? 'default',
			publish: (ev: { orgId: string }) => ev.orgId
		})
		const bus = defineBus({
			name: 'org.events',
			prefix: 'org:ev',
			eventSchema: z.object({ orgId: z.string() }),
			audit: { enabled: false, reason: 'Invalidation bus only' }
		})

		const router = createRouter({
			users: { delete: enabledRoute },
			health: { ping: disabledRoute },
			docs: { read: unsetRoute },
			orders: { list: live.procedure, watch: live.subscribe },
			org: { watch: bus.subscribe }
		})

		// Exercise memory sink end-to-end.
		await call(enabledRoute, undefined, { context: {} })
		expect(sink.events).toHaveLength(1)
		expect(sink.events[0]!.action).toBe('user.deleted')
		sink.clear()
		expect(sink.events).toHaveLength(0)

		const manifest = createAuditManifest(router)
		expect(manifest.map((e) => e.path.join('.'))).toEqual([
			'docs.read',
			'health.ping',
			'orders.list',
			'orders.watch',
			'org.watch',
			'users.delete'
		])
		expect(
			manifest.find((e) => e.path.join('.') === 'users.delete')
		).toMatchObject({
			guards: ['perm'],
			audit: {
				mode: 'enabled',
				action: 'user.deleted',
				onFailure: 'closed',
				captureInput: true
			}
		})

		const report = createAuditReport(router)
		expect(report.total).toBe(6)
		expect(report.enabled.map((e) => e.path.join('.'))).toEqual([
			'orders.list',
			'orders.watch',
			'users.delete'
		])
		expect(report.disabled.map((e) => e.path.join('.'))).toEqual([
			'health.ping',
			'org.watch'
		])
		expect(report.unset.map((e) => e.path.join('.'))).toEqual(['docs.read'])

		// Deterministic JSON rendering.
		const rendered = renderAuditManifest(manifest)
		expect(JSON.parse(rendered)).toEqual(manifest)

		// Lazy router rejected by sync, resolved by async.
		const lazyRouter = {
			nested: os.lazy(async () => ({ default: { delete: enabledRoute } }))
		}
		expect(() => createAuditManifest(lazyRouter)).toThrow(
			'createAuditManifestAsync'
		)
		const asyncManifest = await createAuditManifestAsync(lazyRouter)
		expect(asyncManifest).toHaveLength(1)
		expect(asyncManifest[0]!.path).toEqual(['nested', 'delete'])
	})

	test('check-client-bundle.ts rejects src/audit/ imports in client bundles', async () => {
		const scriptSource = await readFile(
			new URL('../../scripts/check-client-bundle.ts', import.meta.url),
			'utf8'
		)
		const match = /\/([^\n]+src\\\/audit\\\/[^\n]+)\/\.test/.exec(scriptSource)
		expect(match).not.toBeNull()
		const forbidden = new RegExp(match![1]!)
		expect(forbidden.test('src/audit/index.ts')).toBe(true)
		expect(forbidden.test('src/audit/runtime.ts')).toBe(true)
		expect(forbidden.test('src/client.ts')).toBe(false)
	})
})
