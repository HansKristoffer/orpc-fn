// Shared by orpc-fn/fetch, orpc-fn/node and orpc-fn/hono: the options, the
// per-request context, the oRPC handler wiring and response compression.
// Each adapter only adds its runtime's handler classes.
import type {
	OpenAPIDocument,
	OpenAPIGeneratorGenerateOptions,
	OpenAPIVersion
} from '@orpc/openapi'
import {
	type AnyORPCError,
	type AnyProcedure,
	type AnyRouter,
	type Context,
	type InferRouterInitialContext,
	ORPCError,
	onError as orpcOnError
} from '@orpc/server'
import {
	BatchHandlerPlugin,
	RequestLimitHandlerPlugin,
	ResponseHeadersHandlerPlugin,
	SignalSyncHandlerPlugin
} from '@orpc/server/plugins'
import type {
	StandardHandlerHandleResult,
	StandardHandlerOptions,
	StandardHandlerPlugin,
	StandardHandlerRoutingInterceptorOptions
} from '@orpc/server/standard'
import {
	AUDIT_CALL_META,
	type AuditCallMeta,
	isAuditEnabled
} from '../audit/bridge.js'
import { COMMON_ERROR_STATUSES } from '../compatibility.js'
import {
	classifyExpected,
	errorStatusOf,
	isAbortError,
	isExpectedWithStatusMap
} from '../expected-client-error.js'
import {
	compressResponse,
	hasHeaderToken,
	type NodeResponse,
	negotiateEncoding
} from './compression.js'
import { allOf, type ProcedureFilter } from '../meta.js'
import type { OpenApiComponents } from '../openapi.js'
import {
	enterOverlap,
	type InvocationTiming,
	leaveOverlap,
	newOverlap,
	type Overlap,
	REQUEST_TIMING
} from '../timing.js'

/** Per-request timings in ms, sent as Server-Timing beside the total and handler time. */
export type RequestTiming = Record<string, number>

const timedWork = new WeakMap<RequestTiming, Map<string, Overlap>>()

/**
 * Run `work` and add its duration to `timing[key]` (rounded to 0.01 ms),
 * whether it resolves or throws: `await timed(context.timing, 'auth_ms', () => getSession(headers))`.
 *
 * Work under one key that overlaps is counted once, as wall-clock: the
 * calls of a batch that await one memoised session lookup report that
 * lookup's duration, not it times the number of calls. The time is added
 * when the last overlapping work ends.
 */
export async function timed<T>(
	timing: RequestTiming,
	key: string,
	work: () => T | Promise<T>
): Promise<T> {
	let keys = timedWork.get(timing)
	if (!keys) {
		keys = new Map()
		timedWork.set(timing, keys)
	}
	let overlap = keys.get(key)
	if (!overlap) {
		overlap = newOverlap()
		keys.set(key, overlap)
	}
	enterOverlap(overlap)
	try {
		return await work()
	} finally {
		const elapsed = leaveOverlap(overlap)
		if (overlap.active === 0)
			timing[key] = (timing[key] ?? 0) + Math.round(elapsed * 100) / 100
	}
}

/** What every request starts with; the default context when `context` is omitted. */
export type BaseContext = { headers: Headers; timing: RequestTiming }

/**
 * Builds the router's initial context from the runtime's request. Return a
 * `Response` to answer (e.g. 401) instead.
 */
export type ContextFactory<Arg, R extends AnyRouter> = (
	request: Arg,
	base: BaseContext
) =>
	| InferRouterInitialContext<R>
	| Response
	| Promise<InferRouterInitialContext<R> | Response>

/** `context` is optional only when the base context already satisfies the router. */
export type ContextOption<Arg, R extends AnyRouter> =
	BaseContext extends InferRouterInitialContext<R>
		? { context?: ContextFactory<Arg, R> }
		: { context: ContextFactory<Arg, R> }

export type Path = `/${string}`
type Plugin<T extends Context> = StandardHandlerPlugin<T>
type RoutingInterceptorOptions<T extends Context> =
	StandardHandlerRoutingInterceptorOptions<T> & {
		next(
			options?: StandardHandlerRoutingInterceptorOptions<T>
		): Promise<StandardHandlerHandleResult>
	}

type StandardHandlerMatchedResponse = Extract<
	StandardHandlerHandleResult,
	{ matched: true }
>['response']

type OpenApiInfo = { title: string; version: string; description?: string }

/** What a docs page shows. On a surface, the defaults for its pages. */
type OpenApiPageFields = {
	/** The document's `info`, also the docs page's title. */
	info?: OpenApiInfo
	/**
	 * Spec generator options, e.g. `version: '3.1.1'`. Document fields go in
	 * `base`: `{ base: { components: { securitySchemes }, security } }`. A
	 * page's keys replace the surface's.
	 */
	spec?: Omit<OpenAPIGeneratorGenerateOptions<OpenAPIVersion>, 'filter'>
	/**
	 * Named `components.schemas`, listed even when no route refers to them
	 * (see `generateOpenApiDocument` in `orpc-fn/openapi`).
	 */
	components?: OpenApiComponents
	/**
	 * Serve this document instead of generating one, e.g. one the app
	 * finishes itself: `() => generateOpenApiDocument(router, { ... })`.
	 * Called once, on the first request for the docs or the spec, and again
	 * after a failure.
	 */
	document?: () => AnyOpenApiDocument | Promise<AnyOpenApiDocument>
}

