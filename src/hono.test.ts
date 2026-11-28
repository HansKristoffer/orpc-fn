import zlib from 'node:zlib'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { ORPCError, os } from '@orpc/server'
import { Hono } from 'hono'
import { z } from 'zod'
import { captureStreamingBatch } from '../tests/batch.js'
import { createRouter, fn, quiet, user } from '../tests/fixture.js'
import {
	formatServerTiming,
	markRequestArrival,
	mountOrpc,
	normalizeExpoOrigin,
	timed
} from './hono.js'
import {
	compressBytes,
	fitsUnderBytes,
	negotiateEncoding
} from './http/compression.js'
import { pathnameOf } from './http/mount.js'
import { createFn } from './index.js'
import { hasTag } from './meta.js'

describe('normalizeExpoOrigin (ported from orpc-context-headers.test.ts)', () => {
	test('copies expo-origin to origin when origin is missing', () => {
		const raw = new Headers({
			cookie: 'session=abc',
			'expo-origin': 'https://app.example.com'
		})
		const headers = normalizeExpoOrigin(raw)
		expect(headers.get('origin')).toBe('https://app.example.com')
		expect(headers.get('cookie')).toBe('session=abc')
	})

	test('does not override an existing origin header', () => {
		const raw = new Headers({
			origin: 'https://platform.example.com',
			'expo-origin': 'https://app.example.com'
		})
		const headers = normalizeExpoOrigin(raw)
		expect(headers.get('origin')).toBe('https://platform.example.com')
	})
})

const echo = fn({
	name: 'echo',
	procedure: 'public',
	method: 'GET',
	path: '/echo',
	tags: ['external'],
	input: z.object({ text: z.string() }),
	handler: ({ input, context }) => ({
		text: input.text,
		origin: context.headers?.get('origin') ?? null
	})
})
const me = fn({
	name: 'me',
	method: 'GET',
	path: '/me',
	handler: ({ context }) => ({ id: context.user.id })
})
const crash = fn({
	name: 'crash',
	procedure: 'public',
	method: 'GET',
	path: '/crash',
	handler: () => {
		throw new Error('db down')
	}
})
const missing = fn({
	name: 'missing',
	procedure: 'public',
	method: 'GET',
	path: '/missing',
	handler: () => {
		throw new ORPCError('NOT_FOUND')
	}
})
const ticks = fn({
	name: 'ticks',
	procedure: 'public',
	method: 'GET',
	path: '/ticks',
	stream: true,
	handler: async function* () {
		yield 1
	}
})
let releaseSlow = () => {}
let slowGate = Promise.resolve()
const fast = fn({
	name: 'fast',
	procedure: 'public',
	handler: () => ({ items: Array(100).fill('unit') })
})
const slow = fn({
	name: 'slow',
	procedure: 'public',
	handler: async () => {
		await slowGate
		return { done: true }
	}
})
const router = createRouter({ echo, me, crash, missing, ticks, fast, slow })

type Spec = { info: { title: string }; paths: Record<string, unknown> }

function createApp(
	overrides: Partial<Parameters<typeof mountOrpc>[1]> = {},
	rpcPrefix: '/rpc' | null = '/rpc'
) {
	const app = new Hono()
	mountOrpc(app, {
		router,
		...(rpcPrefix ? { rpcPrefix } : {}),
		openapi: {
			prefix: '/api',
			info: { title: 'Test API', version: '1.0.0' },
			filter: () => true
		},
		normalizeHeaders: normalizeExpoOrigin,
		...overrides
	})
	return app
}

