// orpc-fn/fetch and orpc-fn/node share one suite, each over a real HTTP
// server: Bun.serve for the Fetch handler, node:http for the Node handler.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	request as httpRequest
} from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import zlib from 'node:zlib'
import { createORPCClient } from '@orpc/client'
import { ORPCError, os, type RouterClient } from '@orpc/server'
import {
	CORSHandlerPlugin,
	RequestCompressionHandlerPlugin,
	TimeoutHandlerPlugin
} from '@orpc/server/plugins'
import { z } from 'zod'
import { captureBatch } from '../tests/batch.js'
import { quiet } from '../tests/fixture.js'
import {
	createRpcLink,
	decodeRpcBatchResponse,
	encodeRpcBatchRequest
} from './client.js'
import { createFetchHandler, type FetchHandlerOptions, timed } from './fetch.js'
import { createFn } from './index.js'
import { createNodeHandler } from './node.js'
import type { RequestTiming } from './http/mount.js'
import { hasTag } from './meta.js'

type Ctx = {
	headers: Headers
	timing: RequestTiming
	resHeaders?: Headers
	user?: { id: string }
	/** What an app's context factory builds once per HTTP request. */
	built?: number
}
const publicProcedure = os.$context<Ctx>()
const protectedProcedure = publicProcedure.use(({ context, next }) => {
	if (!context.user) throw new ORPCError('UNAUTHORIZED')
	return next({ context: { user: context.user } })
})
const { fn, createRouter } = createFn({
	procedures: { public: publicProcedure, protected: protectedProcedure },
	default: 'public',
	logger: () => quiet
})

/** One per HTTP request: `scope` numbers the `run`, `calls` counts its procedures. */
const store = new AsyncLocalStorage<{
	requestId: string
	scope: number
	calls: number
}>()
let scopes = 0
let releaseSlow = () => {}
let slowGate = Promise.resolve()
const rows = Array.from({ length: 2000 }, (_, id) => ({
	id,
	name: `row ${id}`
}))

const router = createRouter({
	echo: fn({
		name: 'echo',
		method: 'GET',
		path: '/echo',
		tags: ['external'],
		input: z.object({ text: z.string() }),
		handler: ({ input }) => ({ text: input.text })
	}),
	me: fn({
		name: 'me',
		procedure: 'protected',
		handler: ({ context }) => ({ id: context.user.id })
	}),
	cached: fn({
		name: 'cached',
		method: 'GET',
		path: '/cached',
		tags: ['external'],
		handler: ({ context }) => {
			context.resHeaders?.set('cache-control', 'public, max-age=60')
			context.resHeaders?.set('cdn-cache-control', 'public, s-maxage=300')
			return { cached: true }
		}
	}),
	big: fn({ name: 'big', handler: () => ({ rows }) }),
	slow: fn({
		name: 'slow',
		handler: async () => {
			await slowGate
			return { done: true }
		}
	}),
	limited: fn({
		name: 'limited',
		method: 'GET',
		path: '/limited',
		tags: ['external'],
		errors: { RATE_LIMITED: {} },
		handler: () => {
			throw new ORPCError('RATE_LIMITED')
		}
	}),
	bigTagged: fn({
		name: 'bigTagged',
		handler: ({ context }) => {
			context.resHeaders?.set('etag', '"v1"')
			context.resHeaders?.set('accept-ranges', 'bytes')
			return { rows }
		}
	}),
	patchJson: fn({
		name: 'patchJson',
		handler: ({ context }) => {
			context.resHeaders?.set('content-type', 'application/json-patch+json')
			return { rows }
		}
	}),
	partial: fn({
		name: 'partial',
		handler: ({ context }) => {
			context.resHeaders?.set('content-range', 'bytes 0-99/200')
			return { rows }
		}
	}),
	upstream: fn({
		name: 'upstream',
		handler: () => {
			throw new ORPCError('UPSTREAM_DOWN')
		}
	}),
	crash: fn({
		name: 'crash',
		handler: () => {
			throw new Error('db down')
		}
	}),
	missing: fn({
		name: 'missing',
		handler: () => {
			throw new ORPCError('NOT_FOUND')
		}
	}),
	requestId: fn({
		name: 'requestId',
		handler: async () => {
			await new Promise((resolve) => setTimeout(resolve, 1))
			return store.getStore()?.requestId ?? null
		}
	}),
	scope: fn({
		name: 'scope',
		handler: async ({ context }) => {
			await new Promise((resolve) => setTimeout(resolve, 1))
			const scope = store.getStore()
			if (scope) scope.calls++
			return {
				built: context.built ?? null,
				scope: scope?.scope ?? null,
				calls: scope?.calls ?? null
			}
		}
	}),
	upload: fn({
		name: 'upload',
		input: z.object({ file: z.instanceof(File) }),
		handler: async ({ input }) => ({
			name: input.file.name,
			type: input.file.type,
			text: await input.file.text()
		})
	}),
	download: fn({
		name: 'download',
		input: z.object({ text: z.string() }),
		handler: ({ input }) =>
			new File([input.text], 'export.csv', { type: 'text/csv' })
	}),
	ticks: fn({
		name: 'ticks',
		stream: true,
		handler: async function* () {
			yield 1
		}
	})
})
type Router = typeof router
type Options = Omit<
	FetchHandlerOptions<Router>,
	'router' | 'context' | 'queueMs' | 'rpcPrefix'
> & {
	context?: (
		request: Request | IncomingMessage,
		base: { headers: Headers; timing: RequestTiming }
	) => Ctx | Response | Promise<Ctx | Response>
}
type Served = { url: string; close(): Promise<void> }