type AnyOpenApiDocument = OpenAPIDocument<OpenAPIVersion>

/** One API reference page of an OpenAPI surface, with its own spec. */
export type OpenApiDocsPage = OpenApiPageFields & {
	/** The page, relative to the surface's `prefix` (default '/'). */
	path?: Path
	/** Its spec JSON, relative to `prefix` (default '/spec.json'). */
	specPath?: Path
	/**
	 * The routes it lists, within the surface's `filter` (default: all the
	 * surface serves), e.g. `hasTag('customer-api')`.
	 */
	filter?: ProcedureFilter
}

/** One OpenAPI (REST) handler under `prefix`, with its docs pages. */
export type OpenApiMountOptions<R extends AnyRouter> = OpenApiPageFields & {
	prefix: Path
	/** The docs page, relative to `prefix` (default '/'); the spec is at `/spec.json`. */
	docsPath?: Path
	/**
	 * false: serve the REST routes without docs. An array: several pages,
	 * each with its own path, filter and spec; the surface's `info`,
	 * `spec`, `components` and `document` are their defaults:
	 * `[{ path: '/customer', specPath: '/customer/spec.json', filter: hasTag('customer') }, {}]`.
	 */
	docs?: boolean | readonly OpenApiDocsPage[]
	/**
	 * The procedures to publish (also filters the spec), e.g.
	 * `hasTag('external')`. Required, so publishing is a choice;
	 * `() => true` publishes every route.
	 */
	filter: ProcedureFilter
	/** Turn JSON strings back into `Date`s etc. for `z.date()` inputs. */
	smartCoercion?: boolean
	/**
	 * The body of an error response, in place of oRPC's `{ defined, code,
	 * message, data }`; `status` is what the response answers with, under
	 * `errorStatusMap`. Document it with `spec.errorResponseBodySchema`:
	 * `(error, status) => ({ ...error.toJSON(), status })`.
	 */
	errorResponseBodyEncoder?: (error: AnyORPCError, status: number) => unknown
	plugins?: Plugin<InferRouterInitialContext<R>>[]
}

/** What a `maxBodySize` function is asked about. */
export type BodyLimitRequest = {
	/**
	 * The procedure the request calls. Undefined when the body is read
	 * before a procedure is matched, which is how a batch is read.
	 */
	procedure: AnyProcedure | undefined
	/** Its router path, `['order', 'get']`; empty without a procedure. */
	path: readonly string[]
}

/**
 * A request body limit in bytes, or a function that returns one per
 * request; `Infinity` from the function lifts the limit for that request.
 */
export type MaxBodySize = number | ((request: BodyLimitRequest) => number)

/** How the oRPC handlers are built, the same in every runtime. */
export type HandlerConfig<R extends AnyRouter> = {
	router: R
	/** Serve the RPC handler (oRPC's `RPCLink`) here. Omit to skip it. */
	rpcPrefix?: Path
	/**
	 * Serve the OpenAPI (REST) handler and its Scalar docs here; an array
	 * serves several surfaces, each with its own prefix and filter. Needs
	 * the optional peers `@orpc/openapi`, `@orpc/json-schema` and
	 * `@orpc/zod`, loaded on the first request to `prefix`.
	 */
	openapi?: OpenApiMountOptions<R> | readonly OpenApiMountOptions<R>[]
	/** Collapse parallel RPC calls into one HTTP request. Default: true (25 calls). */
	batch?: boolean | { maxSize: number }
	/**
	 * The largest request body accepted, in bytes; a larger one answers 413
	 * `PAYLOAD_TOO_LARGE` (oRPC's `RequestLimitHandlerPlugin`, on the RPC
	 * and OpenAPI handlers). A batch is measured as the one request it is.
	 * Default: no limit, so set it where nothing in front of the handler
	 * limits the body, e.g. a Next.js API route with `bodyParser: false`.
	 * A declared `content-length` is trusted, since an HTTP server enforces
	 * it: keep it true on a `Request` you build or whose body you replace.
	 *
	 * A function gives each procedure its own limit:
	 * `({ path }) => (path.join('.') === 'import.upload' ? 10_000_000 : 1_000_000)`.
	 * A batch is read before its calls are known, so it is asked about with
	 * no procedure and gets the limit that answer gives.
	 */
	maxBodySize?: MaxBodySize
	/** Add a Server-Timing header from the request timing. Default: true */
	serverTiming?: boolean
	/**
	 * Compress JSON responses and batches (brotli or gzip, as the client
	 * accepts), flushing a streamed batch after every result. Event streams
	 * are left alone. Default: true
	 */
	compress?: boolean
	/** SSE keep-alive comments every N ms (default 15000), or false. */
	sseKeepAlive?: boolean | number
	/**
	 * Extra RPC handler plugins. CORS is set up once: Hono's `cors()` on a
	 * Hono app, oRPC's `CORSHandlerPlugin` here otherwise. A cross-origin
	 * client with batching needs `orpc-batch` in its allowed headers.
	 */
	plugins?: Plugin<InferRouterInitialContext<R>>[]
	/**
	 * Unexpected procedure errors (oRPC turns thrown errors into responses, so
	 * the framework's error handler never sees them). Expected client errors
	 * are skipped.
	 */
	onError?: (error: unknown, request: { url: string; method: string }) => void
	/**
	 * HTTP status per error code, over oRPC's common map:
	 * `{ RATE_LIMITED: 429 }`. oRPC 2 errors carry no status, and codes it
	 * does not know answer 400. A code mapped to 5xx reaches `onError`.
	 */
	errorStatusMap?: Record<string, number>
	/**
	 * Default: `isExpectedClientError` under `errorStatusMap`, which also
	 * accepts any error the route's `createFn({ isExpectedError })` classified
	 * as expected. Cancellations (`isAbortError`) are always skipped ahead of
	 * this rule.
	 */
	isExpectedError?: (error: unknown) => boolean
}