describe('mountOrpc', () => {
	test('serves OpenAPI routes with Server-Timing including handler time', async () => {
		const response = await createApp().request('/api/echo?text=hi', {
			headers: { 'expo-origin': 'https://app.example.com' }
		})
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			text: 'hi',
			origin: 'https://app.example.com'
		})
		const timing = response.headers.get('Server-Timing') ?? ''
		expect(timing).toMatch(/^total;dur=[\d.]+, handler;dur=[\d.]+$/)
		expect(response.headers.get('Access-Control-Expose-Headers')).toContain(
			'Server-Timing'
		)
	})

	test('a request marked on arrival reports its queue time', async () => {
		const request = new Request('http://localhost/api/echo?text=hi')
		markRequestArrival(request)
		const response = await createApp().fetch(request)
		expect(response.headers.get('Server-Timing')).toMatch(/, queue;dur=[\d.]+/)
	})

	test('serves RPC calls', async () => {
		const response = await createApp().request('/rpc/echo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ json: { text: 'rpc' } })
		})
		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ json: { text: 'rpc' } })
	})

	test('serves the spec and docs', async () => {
		const app = createApp()
		const spec = (await (await app.request('/api/spec.json')).json()) as Spec
		expect(spec.info.title).toBe('Test API')
		expect(Object.keys(spec.paths)).toContain('/echo')
		expect((await app.request('/api')).headers.get('content-type')).toContain(
			'text/html'
		)
	})

	test('context builder can authenticate or answer itself', async () => {
		const app = createApp({
			context: (c, base) =>
				c.req.header('authorization') === 'Bearer ok'
					? { ...base, user: user() }
					: base.headers.has('x-deny')
						? new Response('nope', { status: 401 })
						: base
		})
		const ok = await app.request('/api/me', {
			headers: { authorization: 'Bearer ok' }
		})
		expect(await ok.json()).toEqual({ id: 'user-1' })
		expect((await app.request('/api/me')).status).toBe(401)
		const denied = await app.request('/api/me', { headers: { 'x-deny': '1' } })
		expect(await denied.text()).toBe('nope')
	})

	test('reports unexpected errors only', async () => {
		const onError = mock(() => {})
		const app = createApp({ onError })
		expect((await app.request('/api/crash')).status).toBe(500)
		expect((await app.request('/api/missing')).status).toBe(404)
		expect(onError).toHaveBeenCalledTimes(1)
		expect(onError.mock.calls[0]).toMatchObject([
			expect.any(Error),
			{ url: '/api/crash', method: 'GET' }
		])
	})

	test("skips errors the route's factory classified as expected", async () => {
		class ArchivedError extends Error {}
		const factory = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			isExpectedError: (error) => error instanceof ArchivedError
		})
		const archived = factory.fn({
			name: 'archived',
			handler: () => {
				throw new ArchivedError('archived')
			}
		})
		const onError = mock(() => {})
		const app = new Hono()
		mountOrpc(app, { router: { archived }, rpcPrefix: '/rpc', onError })
		const response = await app.request('/rpc/archived', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		})
		expect(response.status).toBe(500)
		expect(onError).toHaveBeenCalledTimes(0)
	})

	test('SSE responses disable proxy buffering', async () => {
		const response = await createApp().request('/api/ticks')
		expect(response.headers.get('content-type')).toContain('text/event-stream')
		expect(response.headers.get('X-Accel-Buffering')).toBe('no')
		expect(response.headers.get('Cache-Control')).toBe('no-cache')
		await response.body?.cancel()
	})

	test('openapi.filter limits routes and spec', async () => {
		const app = createApp(
			{ openapi: { prefix: '/ext', filter: hasTag('external') } },
			null
		)
		expect((await app.request('/ext/echo?text=x')).status).toBe(200)
		expect((await app.request('/ext/crash')).status).toBe(404)
		const spec = (await (await app.request('/ext/spec.json')).json()) as Spec
		expect(Object.keys(spec.paths)).toEqual(['/echo'])
	})

	test('openapi requires a filter and can leave out the docs', async () => {
		expect(() =>
			// @ts-expect-error publishing routes over REST is an explicit choice
			mountOrpc(new Hono(), { router, openapi: { prefix: '/api' } })
		).toThrow('needs a filter')
		const app = createApp(
			{ openapi: { prefix: '/ext', filter: () => true, docs: false } },
			null
		)
		expect((await app.request('/ext/echo?text=x')).status).toBe(200)
		expect((await app.request('/ext/spec.json')).status).toBe(404)
		expect((await app.request('/ext')).status).toBe(404)
	})

	test('timed adds the duration of work to the request timing', async () => {
		const timing: Record<string, number> = {}
		expect(await timed(timing, 'auth_ms', async () => 'user')).toBe('user')
		await expect(
			timed(timing, 'auth_ms', () => {
				throw new Error('no session')
			})
		).rejects.toThrow('no session')
		expect(timing.auth_ms).toBeGreaterThanOrEqual(0)
	})

	test('unmatched paths fall through to the app', async () => {
		const app = createApp()
		app.get('/api/custom', (c) => c.text('custom'))
		expect(await (await app.request('/api/custom')).text()).toBe('custom')
	})
})

