import type { IncomingMessage } from 'node:http'
import type { AnyRouter } from '@orpc/server'
import {
	assertMountTarget,
	type ContextFactory,
	type MountOptions,
	type MountTarget,
	markArrival,
	msSinceArrival
} from './http/mount.js'
import { createNodeCore, type NodeHandler } from './http/node.js'

export * from './http/exports.js'
export type { NodeHandler }

/** Builds the router's context from the request; return a `Response` (e.g. 401) to answer instead. */
export type NodeContextFactory<R extends AnyRouter> = ContextFactory<
	IncomingMessage,
	R
>

export type NodeHandlerOptions<R extends AnyRouter> = MountOptions<
	R,
	IncomingMessage,
	IncomingMessage
> &
	MountTarget<R>

/**
 * Marks a request at the server's front door (`http.createServer`), before
 * routing and middleware. The handler reports the time until the procedure
 * runs as `queue_ms`: in-process queueing no handler timer can see.
 */
export const markRequestArrival: (req: IncomingMessage) => void = markArrival

/** Milliseconds since {@link markRequestArrival}, or undefined when unmarked. */
export const msSinceRequestArrival: (
	req: IncomingMessage
) => number | undefined = msSinceArrival

/**
 * oRPC's node RPC and OpenAPI handlers (`@orpc/server/node`) as one
 * `(req, res)` function, with batching, `resHeaders`, Server-Timing,
 * compression and error reporting. A body an earlier middleware parsed
 * (`req.body`) is used as is; Next.js should leave it unparsed.
 *
 * ```ts
 * // pages/api/rpc/[[...rpc]].ts
 * export const config = { api: { bodyParser: false } }
 * export default createNodeHandler({ router, rpcPrefix: '/api/rpc' })
 * ```
 */
export function createNodeHandler<R extends AnyRouter>(
	options: NodeHandlerOptions<R>
): NodeHandler {
	assertMountTarget(options, 'createNodeHandler')
	return createNodeCore(options)
}