/**
 * Options every mount adapter shares. `Arg` is what the context factory gets
 * (a Hono context, a `Request`, an `IncomingMessage`), `Req` what `queueMs` gets.
 */
export type MountOptions<R extends AnyRouter, Arg, Req> = ContextOption<
	Arg,
	R
> &
	HandlerConfig<R> & {
		/** Rewrite request headers before they reach the context (see `normalizeExpoOrigin`). */
		normalizeHeaders?: (headers: Headers) => Headers
		/**
		 * Time spent before the handler ran, reported as `queue`. Default: time
		 * since `markRequestArrival`, when the server marked the request.
		 */
		queueMs?: (request: Req) => number | undefined
	}

/** Where a standalone handler serves: RPC, OpenAPI or both, at least one. */
export type MountTarget<R extends AnyRouter> =
	| { rpcPrefix: Path; openapi?: HandlerConfig<R>['openapi'] }
	| {
			rpcPrefix?: Path
			openapi: NonNullable<HandlerConfig<R>['openapi']>
	  }

const arrivals = new WeakMap<object, number>()

/** @internal Shared implementation of each adapter's `markRequestArrival`. */
export function markArrival(request: object): void {
	arrivals.set(request, performance.now())
}

/** @internal Shared implementation of each adapter's `msSinceRequestArrival`. */
export function msSinceArrival(request: object): number | undefined {
	const arrivedAt = arrivals.get(request)
	return arrivedAt === undefined ? undefined : performance.now() - arrivedAt
}

/**
 * Expo native sends `expo-origin` but not `origin`; copy it so cookie-based
 * auth (e.g. Better Auth) sees the origin.
 */
export function normalizeExpoOrigin(raw: Headers): Headers {
	const expo = raw.get('expo-origin')
	if (!expo || raw.get('origin')) return raw
	const headers = new Headers(raw)
	headers.set('origin', expo)
	return headers
}

export function formatServerTiming(
	totalMs: number,
	timing: Record<string, number | undefined>
): string {
	let result = `total;dur=${totalMs.toFixed(2)}`
	for (const key in timing) {
		const value = timing[key]
		if (value !== undefined) {
			const name = key.endsWith('_ms') ? key.slice(0, -3) : key
			result += `, ${name};dur=${value.toFixed(2)}`
		}
	}
	return result
}

/** Fast pathname extraction for ordinary HTTP URLs and relative paths; falls back to `new URL`. */
export function pathnameOf(url: string): string {
	let start: number
	if (url.charCodeAt(0) === 47 /* '/' */) {
		if (url.charCodeAt(1) === 47 /* '//' */) {
			return new URL(url, 'http://localhost').pathname
		}
		start = 0
	} else {
		const scheme = url.indexOf('://')
		if (scheme === -1) return new URL(url, 'http://localhost').pathname
		start = url.indexOf('/', scheme + 3)
		if (start === -1) return '/'
	}
	let end = url.length
	const query = url.indexOf('?', start)
	if (query !== -1 && query < end) end = query
	const hash = url.indexOf('#', start)
	if (hash !== -1 && hash < end) end = hash
	const slice = url.slice(start, end)
	if (slice.includes('..') || slice.includes('\\') || slice.includes('/./')) {
		return new URL(url, 'http://localhost').pathname
	}
	return slice
}

/** Builds a pre-normalized prefix predicate so per-request checks avoid regex and string allocations. */
export function prefixMatcher(prefix: Path): (path: string) => boolean {
	const base = prefix.replace(/\/+$/, '')
	if (base === '') return () => true
	const baseWithSlash = `${base}/`
	return (path) => path === base || path.startsWith(baseWithSlash)
}