describe('mountOrpc compression', () => {
	beforeEach(() => {
		slowGate = new Promise((resolve) => {
			releaseSlow = resolve
		})
	})
	const gzip = { 'accept-encoding': 'gzip, deflate' }
	const batch = captureStreamingBatch(['fast', 'slow'])
	const batchRequest = async (headers: Record<string, string> = gzip) => {
		const { path, headers: batchHeaders, body } = await batch
		return new Request(`http://localhost${path}`, {
			method: 'POST',
			headers: { ...batchHeaders, ...headers },
			body
		})
	}

	test('a batch stream is gzipped and delivers a result before a slower one', async () => {
		const response = await createApp().fetch(await batchRequest())
		expect(response.headers.get('content-encoding')).toBe('gzip')
		expect(response.headers.get('vary')).toContain('accept-encoding')

		const reader = response
			.body!.pipeThrough(new DecompressionStream('gzip'))
			.pipeThrough(new TextDecoderStream())
			.getReader()
		// The slow result is still pending, yet the fast one can be read already.
		let received = ''
		while (!received.includes('"unit"')) received += (await reader.read()).value
		expect(received).not.toContain('"done"')

		releaseSlow()
		while (!received.includes('"done"')) {
			const { value, done } = await reader.read()
			if (done) break
			received += value
		}
		expect(received).toContain('"done":true')
	})

	test('JSON is gzipped', async () => {
		const response = await createApp().request('/rpc/fast', {
			method: 'POST',
			headers: { ...gzip, 'content-type': 'application/json' },
			body: JSON.stringify({ json: null })
		})
		expect(response.headers.get('content-encoding')).toBe('gzip')
		const text = new TextDecoder().decode(
			Bun.gunzipSync(new Uint8Array(await response.arrayBuffer()))
		)
		expect(JSON.parse(text)).toMatchObject({
			json: { items: expect.any(Array) }
		})
	})

	test('a live event stream is not compressed', async () => {
		const response = await createApp().request('/rpc/ticks', {
			method: 'POST',
			headers: { ...gzip, 'content-type': 'application/json' },
			body: JSON.stringify({ json: null })
		})
		expect(response.headers.get('content-type')).toContain('text/event-stream')
		expect(response.headers.get('content-encoding')).toBeNull()
		await response.body?.cancel()
	})

	test('clients without gzip get the plain batch', async () => {
		const response = await createApp().fetch(await batchRequest({}))
		expect(response.headers.get('content-encoding')).toBeNull()
		releaseSlow()
		const text = await response.text()
		expect(text).toContain('"unit"')
		expect(text).toContain('"done":true')
	})

	test('compress: false turns it off', async () => {
		const response = await createApp({ compress: false }).fetch(
			await batchRequest()
		)
		expect(response.headers.get('content-encoding')).toBeNull()
		releaseSlow()
		expect(await response.text()).toContain('"done":true')
	})

	test('tiny JSON responses skip compression and Accept-Encoding gzip;q=0 is respected', async () => {
		const app = createApp()
		const tinyPromise = app.request('/rpc/slow', {
			method: 'POST',
			headers: { ...gzip, 'content-type': 'application/json' },
			body: JSON.stringify({ json: null })
		})
		releaseSlow()
		const tiny = await tinyPromise
		expect(tiny.headers.get('content-encoding')).toBeNull()
		expect(await tiny.json()).toEqual({ json: { done: true } })

		const rejected = await app.request('/rpc/fast', {
			method: 'POST',
			headers: {
				'accept-encoding': 'gzip;q=0, identity',
				'content-type': 'application/json'
			},
			body: JSON.stringify({ json: null })
		})
		expect(rejected.headers.get('content-encoding')).toBeNull()
	})
})

test('mountOrpc supports root rpcPrefix "/" and rejects invalid sseKeepAlive', async () => {
	const rootApp = new Hono()
	const ping = fn({
		name: 'root.ping',
		procedure: 'public',
		handler: () => 'ok'
	})
	mountOrpc(rootApp, { router: { ping }, rpcPrefix: '/' })
	const response = await rootApp.request('/ping', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ json: null })
	})
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ json: 'ok' })

	expect(() =>
		mountOrpc(new Hono(), {
			router: { ping },
			rpcPrefix: '/rpc',
			sseKeepAlive: 0
		})
	).toThrow(RangeError)
})

