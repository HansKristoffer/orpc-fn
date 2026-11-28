// The Fetch runtime of the mount core, shared by orpc-fn/fetch and orpc-fn/hono.
import type { AnyRouter, InferRouterInitialContext } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import {
	compressBytes,
	compressionKind,
	createCoalescedCompressor,
	type Encoding,
	MIN_COMPRESS_BYTES,
	negotiateEncoding,
	varyWithAcceptEncoding,
	weakenEtag
} from './compression.js'
import {
	createMounts,
	createRequestContext,
	type Mount,
	type MountOptions,
	msSinceArrival,
	type Path,
	pathnameOf,
	shouldSkipCompression
} from './mount.js'

type FetchHandler<C> = {
	handle(
		request: Request,
		options: { prefix: Path; context: C }
	): Promise<{ matched: boolean; response?: Response | undefined }>
}

/**
 * Answers `request` from the matching handler, or resolves to undefined when
 * no mount matched. `prefix` limits it to one mount (Hono routes per prefix).
 */
export type FetchCore<Arg> = {
	prefixes: Path[]
	handle(
		request: Request,
		arg: Arg,
		prefix?: Path
	): Promise<Response | undefined>
}

export function createFetchCore<R extends AnyRouter, Arg>(
	options: MountOptions<R, Arg, Request>
): FetchCore<Arg> {
	type C = InferRouterInitialContext<R>
	const mounts = createMounts<R, FetchHandler<C>>(options, {
		rpc: (router, { eventStream, ...handlerOptions }) =>
			new RPCHandler<C>(router, {
				...handlerOptions,
				toFetchResponse: { eventStream }
			}),
		openapi: async () => {
			const { OpenAPIHandler } = await import('@orpc/openapi/fetch')
			return (router, { eventStream, ...handlerOptions }) =>
				new OpenAPIHandler<C>(router, {
					...handlerOptions,
					toFetchResponse: { eventStream }
				})
		}
	})
	const byPrefix = new Map<Path, Mount<FetchHandler<C>>>(
		mounts.map((mount) => [mount.prefix, mount])
	)
	const compress = options.compress ?? true
	const queueMs = options.queueMs ?? msSinceArrival

	const runMount = async (
		mount: Mount<FetchHandler<C>>,
		request: Request,
		context: C
	): Promise<Response | undefined> => {
		const handler = await mount.handler()
		const { matched, response } = await handler.handle(request, {
			prefix: mount.prefix,
			context
		})
		if (!matched || !response) return undefined
		return compress && !shouldSkipCompression(context)
			? compressResponse(request, response)
			: response
	}

	return {
		prefixes: mounts.map((mount) => mount.prefix),
		async handle(request, arg, prefix) {
			if (prefix !== undefined) {
				const mount = byPrefix.get(prefix)
				if (!mount) return undefined
				const context = await createRequestContext(
					options,
					arg,
					request.headers,
					queueMs(request)
				)
				if (context instanceof Response) return context
				return runMount(mount, request, context)
			}

			const path = pathnameOf(request.url)
			let firstMatch = -1
			for (let i = 0; i < mounts.length; i++) {
				if (mounts[i]!.matches(path)) {
					firstMatch = i
					break
				}
			}
			if (firstMatch === -1) return undefined

			const context = await createRequestContext(
				options,
				arg,
				request.headers,
				queueMs(request)
			)
			if (context instanceof Response) return context

			for (let i = firstMatch; i < mounts.length; i++) {
				const mount = mounts[i]!
				if (i > firstMatch && !mount.matches(path)) continue
				const response = await runMount(mount, request, context)
				if (response) return response
			}
			return undefined
		}
	}
}

/** Pipes a Web ReadableStream directly through a coalesced-flush zlib compressor. */
function compressWebStream(
	source: ReadableStream<Uint8Array>,
	encoding: Encoding
): ReadableStream<Uint8Array> {
	const {
		stream: compressor,
		flushSoon,
		markEnded
	} = createCoalescedCompressor(encoding)
	const reader = source.getReader()
	let closed = false
	return new ReadableStream<Uint8Array>({
		start(controller) {
			compressor.on('data', (chunk: Buffer) => {
				if (!closed) controller.enqueue(chunk)
			})
			compressor.once('end', () => {
				if (!closed) {
					closed = true
					controller.close()
				}
			})
			compressor.once('error', (error) => {
				if (!closed) {
					closed = true
					controller.error(error)
				}
			})
			;(async () => {
				try {
					while (!closed) {
						const { done, value } = await reader.read()
						if (done) {
							markEnded()
							compressor.end()
							break
						}
						const ok = compressor.write(value)
						flushSoon()
						if (!ok && !closed) {
							await new Promise<void>((resolve) => {
								const resume = () => {
									compressor.off('drain', resume)
									compressor.off('close', resume)
									resolve()
								}
								compressor.once('drain', resume)
								compressor.once('close', resume)
							})
						}
					}
				} catch (error) {
					markEnded()
					compressor.destroy(error as Error)
				}
			})()
		},
		cancel(reason) {
			closed = true
			markEnded()
			compressor.destroy()
			return reader.cancel(reason)
		}
	})
}

/**
 * Brotli or gzip for JSON and streaming batches, when the client accepts
 * it. A batch stream is flushed after every result. Cancelling the result
 * cancels the original body.
 */
async function compressResponse(
	request: Request,
	response: Response
): Promise<Response> {
	if (!response.body || request.method === 'HEAD') return response
	const encoding = negotiateEncoding(request.headers.get('accept-encoding'))
	if (!encoding) return response
	const kind = compressionKind(
		(name) => response.headers.get(name) ?? undefined,
		response.status
	)
	if (!kind) return response

	const init = { status: response.status, statusText: response.statusText }
	let body: ReadableStream<Uint8Array> | Uint8Array
	let compressedLength: number | undefined
	if (kind === 'batch-stream') {
		body = compressWebStream(response.body, encoding)
	} else {
		// oRPC sends JSON without a length; a declared small one skips the read.
		const lengthHeader = response.headers.get('content-length')
		if (lengthHeader !== null && Number(lengthHeader) < MIN_COMPRESS_BYTES)
			return response

		const raw = new Uint8Array(await response.arrayBuffer())
		if (raw.byteLength < MIN_COMPRESS_BYTES)
			return new Response(raw, { ...init, headers: response.headers })
		body = await compressBytes(encoding, raw)
		compressedLength = body.byteLength
	}

	const headers = new Headers(response.headers)
	if (compressedLength === undefined) headers.delete('content-length')
	else headers.set('content-length', String(compressedLength))
	headers.set('content-encoding', encoding)
	const vary = varyWithAcceptEncoding(headers.get('vary') ?? undefined)
	if (vary) headers.set('vary', vary)
	const weakEtag = weakenEtag(headers.get('etag') ?? undefined)
	if (weakEtag) headers.set('etag', weakEtag)
	headers.delete('accept-ranges')
	return new Response(body as ConstructorParameters<typeof Response>[0], {
		...init,
		headers
	})
}