const MOUNT_REQUEST = Symbol('orpc-fn.mountRequest')
type MountRequest = {
	started: number
	timing: RequestTiming
	headers: Headers
	remoteAddress?: string
	/** Lazily allocated once per HTTP request when an audited procedure reads it. */
	correlationId?: string
	/** Set when the body exceeded `maxBodySize` (see {@link bodyLimitPlugin}). */
	bodyTooLarge?: boolean
	node?: NodeResponse
	/** The procedure matched before the body was read, for a per-procedure limit. */
	bodyLimitFor?: BodyLimitRequest
}

const mountRequestOf = (context: Context): MountRequest | undefined =>
	(context as Record<symbol, unknown>)[MOUNT_REQUEST] as
		| MountRequest
		| undefined

/**
 * Builds the context for one request: the base context, the app's factory
 * and the timing state Server-Timing reads. A `Response` means the factory
 * answered the request itself.
 */
export async function createRequestContext<R extends AnyRouter, Arg>(
	options: Pick<MountOptions<R, Arg, never>, 'context' | 'normalizeHeaders'>,
	request: Arg,
	rawHeaders: Headers,
	queueMs: number | undefined,
	node?: {
		remoteAddress: string | undefined
		response: NodeResponse
	}
): Promise<InferRouterInitialContext<R> | Response> {
	const timing: RequestTiming = {}
	if (queueMs !== undefined) timing.queue_ms = Math.round(queueMs * 100) / 100
	const started = performance.now()

	const headers = options.normalizeHeaders
		? options.normalizeHeaders(rawHeaders)
		: rawHeaders
	const invocation: InvocationTiming = {
		procedureMs: 0,
		running: newOverlap()
	}
	const mountRequest: MountRequest = { started, timing, headers }
	if (node) {
		if (node.remoteAddress !== undefined)
			mountRequest.remoteAddress = node.remoteAddress
		mountRequest.node = node.response
	}
	if (!options.context) {
		return {
			headers,
			timing,
			[REQUEST_TIMING]: invocation,
			[MOUNT_REQUEST]: mountRequest
		} as unknown as InferRouterInitialContext<R>
	}
	const context = await options.context(request, { headers, timing })
	if (context instanceof Response) return context

	// The symbols ride along with the app's context; oRPC passes them through.
	return {
		...context,
		[REQUEST_TIMING]: invocation,
		[MOUNT_REQUEST]: mountRequest
	} as InferRouterInitialContext<R>
}

/** The bodies oRPC sends as `text/event-stream`; a `ReadableStream` goes out as raw bytes. */
function isEventIterator(body: unknown): boolean {
	return (
		typeof body === 'object' &&
		body !== null &&
		typeof (body as { [Symbol.asyncIterator]?: unknown })[
			Symbol.asyncIterator
		] === 'function' &&
		!(body instanceof ReadableStream)
	)
}

/**
 * A `streaming` batch answers when its first result is ready and sends the
 * rest as they finish, so its headers are written before its work is done.
 */
function isStreamedBatch<T extends Context>(
	{ request }: StandardHandlerRoutingInterceptorOptions<T>,
	response: StandardHandlerMatchedResponse
): boolean {
	const mode = request.headers['orpc-batch']
	return (
		(Array.isArray(mode) ? mode.at(-1) : mode) === 'streaming' &&
		response.body instanceof ReadableStream
	)
}

/** Server-Timing for a response whose work is not finished: the time to its first result. */
function formatFirstResult(firstMs: number, queueMs: number | undefined) {
	const first = `first;dur=${firstMs.toFixed(2)}`
	return queueMs === undefined
		? first
		: `${first}, queue;dur=${queueMs.toFixed(2)}`
}

const flattenHeader = (value: string | string[] | undefined) =>
	typeof value === 'object' ? value.join(', ') : value

function exposeHeader(
	existing: string | string[] | undefined,
	name: string
): string {
	if (existing === undefined) return name
	const flat = Array.isArray(existing) ? existing.join(', ') : existing
	if (!flat.trim()) return name
	if (hasHeaderToken(flat, name.toLowerCase())) return flat
	return `${flat}, ${name}`
}

/**
 * Adds Server-Timing to the final response, for SSE disables proxy
 * buffering so keep-alive comments reach the edge (empty `:` lines are
 * otherwise easy for nginx/Fastly to hold until an idle kill), and
 * compresses it. It works on oRPC's standard response, before any runtime
 * writes it, so both runtimes and every handler (RPC, OpenAPI, the docs)
 * share it.
 */