/** Each adapter served for real, optionally inside `store.run` per request. */
const adapters: Array<{
	name: 'fetch' | 'node'
	serve(options: Options, withStore?: boolean): Promise<Served>
}> = [
	{
		name: 'fetch',
		async serve(options, withStore) {
			const handler = createFetchHandler({
				router,
				rpcPrefix: '/rpc',
				...options
			})
			const server = Bun.serve({
				port: 0,
				fetch: (request) =>
					withStore
						? store.run(
								{
									requestId: request.headers.get('x-request-id') ?? '',
									scope: ++scopes,
									calls: 0
								},
								() => handler(request)
							)
						: handler(request)
			})
			return {
				url: server.url.origin,
				close: async () => {
					await server.stop(true)
				}
			}
		}
	},
	{
		name: 'node',
		async serve(options, withStore) {
			const handler = createNodeHandler({
				router,
				rpcPrefix: '/rpc',
				...options
			})
			const server = createServer((req, res) => {
				const run = () => handler(req, res)
				void (withStore
					? store.run(
							{
								requestId: String(req.headers['x-request-id'] ?? ''),
								scope: ++scopes,
								calls: 0
							},
							run
						)
					: run())
			})
			await new Promise<void>((resolve) =>
				server.listen(0, '127.0.0.1', resolve)
			)
			const { port } = server.address() as AddressInfo
			return {
				url: `http://127.0.0.1:${port}`,
				close: () =>
					new Promise<void>((resolve) => {
						server.closeAllConnections()
						server.close(() => resolve())
					})
			}
		}
	}
]

type RawResponse = {
	status: number
	headers: IncomingHttpHeaders
	body: Buffer
}

/** node:http client: the bytes as sent, nothing decompressed. */
function raw(
	url: string,
	init: {
		method?: string
		headers?: Record<string, string>
		body?: string
		/** Send the body without a content-length. */
		chunked?: boolean
		/** The body is binary, as a latin1 string. */
		latin1?: boolean
	} = {}
): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			url,
			{ method: init.method ?? 'POST', headers: init.headers },
			(res) => {
				const chunks: Buffer[] = []
				res.on('data', (chunk: Buffer) => chunks.push(chunk))
				res.on('end', () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks)
					})
				)
				res.on('error', reject)
			}
		)
		req.on('error', reject)
		const body =
			init.body !== undefined && init.latin1
				? Buffer.from(init.body, 'latin1')
				: init.body
		if (init.chunked && body !== undefined) req.write(body)
		req.end(init.chunked ? undefined : body)
	})
}

/** Writes `request` to the socket as it is, and reads until the server is done. */
function rawSocket(url: string, request: string): Promise<string> {
	return new Promise((resolve) => {
		const { hostname, port } = new URL(url)
		let received = ''
		const socket = connect(Number(port), hostname, () => socket.write(request))
		socket.on('data', (chunk) => {
			received += chunk
		})
		// A server that refuses early may reset after its answer; 'close' follows.
		socket.on('error', () => {})
		socket.on('close', () => resolve(received))
	})
}

/** A streaming response, decompressed as its chunks arrive. */
function openStream(
	url: string,
	init: { headers: Record<string, string>; body: string | Uint8Array }
): Promise<{
	headers: IncomingHttpHeaders
	readUntil(text: string): Promise<string>
}> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			url,
			{ method: 'POST', headers: init.headers },
			(res) => {
				const encoding = res.headers['content-encoding']
				const decoded =
					encoding === 'br'
						? res.pipe(zlib.createBrotliDecompress())
						: encoding === 'gzip'
							? res.pipe(zlib.createGunzip())
							: res
				let received = ''
				const waiters: Array<() => void> = []
				decoded.on('data', (chunk: Buffer) => {
					received += chunk.toString()
					for (const waiter of waiters.splice(0)) waiter()
				})
				resolve({
					headers: res.headers,
					readUntil: async (text) => {
						while (!received.includes(text))
							await new Promise<void>((wake) => waiters.push(wake))
						return received
					}
				})
			}
		)
		req.on('error', reject)
		req.end(init.body)
	})
}

const rpcBody = (json: unknown = null) => JSON.stringify({ json })
const decodeText = (response: RawResponse) => {
	const encoding = response.headers['content-encoding']
	const body =
		encoding === 'br'
			? zlib.brotliDecompressSync(response.body)
			: encoding === 'gzip'
				? zlib.gunzipSync(response.body)
				: response.body
	return body.toString()
}
const decode = (response: RawResponse) => JSON.parse(decodeText(response))

