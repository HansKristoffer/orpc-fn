import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { BATCH_CONTENT_TYPE } from '@orpc/server/plugins'

/** Response encodings the mount produces. */
type Encoding = 'br' | 'gzip'

/** Smaller JSON bodies are sent as they are: the encoding overhead outweighs the gain. */
const MIN_COMPRESS_BYTES = 512

// Below 16 KB, sync zlib takes ~30-150 us, faster than libuv threadpool dispatch
// and avoids threadpool starvation under load. Larger bodies stay async so they
// never block the event loop.
const SYNC_COMPRESS_MAX_BYTES = 16 * 1024
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i
const gzipAsync = promisify(zlib.gzip)
const brotliAsync = promisify(zlib.brotliCompress)
// Quality 4 is brotli's dynamic-content sweet spot for whole JSON bodies.
const BROTLI_QUALITY = 4
// Quality 2 is brotli's fastest LZ77 streaming level; 64 KB window avoids
// allocating the default 4 MB per active streaming batch.
const BROTLI_STREAM_QUALITY = 2
const BROTLI_STREAM_LGWIN = 16
const MAX_ENCODING_CACHE = 128
const encodingCache = new Map<string, Encoding | undefined>()
const textEncoder = new TextEncoder()

const brotliOptions = (byteLength: number) => ({
	params: {
		[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
		[zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
		[zlib.constants.BROTLI_PARAM_SIZE_HINT]: byteLength
	}
})

const asUint8Array = (buf: Buffer): Uint8Array =>
	new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)

function parseAcceptEncoding(header: string): Encoding | undefined {
	const weights = new Map<string, number>()
	for (const part of header.split(',')) {
		const [rawEncoding, ...params] = part.trim().split(';')
		const encoding = rawEncoding?.trim().toLowerCase()
		if (!encoding) continue
		let q = 1
		for (const param of params) {
			const [key, value] = param.trim().split('=')
			if (key?.trim().toLowerCase() === 'q' && value !== undefined) {
				const parsed = Number(value.trim())
				if (Number.isFinite(parsed)) q = parsed
			}
		}
		weights.set(encoding === 'x-gzip' ? 'gzip' : encoding, q)
	}
	const fallback = weights.get('*') ?? 0
	const br = weights.get('br') ?? fallback
	const gzip = weights.get('gzip') ?? fallback
	if (br <= 0 && gzip <= 0) return undefined
	return br >= gzip ? 'br' : 'gzip'
}

/**
 * RFC 9110 `Accept-Encoding` negotiation between brotli and gzip. The higher
 * `q` wins, brotli on a tie; `q=0` rejects; `*` covers an unlisted encoding.
 */
export function negotiateEncoding(
	header: string | null | undefined
): Encoding | undefined {
	if (!header) return undefined
	if (encodingCache.has(header)) return encodingCache.get(header)
	const resolved = parseAcceptEncoding(header)
	if (encodingCache.size >= MAX_ENCODING_CACHE) {
		const oldest = encodingCache.keys().next().value
		if (oldest !== undefined) encodingCache.delete(oldest)
	}
	encodingCache.set(header, resolved)
	return resolved
}

type StandardHeaders = Record<string, string | string[] | undefined>
type StandardResponse = {
	status: number
	headers: StandardHeaders
	body?: unknown
}

const flatten = (value: string | string[] | undefined): string | undefined =>
	typeof value === 'object' ? value.join(', ') : value

/**
 * JSON, and the framed batch oRPC answers a streaming batch with (one frame
 * per result, `application/vnd.orpc.batch`). Event streams are live: they
 * stay open and carry little.
 */
function compressionKind(
	contentType: string | undefined,
	header: (name: string) => string | undefined,
	status: number
): 'batch' | 'json' | undefined {
	if (!contentType || status === 206 || header('content-range')) return
	if (header('content-encoding')) return
	const cacheControl = header('cache-control')
	if (cacheControl && NO_TRANSFORM.test(cacheControl)) return
	if (contentType.startsWith(BATCH_CONTENT_TYPE)) return 'batch'
	return contentType.startsWith('application/json') ? 'json' : undefined
}

/**
 * The Node response a request is written to. oRPC's Node writer streams a
 * `Blob` body (`Readable.fromWeb(...).pipe(res)`), about 60 µs more per
 * response than `res.end(bytes)`, so a compressed JSON body goes out in one.
 */
export type NodeResponse = {
	/** A header set on `res` before oRPC ran (Express middleware). */
	header(name: string): string | undefined
	/** Makes oRPC's `res.end(json)` send `bytes`; returns the body to give oRPC. */
	endWith(bytes: Uint8Array): unknown
}

/**
 * oRPC's standard response with its body compressed, for both runtimes:
 * JSON values and JSON files of at least `MIN_COMPRESS_BYTES`, and batches
 * (a stream is flushed after every result). Anything else, or a response
 * that is already encoded, partial or `no-transform`, comes back as it is.
 */
export function compressResponse<T extends StandardResponse>(
	response: T,
	encoding: Encoding,
	node?: NodeResponse
): T | Promise<T> {
	const { body, headers, status } = response
	if (body === undefined) return response
	const header = (name: string) => flatten(headers[name]) ?? node?.header(name)
	const encoded = (extra: StandardHeaders): StandardHeaders => {
		const result: StandardHeaders = {
			...headers,
			...extra,
			'content-encoding': encoding,
			'accept-ranges': []
		}
		const vary = varyWithAcceptEncoding(header('vary'))
		if (vary) result.vary = vary
		const weakEtag = weakenEtag(header('etag'))
		if (weakEtag) result.etag = weakEtag
		return result
	}

	if (body instanceof ReadableStream) {
		if (!compressionKind(flatten(headers['content-type']), header, status))
			return response
		return {
			...response,
			body: compressWebStream(body, encoding),
			headers: encoded({ 'content-length': [] })
		}
	}

	if (body instanceof Blob) {
		const kind = compressionKind(
			flatten(headers['content-type']) ?? body.type,
			header,
			status
		)
		if (!kind || (kind === 'json' && body.size < MIN_COMPRESS_BYTES))
			return response
		// The runtime sets its length, type and disposition, as for the original.
		return body.arrayBuffer().then(async (raw) => {
			const bytes = (await compressBytes(
				encoding,
				new Uint8Array(raw)
			)) as Uint8Array<ArrayBuffer>
			const options = { type: body.type }
			return {
				...response,
				body:
					body instanceof File
						? new File([bytes], body.name, options)
						: new Blob([bytes], options),
				headers: encoded({})
			}
		})
	}

	if (
		body instanceof FormData ||
		body instanceof URLSearchParams ||
		typeof (body as { [Symbol.asyncIterator]?: unknown })[
			Symbol.asyncIterator
		] === 'function'
	)
		return response
	const contentType = flatten(headers['content-type']) ?? 'application/json'
	if (
		compressionKind(contentType, header, status) !== 'json' ||
		// Most answers are small: skip them before stringifying.
		fitsUnderBytes(body, MIN_COMPRESS_BYTES - 1)
	)
		return response
	const raw = textEncoder.encode(JSON.stringify(body))
	if (raw.byteLength < MIN_COMPRESS_BYTES) return response
	const toResponse = (bytes: Uint8Array): T => ({
		...response,
		body: node
			? node.endWith(bytes)
			: new Blob([bytes as Uint8Array<ArrayBuffer>]),
		// Bytes, not a file: no disposition. A sized body reads as a file unless
		// its type is exactly JSON, so another JSON type keeps the `json` hint.
		headers: encoded({
			'content-type': contentType,
			'content-disposition': headers['content-disposition'] ?? [],
			'standard-server':
				contentType.split(';')[0]!.trim().toLowerCase() === 'application/json'
					? []
					: 'json'
		})
	})
	const compressed = compressBytes(encoding, raw)
	return compressed instanceof Promise
		? compressed.then(toResponse)
		: toResponse(compressed)
}

/** Pipes a Web ReadableStream through a coalesced-flush zlib compressor. */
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

/** Compresses a whole body at once. */
function compressBytes(
	encoding: Encoding,
	bytes: Uint8Array
): Uint8Array | Promise<Uint8Array> {
	if (bytes.byteLength <= SYNC_COMPRESS_MAX_BYTES) {
		return asUint8Array(
			encoding === 'br'
				? zlib.brotliCompressSync(bytes, brotliOptions(bytes.byteLength))
				: zlib.gzipSync(bytes)
		)
	}
	const pending =
		encoding === 'br'
			? brotliAsync(bytes, brotliOptions(bytes.byteLength))
			: gzipAsync(bytes)
	return pending.then(asUint8Array)
}

/**
 * Streaming batch compressor that coalesces same-tick writes before flushing.
 * Fast calls arriving ahead of slow ones flush on the next tick, while a
 * burst resolving together collapses into a single native flush (or end).
 */
function createCoalescedCompressor(encoding: Encoding): {
	stream: zlib.Gzip | zlib.BrotliCompress
	flushSoon: () => void
	markEnded: () => void
} {
	const isBr = encoding === 'br'
	const stream = isBr
		? zlib.createBrotliCompress({
				params: {
					[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
					[zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_STREAM_QUALITY,
					[zlib.constants.BROTLI_PARAM_LGWIN]: BROTLI_STREAM_LGWIN
				}
			})
		: zlib.createGzip()
	const flushKind = isBr
		? zlib.constants.BROTLI_OPERATION_FLUSH
		: zlib.constants.Z_SYNC_FLUSH
	let ended = false
	let cancelPending: (() => void) | undefined
	const cancelFlush = () => {
		if (cancelPending) {
			cancelPending()
			cancelPending = undefined
		}
	}
	stream.once('close', cancelFlush)
	return {
		stream,
		flushSoon() {
			if (ended || cancelPending !== undefined || stream.destroyed) return
			const run = () => {
				cancelPending = undefined
				if (!ended && !stream.destroyed) stream.flush(flushKind)
			}
			if (typeof setImmediate === 'function') {
				const handle = setImmediate(run)
				cancelPending = () => clearImmediate(handle)
			} else {
				const handle = setTimeout(run, 0)
				cancelPending = () => clearTimeout(handle)
			}
		},
		markEnded() {
			ended = true
			cancelFlush()
		}
	}
}

function remainingJsonBytes(
	value: unknown,
	remaining: number,
	depth: number
): number {
	if (remaining < 0 || depth > 16) return -1
	if (value === null) return remaining - 4
	switch (typeof value) {
		case 'string':
			// 6 bytes/code-unit upper-bounds worst-case JSON escaping (\uXXXX).
			return remaining - (2 + value.length * 6)
		case 'number':
			return remaining - 24
		case 'boolean':
			return remaining - 5
		case 'undefined':
			return remaining - 4
		case 'object': {
			if (Array.isArray(value)) {
				let rem = remaining - 2
				for (let i = 0; i < value.length; i++) {
					if (i > 0) rem -= 1
					rem = remainingJsonBytes(value[i], rem, depth + 1)
					if (rem < 0) return -1
				}
				return rem
			}
			const ctor = (value as { constructor?: unknown }).constructor
			if (ctor !== Object) {
				if (ctor !== undefined) return -1
				// Accepts both `Object.create(null)` and oRPC's null-prototype records.
				const proto = Object.getPrototypeOf(value)
				if (proto !== null && Object.getPrototypeOf(proto) !== null) return -1
			}
			const record = value as Record<string, unknown>
			if (record.toJSON !== undefined && typeof record.toJSON === 'function')
				return -1
			let rem = remaining - 2
			let first = true
			for (const key in record) {
				if (!Object.hasOwn(record, key)) continue
				const prop = record[key]
				if (prop === undefined) continue
				if (!first) rem -= 1
				first = false
				rem -= 3 + key.length * 6
				rem = remainingJsonBytes(prop, rem, depth + 1)
				if (rem < 0) return -1
			}
			return rem
		}
		default:
			return -1
	}
}

/**
 * Conservative zero-allocation upper bound for JSON byte size. Returns true
 * only when `JSON.stringify(value)` is guaranteed to be `<= budget` UTF-8
 * bytes, letting Fetch adapters skip response re-buffering for small JSON.
 */
export function fitsUnderBytes(value: unknown, budget: number): boolean {
	return remainingJsonBytes(value, budget, 0) >= 0
}

/** Whether a comma-separated HTTP header value already covers `lowerToken` (or `*`). */
export function hasHeaderToken(header: string, lowerToken: string): boolean {
	let start = 0
	const len = header.length
	while (start <= len) {
		const comma = header.indexOf(',', start)
		const end = comma === -1 ? len : comma
		const part = header.slice(start, end).trim().toLowerCase()
		if (part === '*' || part === lowerToken) return true
		if (comma === -1) break
		start = comma + 1
	}
	return false
}

/** `vary` with `accept-encoding` added, or undefined when it already covers it. */
function varyWithAcceptEncoding(vary: string | undefined): string | undefined {
	if (!vary) return 'accept-encoding'
	if (hasHeaderToken(vary, 'accept-encoding')) return undefined
	return `${vary}, accept-encoding`
}

/** Strong ETags identify uncompressed bytes; compressing weakens them (RFC 9110). */
function weakenEtag(etag: string | undefined): string | undefined {
	if (!etag || etag.startsWith('W/')) return undefined
	return `W/${etag}`
}
