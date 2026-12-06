// The Node runtime of the mount core, behind orpc-fn/node, and its `http`
// glue: header conversion, early Web `Response`s, compressed JSON writes.
import type {
	IncomingHttpHeaders,
	IncomingMessage,
	OutgoingHttpHeaders,
	ServerResponse
} from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { AnyRouter, InferRouterInitialContext } from '@orpc/server'
import { RPCHandler } from '@orpc/server/node'
import type { NodeResponse } from './compression.js'
import {
	createMounts,
	createRequestContext,
	dispatch,
	type MountOptions,
	msSinceArrival,
	type Path,
	pathnameOf
} from './mount.js'

/**
 * A Node `http` handler: a Next.js Pages Router API route, Express or
 * `http.createServer`. Unmatched requests go to `next` when given (Express),
 * else get a 404; errors outside oRPC (the context factory) go to `next(error)`.
 */
export type NodeHandler = (
	req: IncomingMessage,
	res: ServerResponse,
	next?: (error?: unknown) => void
) => Promise<void>

type NodeOrpcHandler<C> = {
	handle(
		req: IncomingMessage,
		res: ServerResponse,
		options: { prefix: Path; context: C }
	): Promise<{ matched: boolean }>
}

/** The Node runtime of the mount core, behind orpc-fn/node. */
export function createNodeCore<R extends AnyRouter>(
	options: MountOptions<R, IncomingMessage, IncomingMessage>
): NodeHandler {
	type C = InferRouterInitialContext<R>
	const mounts = createMounts<R, NodeOrpcHandler<C>>(options, {
		writer: 'sendStandardResponse',
		rpc: RPCHandler,
		openapi: async () => (await import('@orpc/openapi/node')).OpenAPIHandler
	})
	const queueMs = options.queueMs ?? msSinceArrival
	return async (req, res, next) => {
		try {
			// oRPC reads Express's `originalUrl` too, so prefixes stay absolute.
			const url = (req as { originalUrl?: string }).originalUrl ?? req.url
			const answer = await dispatch(
				mounts,
				pathnameOf(url ?? '/'),
				() =>
					createRequestContext(
						options,
						req,
						toWebHeaders(req.headers),
						queueMs(req),
						{
							remoteAddress: req.socket?.remoteAddress,
							response: nodeResponse(res)
						}
					),
				async (handler, prefix, context) =>
					(await handler.handle(req, res, { prefix, context })).matched ||
					undefined
			)
			if (answer instanceof Response) return await sendWebResponse(res, answer)
			if (answer) return
			if (next) return next()
			res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found')
		} catch (error) {
			if (!next) throw error
			next(error)
		}
	}
}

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
