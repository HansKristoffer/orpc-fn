// The Fetch runtime of the mount core, shared by orpc-fn/fetch and orpc-fn/hono.
import type { AnyRouter, InferRouterInitialContext } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import {
	createMounts,
	createRequestContext,
	dispatch,
	type MountOptions,
	msSinceArrival,
	type Path,
	pathnameOf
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
		writer: 'toFetchResponse',
		rpc: RPCHandler,
		openapi: async () => (await import('@orpc/openapi/fetch')).OpenAPIHandler
	})
	const byPrefix = new Map(mounts.map((mount) => [mount.prefix, [mount]]))
	const queueMs = options.queueMs ?? msSinceArrival

	return {
		prefixes: mounts.map((mount) => mount.prefix),
		handle(request, arg, prefix) {
			return dispatch(
				prefix === undefined ? mounts : (byPrefix.get(prefix) ?? []),
				prefix === undefined ? pathnameOf(request.url) : undefined,
				() =>
					createRequestContext(options, arg, request.headers, queueMs(request)),
				async (handler, prefix, context) => {
					const { matched, response } = await handler.handle(request, {
						prefix,
						context
					})
					return matched ? response : undefined
				}
			)
		}
	}
}
