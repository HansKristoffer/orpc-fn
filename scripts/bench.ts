/**
 * Request-path benchmarks: what one call costs the server's CPU.
 *
 *   bun run bench                          this checkout, every scenario
 *   bun run bench --base ../orpc-fn-main   compared with another checkout
 *   bun run bench --only fetch --rounds 5 --runtime node --json out.json
 *
 * Both checkouts need `bun install` and `bun run build`. A round is a fresh
 * process that loads both and alternates short batches of each (A B B A), so
 * whatever else the machine does hits both within milliseconds. It reports
 * CPU time and not wall time: a busy machine deschedules a process, which
 * wall time counts and CPU time does not.
 *
 * `--base .` compares a checkout with itself, which shows the noise floor.
 * Keep checkouts out of `/tmp`: Bun scans every parent directory.
 */
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { Agent, createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

type Work = {
	/** One operation. Its result is checked once, before timing. */
	run: () => Promise<unknown>
	verify: (result: unknown) => void | Promise<void>
	close?: () => void
}

const { values: flags } = parseArgs({
	options: {
		base: { type: 'string' },
		only: { type: 'string' },
		rounds: { type: 'string', default: '5' },
		runtime: { type: 'string', default: 'bun,node' },
		json: { type: 'string' },
		/** Rounds that run side by side. */
		jobs: { type: 'string', default: '4' },
		/** Internal: measure one scenario in this process, per `--package`. */
		scenario: { type: 'string' },
		package: { type: 'string', multiple: true }
	}
})

const here = resolve(fileURLToPath(import.meta.url), '../..')

/** The headers Chrome sends with a same-origin `fetch` behind a proxy. */
const BROWSER_HEADERS: Record<string, string> = {
	accept: '*/*',
	'accept-encoding': 'gzip, deflate, br, zstd',
	'accept-language': 'en-US,en;q=0.9,da;q=0.8',
	'content-type': 'application/json',
	cookie: `session=${'a'.repeat(64)}; theme=dark; locale=en`,
	host: 'app.example.com',
	origin: 'https://app.example.com',
	referer: 'https://app.example.com/orders',
	'sec-ch-ua': '"Chromium";v="142", "Not=A?Brand";v="24"',
	'sec-ch-ua-mobile': '?0',
	'sec-ch-ua-platform': '"macOS"',
	'sec-fetch-dest': 'empty',
	'sec-fetch-mode': 'cors',
	'sec-fetch-site': 'same-origin',
	'user-agent':
		'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
	'x-forwarded-for': '203.0.113.7',
	'x-forwarded-proto': 'https'
}

type User = { id: string; permissions: string[] }

async function buildApp(root: string) {
	const load = (path: string) => import(pathToFileURL(resolve(root, path)).href)
	// The checkout's own peers: a second copy of `@orpc/server` fails its checks.
	const peer = createRequire(resolve(root, 'package.json'))
	const { ORPCError, os }: typeof import('@orpc/server') = await load(
		peer.resolve('@orpc/server')
	)
	const { z }: typeof import('zod') = await load(peer.resolve('zod'))
	const { createFn }: typeof import('../src/index.js') =
		await load('dist/index.js')

	const base = os.$context<{ user?: User }>()
	const { fn, createCall } = createFn({
		procedures: {
			public: base,
			protected: base.use(({ context, next }) => {
				if (!context.user) throw new ORPCError('UNAUTHORIZED')
				return next({ context: { user: context.user } })
			})
		},
		default: 'public',
		extras: () => ({ db: 'db' }),
		guards: {
			permission: (value: string, { context }) =>
				context.user?.permissions.includes(value) ?? false
		}
	})
	const order = z.object({
		id: z.string(),
		status: z.enum(['open', 'paid', 'shipped']),
		total: z.number(),
		customer: z.object({ id: z.string(), name: z.string() }),
		createdAt: z.date()
	})
	const row = (i: number) => ({
		id: `order-${i}`,
		status: 'paid' as const,
		total: 100 + i,
		customer: { id: `customer-${i}`, name: `Customer number ${i}` },
		createdAt: new Date(1_760_000_000_000 + i * 1000)
	})
	const rows = Array.from({ length: 50 }, (_, i) => row(i))
	const router = {
		ping: fn({ name: 'ping', handler: () => 'pong' }),
		order: {
			get: fn({
				name: 'order.get',
				procedure: 'protected',
				permission: 'order.read',
				input: z.object({ id: z.number() }),
				output: order,
				handler: ({ input }) => row(input.id)
			}),
			list: fn({
				name: 'order.list',
				procedure: 'protected',
				permission: 'order.read',
				input: z.object({ limit: z.number() }),
				output: z.array(order),
				handler: ({ input }) => rows.slice(0, input.limit)
			})
		}
	}
	const user: User = { id: 'user-1', permissions: ['order.read'] }
	return { load, peer, router, createCall, user }
}

type App = Awaited<ReturnType<typeof buildApp>>

function expect(ok: unknown, what: unknown): asserts ok {
	if (!ok) throw new Error(`benchmark got a wrong answer: ${String(what)}`)
}

const verifyOrder = (body: string) =>
	expect(JSON.parse(body).json.id === 'order-7', body)

function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = {}
): () => Request {
	const text = body === undefined ? undefined : JSON.stringify(body)
	const init = {
		method: 'POST',
		headers: {
			...BROWSER_HEADERS,
			...(text ? { 'content-length': String(Buffer.byteLength(text)) } : {}),
			...headers
		},
		...(text ? { body: text } : {})
	}
	return () => new Request(`https://app.example.com${path}`, init)
}