function mountPlugin<T extends Context>(
	serverTiming: boolean,
	compress: boolean,
	statusMap: Record<string, number> | undefined
): Plugin<T> {
	return {
		name: 'orpc-fn:mount',
		// Initialized last, so its interceptor wraps every other plugin's
		// (each prepends its own), CORS and batching included.
		after: ['~cors', '~batch', '~response-headers', '~tracing'],
		init(options) {
			const routing = async (
				interceptor: RoutingInterceptorOptions<T>
			): Promise<StandardHandlerHandleResult> => {
				const result = await interceptor.next()
				if (!result.matched) return result

				const request = mountRequestOf(interceptor.context)
				let response = request?.bodyTooLarge
					? bodyTooLargeResponse(result.response, statusMap)
					: result.response
				const isSse = isEventIterator(response.body)
				if ((serverTiming && request) || isSse) {
					const headers = { ...response.headers }
					if (serverTiming && request) {
						const invocation = (interceptor.context as Record<symbol, unknown>)[
							REQUEST_TIMING
						] as InvocationTiming | undefined
						const elapsed = performance.now() - request.started
						headers['server-timing'] = isStreamedBatch(interceptor, response)
							? // Its calls are still running: only what is already final.
								formatFirstResult(elapsed, request.timing.queue_ms)
							: invocation === undefined
								? formatServerTiming(elapsed, request.timing)
								: `${formatServerTiming(elapsed, request.timing)}, handler;dur=${invocation.procedureMs.toFixed(2)}`
						headers['access-control-expose-headers'] = exposeHeader(
							headers['access-control-expose-headers'],
							'Server-Timing'
						)
					}
					if (isSse) {
						headers['cache-control'] = 'no-cache'
						headers['x-accel-buffering'] = 'no'
					}
					response = { ...response, headers }
				}

				const encoding =
					compress && !isSse && interceptor.request.method !== 'HEAD'
						? negotiateEncoding(
								flattenHeader(interceptor.request.headers['accept-encoding'])
							)
						: undefined
				if (encoding)
					response = await compressResponse(response, encoding, request?.node)
				return response === result.response
					? result
					: { matched: true, response }
			}
			return {
				...options,
				routingInterceptors: [routing, ...(options.routingInterceptors ?? [])]
			}
		}
	}
}

const MAX_BODY_LIMITERS = 256

/**
 * Whether the headers already prove a body of at most `limit` bytes. An HTTP
 * server ends the body at its `content-length`, or refuses the request, so
 * a declared length needs no counting. Not with `transfer-encoding`, which
 * overrides the length, or `content-encoding`, where it is the compressed one.
 */
function declaresAtMost(
	limit: number,
	headers: StandardHandlerRoutingInterceptorOptions<Context>['request']['headers']
): boolean {
	const length = headers['content-length']
	return (
		typeof length === 'string' &&
		/^\d+$/.test(length) &&
		Number(length) <= limit &&
		headers['transfer-encoding'] === undefined &&
		headers['content-encoding'] === undefined
	)
}

/**
 * oRPC's `RequestLimitHandlerPlugin`, for the bodies that need it: it pipes
 * a body through a counting stream and a second `Response`, which makes a
 * small call about half as expensive again. A body whose headers prove it
 * fits is read as if there were no limit. The limit is decided at the first
 * read: by then a single call has its procedure, and a batch (matched by
 * header alone) has none.
 */
function bodyLimitPlugin<T extends Context>(
	maxBodySize: MaxBodySize
): Plugin<T> {
	const markTooLarge = ({ context }: { context: T }) => {
		const request = mountRequestOf(context)
		if (request) request.bodyTooLarge = true
		return new ORPCError('PAYLOAD_TOO_LARGE')
	}

	type Routing = (
		options: RoutingInterceptorOptions<T>
	) => Promise<StandardHandlerHandleResult>
	// oRPC's plugin fixes its limit when it is built: cache up to 256 distinct
	// limits so dynamic per-tenant limits cannot grow unboundedly.
	const limiters = new Map<number, Routing>()
	const limiterFor = (limit: number): Routing => {
		let limiter = limiters.get(limit)
		if (!limiter) {
			const plugin = new RequestLimitHandlerPlugin<T>({
				maxBodySize: limit,
				error: markTooLarge
			})
			;[limiter] = plugin.init({}).routingInterceptors as [Routing]
			if (limiters.size >= MAX_BODY_LIMITERS) {
				const oldest = limiters.keys().next().value
				if (oldest !== undefined) limiters.delete(oldest)
			}
			limiters.set(limit, limiter)
		}
		return limiter
	}
	const limitOf = (request: BodyLimitRequest | undefined): number => {
		if (typeof maxBodySize === 'number') return maxBodySize
		const limit = maxBodySize(request ?? { procedure: undefined, path: [] })
		if (typeof limit !== 'number' || !(limit > 0))
			// Not a TypeError: oRPC answers a body that fails to decode with 400.
			throw new ORPCError('INTERNAL_SERVER_ERROR', {
				cause: new TypeError(
					`orpc-fn: maxBodySize returned ${String(limit)} for ${request?.path.join('.') || 'a request with no procedure'}; return a positive number of bytes`
				)
			})
		return limit
	}

	/** Records whose limit to ask for, before the body is read. */
	const noteMatch: NonNullable<
		StandardHandlerOptions<T>['interceptors']
	>[number] = ({ next, context, procedure, path }) => {
		const request = mountRequestOf(context)
		// The first match only: a batch's calls come after its body.
		if (request && !request.bodyLimitFor)
			request.bodyLimitFor = { procedure, path }
		return next()
	}

	return {
		name: 'orpc-fn:body-limit',
		// Where oRPC's own sits: around batch, inside request decompression.
		after: ['~batch'],
		before: ['~request-compression'],
		init(options) {
			const routing: Routing = ({ next, ...rest }) => {
				type Request = typeof rest.request
				let limited: Promise<Request> | undefined
				const limit = async (): Promise<Request> => {
					const size = limitOf(mountRequestOf(rest.context)?.bodyLimitFor)
					if (
						size === Number.POSITIVE_INFINITY ||
						declaresAtMost(size, rest.request.headers)
					)
						return rest.request
					// Run for the request it hands on, whose body it counts.
					let request = rest.request
					await limiterFor(size)({
						...rest,
						next: async (inner) => {
							request = inner?.request ?? rest.request
							return { matched: false }
						}
					})
					return request
				}
				return next({
					...rest,
					request: {
						...rest.request,
						resolveBody: async (
							hint?: Parameters<Request['resolveBody']>[0]
						) => {
							limited ??= limit()
							return (await limited).resolveBody(hint)
						}
					}
				})
			}
			return {
				...options,
				routingInterceptors: [routing, ...(options.routingInterceptors ?? [])],
				...(typeof maxBodySize === 'function'
					? { interceptors: [noteMatch, ...(options.interceptors ?? [])] }
					: {})
			}
		}
	}
}