for (const adapter of adapters) {
	describe(`orpc-fn/${adapter.name}`, () => {
		const servers: Served[] = []
		const serve = async (options: Options = {}, withStore = false) => {
			const served = await adapter.serve(options, withStore)
			servers.push(served)
			return served.url
		}
		afterEach(async () => {
			await Promise.all(servers.splice(0).map((served) => served.close()))
		})
		beforeEach(() => {
			slowGate = new Promise((resolve) => {
				releaseSlow = resolve
			})
		})

		test('createRpcLink round-trip: a single call and a batch in one request', async () => {
			const url = await serve()
			let requests = 0
			const client: RouterClient<Router> = createORPCClient(
				createRpcLink({
					origin: url,
					url: '/rpc',
					fetch: (input, init) => {
						requests++
						return fetch(input, init)
					}
				})
			)
			expect(await client.big()).toEqual({ rows })
			expect(requests).toBe(1)
			releaseSlow()
			const [echo, big, slow] = await Promise.all([
				client.echo({ text: 'hi' }),
				client.big(),
				client.slow()
			])
			expect(echo).toEqual({ text: 'hi' })
			expect(big.rows).toHaveLength(2000)
			expect(slow).toEqual({ done: true })
			expect(requests).toBe(2)
		})

		test('the context factory builds the context or answers itself', async () => {
			const url = await serve({
				context: (_request, base) =>
					base.headers.get('authorization') === 'Bearer ok'
						? { ...base, user: { id: 'user-1' } }
						: base.headers.has('x-deny')
							? new Response('nope', {
									status: 401,
									headers: [
										['set-cookie', 'a=1'],
										['set-cookie', 'b=2']
									]
								})
							: base
			})
			const ok = await raw(`${url}/rpc/me`, {
				headers: {
					authorization: 'Bearer ok',
					'content-type': 'application/json'
				},
				body: rpcBody()
			})
			expect(decode(ok)).toEqual({ json: { id: 'user-1' } })
			const anonymous = await raw(`${url}/rpc/me`, {
				headers: { 'content-type': 'application/json' },
				body: rpcBody()
			})
			expect(anonymous.status).toBe(401)
			const denied = await raw(`${url}/rpc/me`, {
				headers: { 'x-deny': '1' },
				body: rpcBody()
			})
			expect(denied.status).toBe(401)
			expect(denied.body.toString()).toBe('nope')
			expect(denied.headers['set-cookie']).toEqual(['a=1', 'b=2'])
		})

		test('procedures set Cache-Control and CDN-Cache-Control through resHeaders', async () => {
			const url = await serve({
				openapi: { prefix: '/api', filter: hasTag('external') }
			})
			for (const response of [
				await raw(`${url}/rpc/cached`, {
					headers: { 'content-type': 'application/json' },
					body: rpcBody()
				}),
				await raw(`${url}/api/cached`, { method: 'GET' })
			]) {
				expect(response.status).toBe(200)
				expect(response.headers['cache-control']).toBe('public, max-age=60')
				expect(response.headers['cdn-cache-control']).toBe(
					'public, s-maxage=300'
				)
			}
			const plain = await raw(`${url}/api/echo?text=x`, { method: 'GET' })
			expect(decode(plain)).toEqual({ text: 'x' })
			expect(plain.headers['cache-control']).toBeUndefined()
		})

		test('Server-Timing reports total, timed() work and handler time', async () => {
			const url = await serve({
				context: async (_request, base) => ({
					...base,
					user: await timed(base.timing, 'auth_ms', async () => ({
						id: 'user-1'
					}))
				})
			})
			const response = await raw(`${url}/rpc/me`, {
				headers: { 'content-type': 'application/json' },
				body: rpcBody()
			})
			expect(response.headers['server-timing']).toMatch(
				/^total;dur=[\d.]+, auth;dur=[\d.]+, handler;dur=[\d.]+$/
			)
			expect(response.headers['access-control-expose-headers']).toContain(
				'Server-Timing'
			)
			const off = await serve({ serverTiming: false })
			const untimed = await raw(`${off}/rpc/me`, { body: rpcBody() })
			expect(untimed.headers['server-timing']).toBeUndefined()
		})

		test('a streamed batch claims no total: its header is written when the first result is ready', async () => {
			const url = await serve()
			const batch = await captureBatch(['big', 'slow'])
			const stream = await openStream(`${url}${batch.path}`, {
				headers: batch.headers,
				body: batch.body
			})
			// The response has started while `slow` is still running.
			expect(stream.headers['server-timing']).toMatch(/^first;dur=[\d.]+$/)
			releaseSlow()
			await stream.readUntil('"done":true')

			// A buffered batch starts when every call is done, so it has both.
			const buffered = await raw(`${url}${batch.path}`, {
				headers: { ...batch.headers, 'orpc-batch': 'buffered' },
				body: Buffer.from(batch.body).toString()
			})
			expect(buffered.headers['server-timing']).toMatch(
				/^total;dur=[\d.]+, handler;dur=[\d.]+$/
			)
		})

		test('overlapping work is timed once: handler and timed() report wall-clock, within the total', async () => {
			const url = await serve()
			const batch = await captureBatch(['slow', 'slow', 'slow'])
			setTimeout(releaseSlow, 20)
			const response = await raw(`${url}${batch.path}`, {
				headers: { ...batch.headers, 'orpc-batch': 'buffered' },
				body: Buffer.from(batch.body).toString()
			})
			const header = String(response.headers['server-timing'])
			const metric = (name: string) =>
				Number(new RegExp(`${name};dur=([\\d.]+)`).exec(header)?.[1])
			// Three calls waited the same 20 ms: summed, handler would be 3x the total.
			expect(metric('handler')).toBeGreaterThan(5)
			expect(metric('handler')).toBeLessThanOrEqual(metric('total'))

			// What a batch does with a memoised check: every call awaits one promise.
			let token: Promise<string> | undefined
			const timing: RequestTiming = {}
			const started = performance.now()
			const verify = () =>
				(token ??= new Promise((resolve) =>
					setTimeout(() => resolve('user'), 20)
				))
			await Promise.all([
				timed(timing, 'auth_ms', verify),
				timed(timing, 'auth_ms', verify),
				timed(timing, 'auth_ms', verify)
			])
			const elapsed = performance.now() - started
			expect(timing.auth_ms).toBeGreaterThan(5)
			expect(timing.auth_ms).toBeLessThanOrEqual(elapsed + 0.01)
			// Work that does not overlap still adds up.
			await timed(timing, 'auth_ms', verify)
			await timed(timing, 'other_ms', verify)
			expect(timing.auth_ms).toBeLessThanOrEqual(
				performance.now() - started + 0.01
			)
			expect(timing.other_ms).toBeGreaterThanOrEqual(0)
		})

		test('large JSON is compressed with brotli or gzip as the client accepts', async () => {
			const url = await serve()
			const call = (acceptEncoding?: string) =>
				raw(`${url}/rpc/big`, {
					headers: {
						'content-type': 'application/json',
						...(acceptEncoding ? { 'accept-encoding': acceptEncoding } : {})
					},
					body: rpcBody()
				})
			const plainSize = JSON.stringify({ json: { rows } }).length
			const br = await call('gzip, deflate, br')
			expect(br.headers['content-encoding']).toBe('br')
			expect(br.headers.vary).toContain('accept-encoding')
			expect(Number(br.headers['content-length'])).toBe(br.body.byteLength)
			expect(br.body.byteLength).toBeLessThan(plainSize / 4)
			expect(decode(br)).toEqual({ json: { rows } })

			const gzip = await call('gzip')
			expect(gzip.headers['content-encoding']).toBe('gzip')
			expect(decode(gzip)).toEqual({ json: { rows } })
			// The higher q wins; q=0 refuses.
			for (const [accept, encoding] of [
				['gzip;q=0.5, br;q=0.9', 'br'],
				['gzip;q=0.9, br;q=0.5', 'gzip'],
				['gzip;q=0, identity', undefined]
			] as const)
				expect((await call(accept)).headers['content-encoding']).toBe(encoding)

			const identity = await call()
			expect(identity.headers['content-encoding']).toBeUndefined()
			expect(identity.body.byteLength).toBe(plainSize)

			const tiny = await raw(`${url}/rpc/echo`, {
				headers: {
					'content-type': 'application/json',
					'accept-encoding': 'br'
				},
				body: rpcBody({ text: 'x' })
			})
			expect(tiny.headers['content-encoding']).toBeUndefined()
			expect(decode(tiny)).toEqual({ json: { text: 'x' } })

			const off = await serve({ compress: false })
			const uncompressed = await raw(`${off}/rpc/big`, {
				headers: { 'accept-encoding': 'br' },
				body: rpcBody()
			})
			expect(uncompressed.headers['content-encoding']).toBeUndefined()
		})

		for (const encoding of ['br', 'gzip'] as const) {
			test(`a ${encoding} batch stream delivers a result before a slower one`, async () => {
				const url = await serve()
				const batch = await captureBatch(['big', 'slow'])
				const stream = await openStream(`${url}${batch.path}`, {
					headers: { ...batch.headers, 'accept-encoding': encoding },
					body: batch.body
				})
				expect(stream.headers['content-encoding']).toBe(encoding)
				expect(stream.headers['content-length']).toBeUndefined()
				// The slow result is still pending, yet the fast one is readable.
				expect(await stream.readUntil('"row 1999"')).not.toContain('"done"')
				releaseSlow()
				expect(await stream.readUntil('"done":true')).toContain('"done":true')
			})
		}

		test('a buffered batch with a file is compressed whole, its framing kept', async () => {
			const url = await serve()
			const batch = await captureBatch(['big', ['download', { text: 'x,y' }]], {
				mode: 'buffered'
			})
			const response = await raw(`${url}${batch.path}`, {
				headers: { ...batch.headers, 'accept-encoding': 'br' },
				body: Buffer.from(batch.body).toString('latin1'),
				latin1: true
			})
			expect(response.headers['content-type']).toBe(
				'application/vnd.orpc.batch'
			)
			expect(response.headers['content-encoding']).toBe('br')
			expect(response.headers['standard-server']).toBe('file')
			expect(Number(response.headers['content-length'])).toBe(
				response.body.byteLength
			)
			const text = decodeText(response)
			expect(text).toContain('"row 1999"')
			expect(text).toContain('x,y')
		})

		test('live event streams stay uncompressed and unbuffered', async () => {
			const url = await serve()
			const response = await raw(`${url}/rpc/ticks`, {
				headers: {
					'accept-encoding': 'br',
					'content-type': 'application/json'
				},
				body: rpcBody()
			})
			expect(response.headers['content-type']).toContain('text/event-stream')
			expect(response.headers['content-encoding']).toBeUndefined()
			expect(response.headers['cache-control']).toBe('no-cache')
			expect(response.headers['x-accel-buffering']).toBe('no')
			expect(response.body.toString()).toContain('data: {"json":1}')
		})

		test('onError sees unexpected errors only', async () => {
			const onError = mock(() => {})
			const url = await serve({ onError })
			const crash = await raw(`${url}/rpc/crash`, { body: rpcBody() })
			expect(crash.status).toBe(500)
			expect(decode(crash).json.code).toBe('INTERNAL_SERVER_ERROR')
			expect(JSON.stringify(decode(crash))).not.toContain('db down')
			expect(
				(await raw(`${url}/rpc/missing`, { body: rpcBody() })).status
			).toBe(404)
			expect(onError).toHaveBeenCalledTimes(1)
			expect(onError.mock.calls[0]).toMatchObject([
				expect.objectContaining({ message: 'db down' }),
				{ url: '/rpc/crash', method: 'POST' }
			])
		})

		test('errorStatusMap sets statuses and decides what reaches onError', async () => {
			const onError = mock(() => {})
			const url = await serve({
				onError,
				errorStatusMap: { RATE_LIMITED: 429, UPSTREAM_DOWN: 502 }
			})
			const limited = await raw(`${url}/rpc/limited`, { body: rpcBody() })
			expect(limited.status).toBe(429)
			const upstream = await raw(`${url}/rpc/upstream`, { body: rpcBody() })
			expect(upstream.status).toBe(502)
			// The common map still applies to codes the app did not map.
			const missing = await raw(`${url}/rpc/missing`, { body: rpcBody() })
			expect(missing.status).toBe(404)
			expect(onError).toHaveBeenCalledTimes(1)
			expect(onError.mock.calls[0]).toMatchObject([
				expect.objectContaining({ code: 'UPSTREAM_DOWN' }),
				{ url: '/rpc/upstream', method: 'POST' }
			])
		})

		test('an isExpectedError that throws falls back to the default rule', async () => {
			const onError = mock(
				(_error: unknown, _request: { url: string; method: string }) => {}
			)
			const url = await serve({
				onError,
				errorStatusMap: { UPSTREAM_DOWN: 502 },
				isExpectedError: () => {
					throw new Error('broken rule')
				}
			})
			for (const path of ['crash', 'missing', 'upstream'])
				await raw(`${url}/rpc/${path}`, { body: rpcBody() })
			expect(onError.mock.calls.map(([, request]) => request)).toEqual([
				{ url: '/rpc/crash', method: 'POST' },
				{ url: '/rpc/upstream', method: 'POST' }
			])
		})

		test('AsyncLocalStorage around the handler reaches procedures, batched or not', async () => {
			const url = await serve({}, true)
			const client: RouterClient<Router> = createORPCClient(
				createRpcLink({
					origin: url,
					url: '/rpc',
					headers: { 'x-request-id': 'req-42' }
				})
			)
			expect(await client.requestId()).toBe('req-42')
			expect(
				await Promise.all([client.requestId(), client.requestId()])
			).toEqual(['req-42', 'req-42'])
		})

		// An app memoises per-request work (one token verification per batch)
		// on what the factory creates, and reads request state from the scope.
		test.each(['streaming', 'buffered'] as const)(
			'a %s batch builds the context once, inside the one AsyncLocalStorage scope around the handler',
			async (mode) => {
				let built = 0
				const builtIn: Array<number | null> = []
				const url = await serve(
					{
						context: (_request, base) => {
							builtIn.push(store.getStore()?.scope ?? null)
							return { ...base, built: ++built }
						}
					},
					true
				)
				let requests = 0
				const client: RouterClient<Router> = createORPCClient(
					createRpcLink({
						origin: url,
						url: '/rpc',
						batch: { mode },
						fetch: (input, init) => {
							requests++
							return fetch(input, init)
						}
					})
				)

				const batch = await Promise.all([
					client.scope(),
					client.scope(),
					client.scope()
				])
				expect(requests).toBe(1)
				expect(built).toBe(1)
				const scope = builtIn[0] ?? null
				expect(scope).toBeNumber()
				expect(batch.map((result) => result.built)).toEqual([1, 1, 1])
				expect(batch.map((result) => result.scope)).toEqual([
					scope,
					scope,
					scope
				])
				// Every call counted into the same store object, not a copy per call.
				expect(batch.map((result) => result.calls).sort()).toEqual([1, 2, 3])

				// The next HTTP request gets a context and a scope of its own.
				const alone = await client.scope()
				expect(requests).toBe(2)
				expect(alone).toEqual({ built: 2, scope: builtIn[1] ?? null, calls: 1 })
				expect(builtIn[1]).not.toBe(scope)
			}
		)

		test('a buffered batch answers once, as one JSON array', async () => {
			const url = await serve()
			const responses: Array<string | null> = []
			const client: RouterClient<Router> = createORPCClient(
				createRpcLink({
					origin: url,
					url: '/rpc',
					batch: { mode: 'buffered' },
					fetch: async (input, init) => {
						const response = await fetch(input, init)
						responses.push(response.headers.get('content-type'))
						return response
					}
				})
			)
			releaseSlow()
			const [echo, slow, missing] = await Promise.allSettled([
				client.echo({ text: 'hi' }),
				client.slow(),
				client.missing()
			])
			expect(echo).toEqual({ status: 'fulfilled', value: { text: 'hi' } })
			expect(slow).toEqual({ status: 'fulfilled', value: { done: true } })
			expect(missing).toMatchObject({
				status: 'rejected',
				reason: { code: 'NOT_FOUND' }
			})
			expect(responses).toEqual(['application/json'])
		})

		test('maxBodySize answers 413 to a larger body, measured or declared, alone or batched', async () => {
			const url = await serve({
				maxBodySize: 1024,
				plugins: [new CORSHandlerPlugin()]
			})
			const json = {
				'content-type': 'application/json',
				origin: 'https://app.test'
			}
			const small = rpcBody({ text: 'ok' })
			const large = rpcBody({ text: 'x'.repeat(2048) })

			const accepted = await raw(`${url}/rpc/echo`, {
				headers: json,
				body: small
			})
			expect(decode(accepted)).toEqual({ json: { text: 'ok' } })

			for (const chunked of [false, true]) {
				const refused = await raw(`${url}/rpc/echo`, {
					headers: json,
					body: large,
					chunked
				})
				expect(refused.status).toBe(413)
				expect(decode(refused).json).toMatchObject({
					code: 'PAYLOAD_TOO_LARGE'
				})
			}

			// A batch is one request: its calls fit one by one, not together.
			const part = { text: 'x'.repeat(400) }
			const batch = encodeRpcBatchRequest([
				{ url: '/rpc/echo', input: part },
				{ url: '/rpc/echo', input: part },
				{ url: '/rpc/echo', input: part }
			])
			const refusedBatch = await raw(`${url}/rpc/echo/__batch__`, {
				headers: { ...json, 'orpc-batch': 'buffered' },
				body: batch
			})
			expect(refusedBatch.status).toBe(413)
			expect(decode(refusedBatch).json).toMatchObject({
				code: 'PAYLOAD_TOO_LARGE'
			})
			// A browser on another origin can still read the refusal.
			expect(refusedBatch.headers['access-control-allow-origin']).toBe('*')
			// The link gives every call of that batch the error, not a parse failure.
			const client: RouterClient<Router> = createORPCClient(
				createRpcLink({ origin: url, url: '/rpc' })
			)
			const calls = await Promise.allSettled([
				client.echo(part),
				client.echo(part),
				client.echo(part)
			])
			for (const call of calls)
				expect(call).toMatchObject({
					status: 'rejected',
					reason: { code: 'PAYLOAD_TOO_LARGE' }
				})

			const unlimited = await serve()
			const answered = await raw(`${unlimited}/rpc/echo/__batch__`, {
				headers: { ...json, 'orpc-batch': 'buffered' },
				body: batch
			})
			expect(answered.status).toBe(207)
			expect(decodeRpcBatchResponse(decodeText(answered))).toEqual([
				{ id: '1', status: 200, output: part },
				{ id: '2', status: 200, output: part },
				{ id: '3', status: 200, output: part }
			])
		})

		// The body is read before any auth, so the limit is all that guards a
		// public procedure: no URL, header or encoding may get a body past it.
		test('maxBodySize as a function limits each procedure; a batch and a chunked body find no way around it', async () => {
			const asked: Array<string | null> = []
			const url = await serve({
				maxBodySize: ({ procedure, path }) => {
					asked.push(procedure ? path.join('.') : null)
					return path.join('.') === 'download' ? 8192 : 1024
				}
			})
			const json = { 'content-type': 'application/json' }
			const body = (bytes: number) => rpcBody({ text: 'x'.repeat(bytes) })
			const post = (path: string, bytes: number, chunked = false) =>
				raw(`${url}/rpc/${path}`, { headers: json, body: body(bytes), chunked })

			// The same body fits the procedure with the larger limit only.
			expect((await post('download', 4096)).status).toBe(200)
			expect((await post('echo', 4096)).status).toBe(413)
			expect((await post('download', 16_384)).status).toBe(413)
			expect(asked).toEqual(['download', 'echo', 'download'])

			// Without a content-length the bytes are counted as they arrive.
			expect((await post('download', 4096, true)).status).toBe(200)
			expect((await post('echo', 4096, true)).status).toBe(413)
			expect((await post('download', 16_384, true)).status).toBe(413)

			// A batch is matched by its header whatever its URL, so the URL of
			// the generous procedure buys a batch nothing.
			asked.length = 0
			const batch = encodeRpcBatchRequest([
				{ url: '/rpc/echo', input: { text: 'x'.repeat(2048) } },
				{ url: '/rpc/requestId' }
			])
			for (const chunked of [false, true]) {
				const smuggled = await raw(`${url}/rpc/download`, {
					headers: { ...json, 'orpc-batch': 'buffered' },
					body: batch,
					chunked
				})
				expect(smuggled.status).toBe(413)
				expect(decode(smuggled).json).toMatchObject({
					code: 'PAYLOAD_TOO_LARGE'
				})
			}
			expect(asked).toEqual([null, null])

			// A batch under the limit for no procedure runs, each call unasked.
			const small = await raw(`${url}/rpc/download/__batch__`, {
				headers: { ...json, 'orpc-batch': 'buffered' },
				body: encodeRpcBatchRequest([
					{ url: '/rpc/echo', input: { text: 'a' } }
				])
			})
			expect(decodeRpcBatchResponse(decodeText(small))).toEqual([
				{ id: '1', status: 200, output: { text: 'a' } }
			])
		})

		// A body its content-length proves small is read without counting, so
		// the headers that prove it must not be something a client can fake.
		test('maxBodySize holds when the framing headers lie', async () => {
			const url = await serve({
				maxBodySize: 1024,
				plugins: [new RequestCompressionHandlerPlugin()]
			})
			const large = rpcBody({ text: 'x'.repeat(4096) })
			const head = [
				'POST /rpc/echo HTTP/1.1',
				'Host: localhost',
				'Content-Type: application/json',
				'Connection: close'
			]
			const chunks = `${large.length.toString(16)}\r\n${large}\r\n0\r\n\r\n`
			const lies: [headers: string[], body: string][] = [
				[['Content-Length: 20'], large],
				[['Content-Length: 20', 'Transfer-Encoding: chunked'], chunks],
				[['Transfer-Encoding: chunked', 'Content-Length: 20'], chunks],
				[['Content-Length: 20', `Content-Length: ${large.length}`], large]
			]
			for (const [headers, body] of lies) {
				const answer = await rawSocket(
					url,
					`${[...head, ...headers].join('\r\n')}\r\n\r\n${body}`
				)
				expect(answer).toMatch(/^HTTP\/1\.1 4(00|13) /)
			}

			// Its content-length is the compressed size: 4 KB arrive as 60 bytes.
			const bomb = zlib.gzipSync(large).toString('latin1')
			expect(bomb.length).toBeLessThan(1024)
			const refused = await raw(`${url}/rpc/echo`, {
				headers: {
					'content-type': 'application/json',
					'content-encoding': 'gzip'
				},
				body: bomb,
				latin1: true
			})
			expect(refused.status).toBe(413)
		})

		test('maxBodySize counts only a body its headers do not prove small', async () => {
			const Original = globalThis.TransformStream
			let counted = 0
			globalThis.TransformStream = class<I, O> extends Original<I, O> {
				constructor(...args: ConstructorParameters<typeof Original<I, O>>) {
					super(...args)
					counted++
				}
			}
			try {
				for (const maxBodySize of [1024, () => 1024]) {
					const url = await serve({ maxBodySize })
					const send = (chunked: boolean) =>
						raw(`${url}/rpc/echo`, {
							headers: { 'content-type': 'application/json' },
							body: rpcBody({ text: 'ok' }),
							chunked
						})
					counted = 0
					expect(decode(await send(false))).toEqual({ json: { text: 'ok' } })
					expect(counted).toBe(0)
					expect(decode(await send(true))).toEqual({ json: { text: 'ok' } })
					expect(counted).toBe(1)
				}
			} finally {
				globalThis.TransformStream = Original
			}
		})

		test('a maxBodySize function that returns no usable limit refuses the request', async () => {
			const onError = mock(() => {})
			const url = await serve({
				onError,
				maxBodySize: ({ path }) =>
					path[0] === 'echo' ? Number.NaN : Number.POSITIVE_INFINITY
			})
			const json = { 'content-type': 'application/json' }
			const refused = await raw(`${url}/rpc/echo`, {
				headers: json,
				body: rpcBody({ text: 'x' })
			})
			expect(refused.status).toBe(500)
			expect(onError).toHaveBeenCalledTimes(1)
			// Infinity lifts the limit for that procedure.
			const unlimited = await raw(`${url}/rpc/download`, {
				headers: json,
				body: rpcBody({ text: 'x'.repeat(100_000) })
			})
			expect(unlimited.status).toBe(200)
		})

		test('files round-trip: upload a File, download a Blob', async () => {
			const url = await serve()
			const client: RouterClient<Router> = createORPCClient(
				createRpcLink({ origin: url, url: '/rpc', batch: false })
			)
			const file = new File(['a,b\n1,2'], 'data.csv', { type: 'text/csv' })
			expect(await client.upload({ file })).toEqual({
				name: 'data.csv',
				type: 'text/csv',
				text: 'a,b\n1,2'
			})
			const downloaded = await client.download({ text: 'x,y' })
			expect(downloaded).toBeInstanceOf(Blob)
			expect(await downloaded.text()).toBe('x,y')
			expect((downloaded as File).name).toBe('export.csv')
		})

		test('the OpenAPI mount serves REST routes, the spec and docs', async () => {
			const url = await serve({
				errorStatusMap: { RATE_LIMITED: 429 },
				openapi: {
					prefix: '/api',
					filter: hasTag('external'),
					info: { title: 'Admin API', version: '1.0.0' }
				}
			})
			const spec = await raw(`${url}/api/spec.json`, {
				method: 'GET',
				headers: { 'accept-encoding': 'br' }
			})
			// The spec is a JSON file: compressed, still named for download.
			expect(spec.headers['content-encoding']).toBe('br')
			expect(spec.headers['content-disposition']).toContain('Admin API.json')
			const doc = decode(spec)
			expect(Object.keys(doc.paths)).toEqual(['/echo', '/cached', '/limited'])
			// errorStatusMap flows into the generated spec so it agrees with the server.
			expect(doc.paths['/limited'].get.responses['429']).toBeDefined()
			const docs = await raw(`${url}/api`, { method: 'GET' })
			expect(docs.headers['content-type']).toContain('text/html')
			expect((await raw(`${url}/api/big`, { method: 'GET' })).status).toBe(404)
		})

		test('several OpenAPI surfaces, docs pages with their own specs, and an error body with its status', async () => {
			const url = await serve({
				errorStatusMap: { RATE_LIMITED: 429 },
				openapi: [
					{ prefix: '/internal', filter: () => true, docs: false },
					{
						prefix: '/v1',
						filter: hasTag('external'),
						spec: { version: '3.1.1' },
						errorResponseBodyEncoder: (error, status) => ({
							...error.toJSON(),
							status
						}),
						docs: [
							{
								path: '/customer',
								specPath: '/customer/spec.json',
								filter: (_procedure, path) => path[0] === 'echo',
								info: { title: 'Customer API', version: '1.0.0' }
							},
							{ info: { title: 'External API', version: '1.0.0' } }
						]
					}
				]
			})
			const customer = decode(
				await raw(`${url}/v1/customer/spec.json`, { method: 'GET' })
			)
			expect(customer.openapi).toBe('3.1.1')
			expect(customer.info.title).toBe('Customer API')
			expect(Object.keys(customer.paths)).toEqual(['/echo'])
			const external = decode(
				await raw(`${url}/v1/spec.json`, { method: 'GET' })
			)
			expect(external.info.title).toBe('External API')
			expect(Object.keys(external.paths)).toEqual([
				'/echo',
				'/cached',
				'/limited'
			])
			const page = await raw(`${url}/v1/customer`, { method: 'GET' })
			expect(page.headers['content-type']).toContain('text/html')
			// The REST error body carries the status, under errorStatusMap.
			const limited = await raw(`${url}/v1/limited`, { method: 'GET' })
			expect(limited.status).toBe(429)
			expect(decode(limited)).toMatchObject({
				code: 'RATE_LIMITED',
				status: 429
			})
			// The other surface keeps oRPC's body, and serves routes /v1 does not.
			const internal = await raw(`${url}/internal/limited`, { method: 'GET' })
			expect(internal.status).toBe(429)
			expect(decode(internal).status).toBeUndefined()
			expect(
				(await raw(`${url}/internal/spec.json`, { method: 'GET' })).status
			).toBe(404)
			// RPC errors keep oRPC's own format, which its client decodes.
			const rpc = await raw(`${url}/rpc/limited`, { body: rpcBody() })
			expect(decode(rpc).json.status).toBeUndefined()
		})

		test('compression weakens strong ETags, skips content-range and deduplicates exposed headers', async () => {
			const url = await serve({
				plugins: [
					new CORSHandlerPlugin({ exposeHeaders: ['Server-Timing', 'X-Other'] })
				]
			})
			const tagged = await raw(`${url}/rpc/bigTagged`, {
				headers: { 'accept-encoding': 'gzip', origin: 'https://app.test' },
				body: rpcBody()
			})
			expect(tagged.headers['content-encoding']).toBe('gzip')
			expect(tagged.headers.etag).toBe('W/"v1"')
			expect(tagged.headers['accept-ranges']).toBeUndefined()
			expect(tagged.headers['access-control-expose-headers']).toBe(
				'Server-Timing, X-Other'
			)

			const partial = await raw(`${url}/rpc/partial`, {
				headers: { 'accept-encoding': 'gzip' },
				body: rpcBody()
			})
			expect(partial.headers['content-encoding']).toBeUndefined()
			expect(partial.headers['content-range']).toBe('bytes 0-99/200')
		})

		test('compressed JSON of another JSON type keeps its body hint', async () => {
			const url = await serve()
			const plain = await raw(`${url}/rpc/patchJson`, { body: rpcBody() })
			const compressed = await raw(`${url}/rpc/patchJson`, {
				headers: { 'accept-encoding': 'gzip' },
				body: rpcBody()
			})
			expect(compressed.headers['content-encoding']).toBe('gzip')
			expect(compressed.headers['content-type']).toBe(
				plain.headers['content-type']
			)
			expect(compressed.headers['standard-server']).toBe(
				plain.headers['standard-server']
			)
			expect(decode(compressed)).toEqual(decode(plain))
		})

		test('requests outside the prefixes or matching no procedure get a 404', async () => {
			const url = await serve()
			const outside = await raw(`${url}/elsewhere`, { method: 'GET' })
			expect(outside.status).toBe(404)
			const unknown = await raw(`${url}/rpc/nope`, { body: rpcBody() })
			expect(unknown.status).toBe(404)
		})
	})
}