test('mountOrpc maxBodySize limits the RPC and the OpenAPI handler', async () => {
	const app = new Hono()
	const size = fn({
		name: 'limit.size',
		procedure: 'public',
		method: 'POST',
		path: '/size',
		input: z.object({ text: z.string() }),
		handler: ({ input }) => input.text.length
	})
	mountOrpc(app, {
		router: { size },
		rpcPrefix: '/rpc',
		maxBodySize: 256,
		openapi: { prefix: '/api', filter: () => true, docs: false }
	})
	const post = (path: string, body: unknown) =>
		app.request(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	const large = 'x'.repeat(512)

	const rpc = await post('/rpc/size', { json: { text: 'ok' } })
	expect(await rpc.json()).toEqual({ json: 2 })
	const rpcRefused = await post('/rpc/size', { json: { text: large } })
	expect(rpcRefused.status).toBe(413)
	expect(await rpcRefused.json()).toMatchObject({
		json: { code: 'PAYLOAD_TOO_LARGE' }
	})

	expect(await (await post('/api/size', { text: 'ok' })).json()).toBe(2)
	const restRefused = await post('/api/size', { text: large })
	expect(restRefused.status).toBe(413)
	expect(await restRefused.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })

	// A limit per procedure reaches the OpenAPI handler too.
	const perProcedure = new Hono()
	mountOrpc(perProcedure, {
		router: { size, other: size },
		maxBodySize: ({ path }) => (path[0] === 'size' ? 1024 : 256),
		openapi: { prefix: '/api', filter: () => true, docs: false },
		rpcPrefix: '/rpc'
	})
	const send = (path: string, body: unknown) =>
		perProcedure.request(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	expect((await send('/api/size', { text: large })).status).toBe(200)
	expect((await send('/rpc/size', { json: { text: large } })).status).toBe(200)
	expect((await send('/rpc/other', { json: { text: large } })).status).toBe(413)
})

test('formatServerTiming', () => {
	expect(
		formatServerTiming(10, { queue_ms: 1, auth_ms: 2.5, handler_ms: undefined })
	).toBe('total;dur=10.00, queue;dur=1.00, auth;dur=2.50')
})

test('pathnameOf matches URL pathname across relative, full and dot-segment URLs', () => {
	const cases = [
		'/',
		'/rpc/order/get',
		'/rpc/order/get?a=1#frag',
		'http://localhost:3000/rpc/order/get?x=1',
		'https://api.example.com',
		'http://localhost/rpc/../api/items',
		'/rpc/./items',
		'//example.com/rpc/items'
	]
	for (const url of cases) {
		expect(pathnameOf(url)).toBe(new URL(url, 'http://localhost').pathname)
	}
})

test('compressBytes and negotiateEncoding handle both sync (<=16KB) and async (>16KB) bodies', async () => {
	expect(negotiateEncoding('gzip;q=0.5, br;q=0.9')).toBe('br')
	expect(negotiateEncoding('gzip;q=0.9, br;q=0.5')).toBe('gzip')
	expect(negotiateEncoding('gzip;q=0.5, br;q=0.9')).toBe('br')

	const small = new TextEncoder().encode('hello world '.repeat(200))
	const large = new TextEncoder().encode('hello world '.repeat(2500))
	expect(small.byteLength).toBeLessThan(16 * 1024)
	expect(large.byteLength).toBeGreaterThan(16 * 1024)

	for (const payload of [small, large]) {
		const br = await compressBytes('br', payload)
		expect(zlib.brotliDecompressSync(br)).toEqual(Buffer.from(payload))
		const gz = await compressBytes('gzip', payload)
		expect(zlib.gunzipSync(gz)).toEqual(Buffer.from(payload))
	}
})

test('fitsUnderBytes conservatively bounds JSON byte length without false positives', () => {
	expect(fitsUnderBytes({ json: { id: 'abc', ok: true } }, 511)).toBe(true)
	// Matches oRPC's null-prototype serialized records (`Object.create(Object.create(null))`).
	const orpcNullRecord = Object.assign(Object.create(Object.create(null)), {
		id: 'abc',
		ok: true
	})
	expect(fitsUnderBytes({ json: orpcNullRecord, meta: undefined }, 511)).toBe(
		true
	)
	expect(fitsUnderBytes({ text: 'a'.repeat(100) }, 511)).toBe(false)
	// Control characters expand up to 6 bytes (\u0000) in JSON; 90 * 6 = 540 > 511.
	expect(fitsUnderBytes({ text: '\u0000'.repeat(90) }, 511)).toBe(false)
	expect(fitsUnderBytes({ at: new Date(0) }, 511)).toBe(false)
	expect(fitsUnderBytes({ toJSON: () => 'x'.repeat(1000) }, 511)).toBe(false)
})
