import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { BATCH_CONTENT_TYPE } from '@orpc/server/plugins'

/** Response encodings the mount adapters produce. */
export type Encoding = 'br' | 'gzip'

/** Smaller JSON bodies are sent as they are: the encoding overhead outweighs the gain. */
export const MIN_COMPRESS_BYTES = 512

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

/**
 * JSON, and the framed batch oRPC answers a streaming batch with (one frame
 * per result, `application/vnd.orpc.batch`). Event streams are live: they
 * stay open and carry little.
 */
export function compressionKind(
	header: (name: string) => string | undefined,
	status?: number
): 'batch-stream' | 'json' | undefined {
	if (status === 206 || header('content-range')) return undefined
	if (header('content-encoding')) return undefined
	const cacheControl = header('cache-control')
	if (cacheControl && NO_TRANSFORM.test(cacheControl)) return undefined
	const type = header('content-type')
	if (!type) return undefined
	if (type.startsWith(BATCH_CONTENT_TYPE)) return 'batch-stream'
	return type.startsWith('application/json') ? 'json' : undefined
}

/** Compresses a whole body at once. */
export function compressBytes(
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
export function createCoalescedCompressor(encoding: Encoding): {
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
export function varyWithAcceptEncoding(
	vary: string | undefined
): string | undefined {
	if (!vary) return 'accept-encoding'
	if (hasHeaderToken(vary, 'accept-encoding')) return undefined
	return `${vary}, accept-encoding`
}

/** Strong ETags identify uncompressed bytes; compressing weakens them (RFC 9110). */
export function weakenEtag(etag: string | undefined): string | undefined {
	if (!etag || etag.startsWith('W/')) return undefined
	return `W/${etag}`
}