async function fetchHandler({ load, router, user }: App, options = {}) {
	const { createFetchHandler }: typeof import('../src/fetch.js') =
		await load('dist/fetch.js')
	return createFetchHandler({
		...options,
		router,
		rpcPrefix: '/api/rpc',
		context: (_request, base) => ({ ...base, user })
	})
}

/** The response as a client reads it, so a lazily built body is paid for. */
const fetched = async (
	app: App,
	request: () => Request,
	verify: (text: string, response: Response) => void,
	options?: object
): Promise<Work> => {
	const handler = await fetchHandler(app, options)
	return {
		run: async () => {
			const response = await handler(request())
			return [response, await response.arrayBuffer()]
		},
		verify: (result) => {
			const [response, bytes] = result as [Response, ArrayBuffer]
			verify(new TextDecoder().decode(bytes), response)
		}
	}
}

const batchOf = (size: number) =>
	Array.from({ length: size }, (_, id) => ({
		id: String(id),
		kind: 'request',
		json: {
			url: '/api/rpc/order/get',
			method: 'POST',
			headers: {},
			body: { json: { id: 7 } }
		}
	}))

const scenarios: Record<string, (app: App) => Promise<Work>> = {
	/** In-process: a handler calling another procedure. */
	call: async ({ createCall, router, user }) => {
		const call = createCall({ user })
		return {
			run: () => call(router.order.get, { id: 7 }),
			verify: (result) =>
				expect((result as { id: string }).id === 'order-7', result)
		}
	},
	/** The smallest HTTP call: nothing but the request path itself. */
	'fetch ping': (app) =>
		fetched(app, post('/api/rpc/ping', undefined), (text) =>
			expect(JSON.parse(text).json === 'pong', text)
		),
	/** Auth middleware, guard, extras, input and output schema. */
	'fetch get': (app) =>
		fetched(app, post('/api/rpc/order/get', { json: { id: 7 } }), verifyOrder),
	/** The same call with `maxBodySize` set. */
	'fetch get limit': (app) =>
		fetched(app, post('/api/rpc/order/get', { json: { id: 7 } }), verifyOrder, {
			maxBodySize: 1_000_000
		}),
	/** 50 rows with dates, for a client that takes no compression. */
	'fetch list': (app) =>
		fetched(
			app,
			post(
				'/api/rpc/order/list',
				{ json: { limit: 50 } },
				{ 'accept-encoding': 'identity' }
			),
			(text) => expect(JSON.parse(text).json.length === 50, text)
		),
	/** The same 50 rows, compressed with brotli. */
	'fetch list br': (app) =>
		fetched(
			app,
			post('/api/rpc/order/list', { json: { limit: 50 } }),
			(_, response) =>
				expect(response.headers.get('content-encoding') === 'br', response)
		),
	/** What `createRpcLink` sends when a page mounts 10 queries. */
	'fetch batch 10': (app) =>
		fetched(
			app,
			post('/api/rpc/order/get/__batch__', batchOf(10), {
				'orpc-batch': 'streaming',
				'accept-encoding': 'identity'
			}),
			(text) => expect(text.split('"order-7"').length === 11, text)
		),
	'hono get': async (app) => {
		const { mountOrpc }: typeof import('../src/hono.js') =
			await app.load('dist/hono.js')
		const { Hono }: typeof import('hono') = await app.load(
			app.peer.resolve('hono')
		)
		const hono = new Hono()
		mountOrpc(hono, {
			router: app.router,
			rpcPrefix: '/api/rpc',
			context: (_c, base) => ({ ...base, user: app.user })
		})
		const request = post('/api/rpc/order/get', { json: { id: 7 } })
		return {
			run: async () => (await hono.fetch(request())).text(),
			verify: (text) => verifyOrder(text as string)
		}
	},
	/** `Bun.serve` over a real socket, client included. */
	'serve get': (app) => overBun(app),
	'serve get limit': (app) => overBun(app, { maxBodySize: 1_000_000 }),
	/** `node:http` over a real socket, client included. */
	'node get': (app) => overNode(app),
	'node get limit': (app) => overNode(app, { maxBodySize: 1_000_000 })
}