/**
 * A call alone already answers with the error. oRPC's batch plugin answers
 * a body it could not read with 400 and the error's message as text, which
 * the link cannot read as an error, so that becomes the RPC error response.
 */
function bodyTooLargeResponse(
	response: StandardHandlerMatchedResponse,
	statusMap: Record<string, number> | undefined
): StandardHandlerMatchedResponse {
	const error = new ORPCError('PAYLOAD_TOO_LARGE')
	const status = errorStatusOf(error, statusMap)
	if (response.status === status) return response
	// Its headers stay: the batch plugin set none, outer plugins (CORS) did.
	return { ...response, status, body: { json: error.toJSON() } }
}

/** What the handlers of both runtimes take; each adapter adds its own options. */
export type HandlerOptions<T extends Context> = {
	plugins: Plugin<T>[]
	interceptors: NonNullable<StandardHandlerOptions<T>['interceptors']>
	/** Event stream options; each runtime passes them to its response writer. */
	eventStream: { keepAlive: boolean | { interval: number } }
	errorStatusMap?: Record<string, number>
	/** OpenAPI only: the error body (oRPC's handler option). */
	errorResponseBodyEncoder?: (error: AnyORPCError) => unknown
}

type HandlerClass<R extends AnyRouter, H> = new (
	router: R,
	options: Omit<HandlerOptions<InferRouterInitialContext<R>>, 'eventStream'> & {
		filter?: ProcedureFilter
		toFetchResponse?: { eventStream: HandlerOptions<Context>['eventStream'] }
		sendStandardResponse?: {
			eventStream: HandlerOptions<Context>['eventStream']
		}
	}
) => H

/** A runtime's oRPC handler classes and the option their writer reads. */
export type HandlerRuntime<R extends AnyRouter, H> = {
	writer: 'toFetchResponse' | 'sendStandardResponse'
	rpc: HandlerClass<R, H>
	/** Loads `@orpc/openapi/<runtime>` on the first OpenAPI request. */
	openapi: () => Promise<HandlerClass<R, H>>
}

export type Mount<H> = {
	prefix: Path
	matches: (path: string) => boolean
	handler: () => H | Promise<H>
}

/** Throws for a standalone handler a spread left with nothing to serve. */
export function assertMountTarget(
	options: { rpcPrefix?: Path; openapi?: unknown },
	adapter: string
): void {
	if (!options.rpcPrefix && !options.openapi)
		throw new TypeError(`orpc-fn: ${adapter} needs rpcPrefix or openapi`)
}

/**
 * Runs the mounts under `path` in order, all of `mounts` when `path` is
 * undefined, until one answers: the context is built once, before the
 * first. Resolves to its answer, the context factory's `Response`, or
 * undefined when none matched.
 */
export async function dispatch<H, C, T>(
	mounts: readonly Mount<H>[],
	path: string | undefined,
	createContext: () => Promise<C | Response>,
	run: (handler: H, prefix: Path, context: C) => Promise<T | undefined>
): Promise<T | Response | undefined> {
	const first =
		path === undefined ? 0 : mounts.findIndex((mount) => mount.matches(path))
	if (first === -1 || first === mounts.length) return undefined
	const context = await createContext()
	if (context instanceof Response) return context
	for (let i = first; i < mounts.length; i++) {
		const mount = mounts[i]!
		if (i > first && path !== undefined && !mount.matches(path)) continue
		const result = await run(await mount.handler(), mount.prefix, context)
		if (result !== undefined) return result
	}
	return undefined
}

/**
 * Validates the options and builds the RPC and OpenAPI handlers (the latter
 * lazily, so an RPC-only app does not install its peers).
 */
