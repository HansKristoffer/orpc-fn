// Node `http` glue for orpc-fn/node: header conversion and writing an early
// Web `Response`.
import type {
	IncomingHttpHeaders,
	OutgoingHttpHeaders,
	ServerResponse
} from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { NodeResponse } from './compression.js'

/** Node request headers as Web `Headers` (HTTP/2 pseudo-headers dropped). */
export function toWebHeaders(raw: IncomingHttpHeaders): Headers {
	const headers = new Headers()
	for (const key in raw) {
		const value = raw[key]
		if (value === undefined || key.charCodeAt(0) === 58 /* ':' */) continue
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) headers.append(key, value[i]!)
		} else {
			headers.append(key, value)
		}
	}
	return headers
}

/** Writes a Web `Response` (a context factory's early answer) to `res`. */
export async function sendWebResponse(
	res: ServerResponse,
	response: Response
): Promise<void> {
	const headers: OutgoingHttpHeaders = {}
	response.headers.forEach((value, key) => {
		if (key !== 'set-cookie') headers[key] = value
	})
	const cookies = response.headers.getSetCookie()
	if (cookies.length) headers['set-cookie'] = cookies
	res.writeHead(response.status, headers)
	if (!response.body) {
		res.end()
		return
	}
	await pipeline(Readable.fromWeb(response.body as never), res)
}

/** The {@link NodeResponse} for `res`. */
export function nodeResponse(res: ServerResponse): NodeResponse {
	return {
		header(name) {
			const value = res.getHeader(name)
			return Array.isArray(value) ? value.join(', ') : value?.toString()
		},
		endWith(bytes) {
			const { end } = res
			res.end = ((...args: unknown[]) => {
				res.end = end
				res.setHeader('content-length', bytes.byteLength)
				const callback = args.find((arg) => typeof arg === 'function')
				return (
					end as (body: Uint8Array, done?: unknown) => ServerResponse
				).call(res, bytes, callback)
			}) as typeof res.end
			// What oRPC stringifies into the `res.end` above, cheaply.
			return null
		}
	}
}