async function overBun(app: App, options = {}): Promise<Work> {
	const handler = await fetchHandler(app, options)
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: handler })
	const init = {
		method: 'POST',
		headers: BROWSER_HEADERS,
		body: JSON.stringify({ json: { id: 7 } })
	}
	return {
		run: async () =>
			(await fetch(`${server.url}api/rpc/order/get`, init)).text(),
		verify: (text) => verifyOrder(text as string),
		close: () => server.stop(true)
	}
}

async function overNode(
	{ load, router, user }: App,
	options = {}
): Promise<Work> {
	const { createNodeHandler }: typeof import('../src/node.js') =
		await load('dist/node.js')
	const server = createServer(
		createNodeHandler({
			...options,
			router,
			rpcPrefix: '/api/rpc',
			context: (_request, base) => ({ ...base, user })
		})
	)
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
	const { port } = server.address() as { port: number }
	const body = JSON.stringify({ json: { id: 7 } })
	const agent = new Agent({ keepAlive: true, maxSockets: 1 })
	const target = {
		agent,
		port,
		host: '127.0.0.1',
		method: 'POST',
		path: '/api/rpc/order/get',
		headers: { ...BROWSER_HEADERS, 'content-length': body.length }
	}
	return {
		run: () =>
			new Promise((done, fail) => {
				httpRequest(target, (response) => {
					let text = ''
					response.setEncoding('utf8')
					response.on('data', (chunk) => {
						text += chunk
					})
					response.on('end', () => done(text))
				})
					.on('error', fail)
					.end(body)
			}),
		verify: (text) => verifyOrder(text as string),
		close: () => {
			agent.destroy()
			server.close()
		}
	}
}

const cpu = () => {
	const { user, system } = process.cpuUsage()
	return user + system
}

async function batch({ run }: Work, size: number): Promise<number> {
	const started = cpu()
	for (let i = 0; i < size; i++) await run()
	return (cpu() - started) / size
}