export function createMounts<R extends AnyRouter, H>(
	options: HandlerConfig<R>,
	runtime: HandlerRuntime<R, H>
): Mount<H>[] {
	const {
		router,
		batch = true,
		maxBodySize,
		serverTiming = true,
		compress = true,
		sseKeepAlive = true
	} = options
	type T = InferRouterInitialContext<R>

	if (
		maxBodySize !== undefined &&
		typeof maxBodySize !== 'function' &&
		(typeof maxBodySize !== 'number' ||
			!Number.isFinite(maxBodySize) ||
			maxBodySize <= 0)
	)
		throw new RangeError(
			'orpc-fn: maxBodySize must be a positive finite number of bytes, or a function that returns one'
		)

	if (
		typeof sseKeepAlive === 'number' &&
		(!Number.isFinite(sseKeepAlive) || sseKeepAlive <= 0)
	)
		throw new RangeError(
			'orpc-fn: sseKeepAlive must be a positive finite number'
		)
	const prefixes = new Set<string>()
	const configured =
		options.openapi === undefined ? [] : [options.openapi].flat()
	const surfaces = configured.map((surface) => {
		if (typeof surface.filter !== 'function')
			throw new TypeError(
				'orpc-fn: openapi needs a filter; pass () => true to publish every route'
			)
		const prefix = surface.prefix.replace(/\/+$/, '')
		if (prefixes.has(prefix))
			throw new TypeError(
				`orpc-fn: two openapi surfaces share the prefix ${surface.prefix}`
			)
		prefixes.add(prefix)
		return { surface, pages: docsPages(surface) }
	})

	const statusMap = options.errorStatusMap
	const isExpectedError = classifyExpected(options.isExpectedError, (error) =>
		isExpectedWithStatusMap(error, statusMap)
	)
	const report = (
		error: unknown,
		{
			request
		}: {
			request: {
				url: string
				method: string
				signal?: AbortSignal | undefined
			}
		}
	) => {
		if (isAbortError(error, request.signal) || isExpectedError(error)) return
		try {
			options.onError?.(error, {
				url: pathnameOf(request.url),
				method: request.method
			})
		} catch {
			/* Error reporting cannot replace transport outcomes. */
		}
	}

	// A fresh object per handler: oRPC's handlers add to the arrays they get.
	const handlerOptions = (
		channel: 'rpc' | 'openapi',
		extra: Plugin<T>[] = []
	): HandlerOptions<T> => {
		const plugins: Plugin<T>[] = [
			...extra,
			mountPlugin<T>(serverTiming, compress, statusMap)
		]
		if (!extra.some((plugin) => plugin.name === '~response-headers'))
			plugins.push(new ResponseHeadersHandlerPlugin<T>())
		if (!extra.some((plugin) => plugin.name === '~signal-sync'))
			plugins.push(new SignalSyncHandlerPlugin<T>())
		// An app's own limit plugin (say, with its own error) wins.
		if (
			maxBodySize !== undefined &&
			!extra.some((plugin) => plugin.name === '~request-limit')
		)
			plugins.push(bodyLimitPlugin<T>(maxBodySize))
		const auditInterceptor: NonNullable<
			StandardHandlerOptions<T>['interceptors']
		>[number] = (interceptor) => {
			const { next, context, procedure, request } = interceptor
			if (!isAuditEnabled(procedure)) return next()
			const mountReq = mountRequestOf(context)
			const callMeta: AuditCallMeta = {
				channel,
				getCorrelationId: () => {
					if (!mountReq) return globalThis.crypto.randomUUID()
					mountReq.correlationId ??=
						mountReq.headers.get('x-request-id') ||
						globalThis.crypto.randomUUID()
					return mountReq.correlationId
				},
				request: {
					...(mountReq?.headers ? { headers: mountReq.headers } : {}),
					method: request.method,
					path: pathnameOf(request.url),
					...(mountReq?.remoteAddress !== undefined
						? { remoteAddress: mountReq.remoteAddress }
						: {})
				}
			}
			return next({
				...interceptor,
				context: { ...context, [AUDIT_CALL_META]: callMeta }
			})
		}
		return {
			plugins,
			interceptors: options.onError
				? [orpcOnError(report), auditInterceptor]
				: [auditInterceptor],
			// oRPC replaces its common map with a given one, so it is merged in.
			...(statusMap
				? { errorStatusMap: { ...COMMON_ERROR_STATUSES, ...statusMap } }
				: {}),
			// oRPC's default keep-alive, every 15s, stays under proxy idle timers (~30s).
			eventStream: {
				keepAlive:
					typeof sseKeepAlive === 'number'
						? { interval: sseKeepAlive }
						: sseKeepAlive
			}
		}
	}

	const create = (
		Handler: HandlerClass<R, H>,
		{ eventStream, ...handlerOptions }: HandlerOptions<T>,
		filter?: ProcedureFilter
	): H =>
		new Handler(router, {
			...handlerOptions,
			...(filter ? { filter } : {}),
			...(runtime.writer === 'toFetchResponse'
				? { toFetchResponse: { eventStream } }
				: { sendStandardResponse: { eventStream } })
		})

	const mounts: Mount<H>[] = []
	if (options.rpcPrefix) {
		const extra: Plugin<T>[] = [...(options.plugins ?? [])]
		if (batch)
			extra.push(
				new BatchHandlerPlugin<T>({
					maxSize: batch === true ? 25 : batch.maxSize
				})
			)
		const handler = create(runtime.rpc, handlerOptions('rpc', extra))
		mounts.push({
			prefix: options.rpcPrefix,
			matches: prefixMatcher(options.rpcPrefix),
			handler: () => handler
		})
	}

	for (const { surface: openapi, pages } of surfaces) {
		let loading: Promise<H> | undefined
		mounts.push({
			prefix: openapi.prefix,
			matches: prefixMatcher(openapi.prefix),
			handler: () => {
				loading ??= createOpenApiHandler(
					router,
					openapi,
					pages,
					handlerOptions('openapi', openapi.plugins),
					async (options, filter) =>
						create(await runtime.openapi(), options, filter)
				).catch((error) => {
					// A missing peer fails this request; the next one tries again.
					loading = undefined
					throw error
				})
				return loading
			}
		})
	}

	return mounts
}