describe('adapter-specific behaviour', () => {
	test('SignalSyncHandlerPlugin aborts procedure signal when a streaming response is cancelled', async () => {
		let signalAborted!: () => void
		const aborted = new Promise<void>((resolve) => {
			signalAborted = resolve
		})
		const stream = fn({
			name: 'stream.cancel',
			stream: true,
			handler: async function* ({ signal }) {
				signal?.addEventListener('abort', () => signalAborted(), { once: true })
				yield 1
				await aborted
			}
		})
		const handler = createFetchHandler({
			router: createRouter({ stream }),
			rpcPrefix: '/rpc'
		})
		const response = await handler(
			new Request('http://localhost/rpc/stream', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: rpcBody()
			})
		)
		const reader = response.body!.getReader()
		await reader.read()
		await reader.cancel()
		await aborted
	})

	test('createFetchHandler hands the Request to the context factory and validates options', async () => {
		const seen: string[] = []
		const handler = createFetchHandler({
			router,
			rpcPrefix: '/rpc',
			context: (request, base) => {
				seen.push(new URL(request.url).pathname)
				return base
			}
		})
		const response = await handler(
			new Request('http://localhost/rpc/echo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: rpcBody({ text: 'a' })
			})
		)
		expect(await response.json()).toEqual({ json: { text: 'a' } })
		expect(seen).toEqual(['/rpc/echo'])
		// A spread can lose both; the types require one of them.
		const spread: object = {}
		expect(() =>
			createFetchHandler({ router, ...(spread as { rpcPrefix: '/rpc' }) })
		).toThrow('rpcPrefix or openapi')
		// @ts-expect-error a handler must serve RPC, OpenAPI or both
		expect(() => createNodeHandler({ router })).toThrow('rpcPrefix or openapi')
		for (const maxBodySize of [0, -1, Number.POSITIVE_INFINITY, Number.NaN])
			expect(() =>
				createNodeHandler({ router, rpcPrefix: '/rpc', maxBodySize })
			).toThrow(RangeError)
		expect(() =>
			createFetchHandler({
				router,
				rpcPrefix: '/rpc',
				// @ts-expect-error publishing routes over REST is an explicit choice
				openapi: { prefix: '/api' }
			})
		).toThrow('needs a filter')
	})

	test('createNodeHandler compresses around headers middleware set on res', async () => {
		const handler = createNodeHandler({ router, rpcPrefix: '/rpc' })
		const server = createServer((req, res) => {
			// What Express's cors() or a no-transform policy set before the handler.
			res.setHeader('vary', 'Origin')
			if (req.headers['x-no-transform'])
				res.setHeader('cache-control', 'no-transform')
			void handler(req, res)
		})
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		try {
			const compressed = await raw(`${url}/rpc/big`, {
				headers: { 'accept-encoding': 'br' },
				body: rpcBody()
			})
			expect(compressed.headers['content-encoding']).toBe('br')
			expect(compressed.headers.vary).toBe('Origin, accept-encoding')
			expect(decode(compressed)).toEqual({ json: { rows } })

			const kept = await raw(`${url}/rpc/big`, {
				headers: { 'accept-encoding': 'br', 'x-no-transform': '1' },
				body: rpcBody()
			})
			expect(kept.headers['content-encoding']).toBeUndefined()
			expect(decode(kept)).toEqual({ json: { rows } })
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	})

	test('createNodeHandler: Express-style next, parsed bodies and context errors', async () => {
		const seen: IncomingMessage[] = []
		const handler = createNodeHandler({
			router,
			rpcPrefix: '/rpc',
			context: (req, base) => {
				seen.push(req)
				if (req.headers['x-fail']) throw new Error('auth backend down')
				return base
			}
		})
		const next = mock((_error?: unknown) => {})
		const server = createServer(async (req, res) => {
			// What express.json() or Next's bodyParser leave behind.
			if (req.headers['x-pre-parsed']) {
				const chunks: Buffer[] = []
				for await (const chunk of req) chunks.push(chunk as Buffer)
				Object.assign(req, {
					body: JSON.parse(Buffer.concat(chunks).toString())
				})
			}
			await handler(req, res, (error) => {
				next(error)
				res.writeHead(error ? 500 : 418).end()
			})
		})
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		try {
			const parsed = await raw(`${url}/rpc/echo`, {
				headers: { 'content-type': 'application/json', 'x-pre-parsed': '1' },
				body: rpcBody({ text: 'parsed' })
			})
			expect(decode(parsed)).toEqual({ json: { text: 'parsed' } })
			expect(seen[0]?.url).toBe('/rpc/echo')

			expect((await raw(`${url}/other`, { method: 'GET' })).status).toBe(418)
			expect(next).toHaveBeenLastCalledWith(undefined)

			const failed = await raw(`${url}/rpc/echo`, {
				headers: { 'x-fail': '1' },
				body: rpcBody({ text: 'x' })
			})
			expect(failed.status).toBe(500)
			expect(next.mock.lastCall?.[0]).toBeInstanceOf(Error)
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	})

	test('createFetchHandler skips onError on aborted requests (including custom reasons) but still reports TimeoutHandlerPlugin timeouts', async () => {
		const slow = fn({
			name: 'slow',
			handler: ({ signal }) =>
				new Promise<string>((_resolve, reject) => {
					if (signal?.aborted) {
						reject(signal.reason)
						return
					}
					signal?.addEventListener('abort', () => reject(signal.reason), {
						once: true
					})
				})
		})
		const onError = mock(
			(_error: unknown, _request: { url: string; method: string }) => {}
		)
		const handler = createFetchHandler({
			router: createRouter({ slow }),
			rpcPrefix: '/rpc',
			onError,
			// Custom rule returning false: aborts are still skipped ahead of it.
			isExpectedError: () => false,
			plugins: [new TimeoutHandlerPlugin({ timeout: 30 })]
		})

		// 1. Client disconnects with a custom abort reason before timeout fires.
		const customReason = new Error('browser closed tab')
		const ac = new AbortController()
		const abortedReq = new Request('http://test.local/rpc/slow', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({}),
			signal: ac.signal
		})
		const abortedResponse = handler(abortedReq)
		ac.abort(customReason)
		await abortedResponse
		expect(onError).not.toHaveBeenCalled()

		// 2. Server TimeoutHandlerPlugin aborts with TimeoutError: still reported to onError.
		const timedOutReq = new Request('http://test.local/rpc/slow', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({})
		})
		const timedOutRes = await handler(timedOutReq)
		expect(timedOutRes.status).toBe(500)
		expect(onError).toHaveBeenCalledTimes(1)
		expect((onError.mock.calls[0]?.[0] as Error)?.name).toBe('TimeoutError')
	})
})