/** Per checkout, the CPU µs of one operation in each of `PAIRS` batches. */
async function measure(scenario: string, roots: string[]): Promise<number[][]> {
	const setup = scenarios[scenario]
	if (!setup) throw new Error(`unknown scenario ${scenario}`)
	const arms: { work: Work; samples: number[] }[] = []
	for (const root of roots) {
		const work = await setup(await buildApp(root))
		await work.verify(await work.run())
		arms.push({ work, samples: [] })
	}
	// Warm up until the JIT settles, then size a batch to its share of time.
	let perOp = 0
	for (let size = 32, spent = 0; spent < WARMUP_US; ) {
		for (const { work } of arms) perOp = await batch(work, size)
		spent += perOp * size
		if (perOp * size < BATCH_US) size *= 2
	}
	const size = Math.max(8, Math.round(BATCH_US / perOp))
	for (let pair = 0; pair < PAIRS; pair++) {
		// A B, B A, A B: neither checkout always runs first.
		for (const { work, samples } of pair % 2 ? arms.toReversed() : arms)
			samples.push(await batch(work, size))
	}
	for (const { work } of arms) {
		await work.verify(await work.run())
		work.close?.()
	}
	return arms.map(({ samples }) => samples)
}

const WARMUP_US = 600_000
const BATCH_US = 15_000
const PAIRS = 40

function median(values: number[]): number {
	const sorted = values.toSorted((a, b) => a - b)
	const middle = sorted.length >> 1
	return sorted.length % 2
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2
}

const run = promisify(execFile)

/** One round: a fresh process that measures `roots` against each other. */
async function round(
	runtime: string,
	scenario: string,
	roots: string[]
): Promise<number[][]> {
	const { stdout } = await run(
		runtime,
		[
			fileURLToPath(import.meta.url),
			'--scenario',
			scenario,
			...roots.flatMap((root) => ['--package', root])
		],
		{ env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 60_000 }
	)
	return JSON.parse(stdout.trim().split('\n').at(-1)!)
}

type Result = {
	runtime: string
	scenario: string
	/** CPU µs per operation, one median per round. */
	head: number[]
	base: number[]
	/** Per round, the median change in percent between paired batches. */
	change: number[]
}

function report({ runtime, scenario, base, head, change }: Result): string {
	const us = (value: number) => `${value.toFixed(1)} µs`.padStart(10)
	const name = `${runtime.padEnd(5)}${scenario.padEnd(16)}`
	if (!base.length) return `${name}${us(median(head))}`
	const percent = (value: number) =>
		`${value > 0 ? '+' : ''}${value.toFixed(1)}%`
	return `${name}${us(median(base))} -> ${us(median(head))}  ${percent(median(change)).padStart(7)}  (rounds ${percent(Math.min(...change))} to ${percent(Math.max(...change))})`
}

async function compare(): Promise<void> {
	const rounds = Number(flags.rounds)
	const base = flags.base && resolve(flags.base)
	const results: Result[] = flags.runtime.split(',').flatMap((runtime) =>
		Object.keys(scenarios)
			.filter((scenario) => runtime === 'bun' || !scenario.startsWith('serve'))
			.filter((scenario) => !flags.only || scenario.includes(flags.only))
			.map((scenario) => ({
				runtime,
				scenario,
				head: [],
				base: [],
				change: []
			}))
	)
	// Round by round, so every scenario is spread over the whole run.
	const queue = Array.from({ length: rounds }, () => results).flat()
	const worker = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const [head, before] = await round(
				next.runtime,
				next.scenario,
				base ? [here, base] : [here]
			)
			next.head.push(median(head!))
			if (!before) continue
			next.base.push(median(before))
			next.change.push(
				median(head!.map((value, i) => (value / before[i]! - 1) * 100))
			)
		}
	}
	await Promise.all(Array.from({ length: Number(flags.jobs) }, worker))
	console.log(`CPU time per operation, median of ${rounds} rounds`)
	for (const result of results) console.log(report(result))
	if (flags.json) writeFileSync(flags.json, JSON.stringify(results, null, '\t'))
}

if (flags.scenario) {
	const roots = (flags.package ?? [here]).map((root) => resolve(root))
	console.log(JSON.stringify(await measure(flags.scenario, roots)))
	process.exit(0)
}
await compare()