type ResolvedPage = Omit<OpenApiDocsPage, 'filter'> & {
	path: Path
	specPath: Path
	filter: ProcedureFilter
}

/**
 * A surface's docs pages, with the surface's fields as their defaults.
 * Throws when two pages share a path.
 */
function docsPages<R extends AnyRouter>(
	surface: OpenApiMountOptions<R>
): ResolvedPage[] {
	const { docs = true } = surface
	const pages = docs === false ? [] : docs === true ? [{}] : docs
	const seen = new Set<string>()
	return pages.map((page: OpenApiDocsPage) => {
		const resolved: ResolvedPage = {
			path: page.path ?? surface.docsPath ?? '/',
			specPath: page.specPath ?? '/spec.json',
			filter: page.filter ? allOf(surface.filter, page.filter) : surface.filter
		}
		const info = page.info ?? surface.info
		if (info) resolved.info = info
		if (surface.spec || page.spec)
			resolved.spec = { ...surface.spec, ...page.spec }
		const components = page.components ?? surface.components
		if (components) resolved.components = components
		const document = page.document ?? surface.document
		if (document) resolved.document = document
		for (const path of [resolved.path, resolved.specPath]) {
			if (seen.has(path))
				throw new TypeError(
					`orpc-fn: two openapi docs pages under ${surface.prefix} use ${path}; give each its own path and specPath`
				)
			seen.add(path)
		}
		return resolved
	})
}

/** Loads the OpenAPI peers only for apps that mount it. */
async function createOpenApiHandler<R extends AnyRouter, H>(
	router: R,
	openapi: OpenApiMountOptions<R>,
	pages: readonly ResolvedPage[],
	options: HandlerOptions<InferRouterInitialContext<R>>,
	createHandler: (
		options: HandlerOptions<InferRouterInitialContext<R>>,
		filter: ProcedureFilter
	) => Promise<H>
): Promise<H> {
	const [
		{ SmartCoercionHandlerPlugin },
		{ OpenAPIReferenceHandlerPlugin },
		{ ZodToJsonSchemaConverter },
		{ generateOpenApiDocument }
	] = await Promise.all([
		import('@orpc/json-schema'),
		import('@orpc/openapi/plugins'),
		import('@orpc/zod'),
		import('../openapi.js')
	])
	if (openapi.smartCoercion) {
		options.plugins.push(
			new SmartCoercionHandlerPlugin({
				converters: [new ZodToJsonSchemaConverter()]
			})
		)
	}
	for (const page of pages) {
		const { base, errorStatusMap, ...generate } = page.spec ?? {}
		const resolvedErrorStatusMap = errorStatusMap ?? options.errorStatusMap
		const { document } = page
		const load = (): Promise<AnyOpenApiDocument> =>
			document
				? Promise.resolve().then(document)
				: generateOpenApiDocument(router, {
						...generate,
						...(resolvedErrorStatusMap
							? { errorStatusMap: resolvedErrorStatusMap }
							: {}),
						components: page.components,
						filter: page.filter,
						base: {
							info: page.info ?? { title: 'API', version: '0.0.0' },
							servers: [{ url: openapi.prefix }],
							...base
						}
					})
		let spec: Promise<AnyOpenApiDocument> | undefined
		options.plugins.push(
			new OpenAPIReferenceHandlerPlugin({
				provider: 'scalar',
				docsPath: page.path,
				specPath: page.specPath,
				// Generated once, on the first request for the docs or the spec.
				spec: () => {
					spec ??= load().catch((error) => {
						spec = undefined
						throw error
					})
					return spec
				}
			})
		)
	}
	const encode = openapi.errorResponseBodyEncoder
	return createHandler(
		encode
			? {
					...options,
					errorResponseBodyEncoder: (error: AnyORPCError) =>
						encode(error, errorStatusOf(error, options.errorStatusMap))
				}
			: options,
		(procedure, path) => openapi.filter(procedure, path)
	)
}
