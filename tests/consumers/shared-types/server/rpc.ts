// A backend whose route types another repository installs as declarations
// emitted with `tsc --declaration`: everything here is exported, so each
// export must have a type the emitted file can name. It imports nothing
// from `orpc-fn/live` itself: `fnLive` and `createPubSub` come from `createFn`.
import { os } from '@orpc/server'
import { createFn, defineMeta } from 'orpc-fn'
import { createFetchHandler } from 'orpc-fn/fetch'
import { memoryTransport } from 'orpc-fn/live/memory'
import { createNodeHandler } from 'orpc-fn/node'
import { z } from 'zod'
import { z as z4 } from 'zod/v4'

type BaseContext = { headers: Headers }
const base = os.$context<BaseContext>()
const authed = base.use(({ next }) => next({ context: { uid: 'u1' } }))

export const {
	fn,
	fnLive,
	createPubSub,
	createRouter,
	createTestCall,
	readMeta
} = createFn({
	procedures: { public: base, authed },
	default: 'authed',
	meta: defineMeta<{ audit?: boolean }>(),
	guards: { permission: (_permission: 'cats.write') => true },
	pubsub: { transport: memoryTransport() }
})

export type Cat = { id: string; name: string }

export const list = fn({
	name: 'cats.list',
	input: z.object({ partnerId: z.string() }),
	handler: async (): Promise<Cat[]> => [{ id: 'c1', name: 'Tom' }]
})

export const create = fn({
	name: 'cats.create',
	permission: 'cats.write',
	meta: { audit: true },
	errors: { CONFLICT: { message: 'Name is taken' } },
	input: z.object({ partnerId: z.string(), name: z.string() }),
	handler: async ({ input, errors }): Promise<Cat> => {
		if (input.name === 'taken') throw errors.CONFLICT()
		return { id: 'c2', name: input.name }
	}
})

export const ping = fn({
	name: 'health.ping',
	procedure: 'public',
	handler: () => ({ pong: true as const })
})

// biome-ignore lint/suspicious/noExplicitAny: a handler that returns any stays any for clients
export const legacy = fn({ name: 'legacy.read', handler: (): any => null })

export const liveCount = fnLive({
	name: 'cats.count',
	input: z4.object({ partnerId: z4.string() }),
	handler: () => ({ count: 1 }),
	live: {
		eventSchema: z4.object({ partnerId: z4.string() }),
		channel: ({ partnerId }) => `cats:${partnerId}`
	}
})

export const changes = createPubSub({
	name: 'cats.changes',
	inputSchema: z4.object({}),
	eventSchema: z4.object({ catId: z4.string() }),
	channel: 'cats',
	authFn: true
})

export const router = createRouter({
	cats: {
		list,
		create,
		count: liveCount.procedure,
		watchCount: liveCount.subscribe,
		changes: changes.subscribe
	},
	health: { ping },
	legacy: { read: legacy }
})

export const auditedFactory = createFn({
	procedures: { public: base, authed },
	default: 'authed',
	audit: {
		metadata: defineMeta<{ ticket?: string }>(),
		sink: () => {},
		onError: () => {},
		resolveActor: ({ contextReady, context }) =>
			contextReady && 'uid' in context
				? { id: context.uid, type: 'user' }
				: undefined
	}
})

export const auditedDelete = auditedFactory.fn({
	name: 'cats.delete',
	input: z.object({ id: z.string() }),
	audit: {
		action: 'cats.deleted',
		target: ({ input }) => ({ type: 'cat', id: input.id }),
		metadata: { ticket: 'T-1' }
	},
	handler: async ({ input, audit }) => {
		audit.reason('cleanup')
		return { deletedId: input.id }
	}
})

export const auditedRouter = createRouter({
	cats: {
		delete: auditedDelete
	}
})
export type AuditedRouter = typeof auditedRouter
export type AppRouter = typeof router

export const createMeta = readMeta(create)
export const call = createTestCall({ headers: new Headers() })

const context = () => ({ headers: new Headers() })
export const fetchHandler = createFetchHandler({
	router,
	context,
	rpcPrefix: '/rpc'
})
export const nodeHandler = createNodeHandler({
	router,
	context,
	rpcPrefix: '/rpc'
})
