// The Fetch runtime of the mount core, shared by orpc-fn/fetch and orpc-fn/hono.
import type { AnyRouter, InferRouterInitialContext } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import {
	createMounts,
	createRequestContext,
	type Mount,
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
		return matched ? response : undefined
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
