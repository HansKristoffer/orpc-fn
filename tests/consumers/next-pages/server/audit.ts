// Exercises opt-in audit logging and `orpc-fn/audit` helpers on TypeScript 5.4.5 with Zod 3.
import { os } from '@orpc/server'
import { createFn, defineMeta, type StoredAuditMeta } from 'orpc-fn'
import {
	createAuditManifest,
	createAuditReport,
	createMemoryAuditSink,
	diffChanges,
	extractClientIp,
	redact
} from 'orpc-fn/audit'
import { z } from 'zod'
import type { Equal, Expect, IsAny, Not } from '../types'

type AuditCtx = {
	headers: Headers
	user?: { id: string; orgId: string }
}

const publicProc = os.$context<AuditCtx>()
const authedProc = publicProc.use(({ context, next }) => {
	if (!context.user) throw new Error('unauthenticated')
	return next({ context: { user: context.user } })
})

const sink = createMemoryAuditSink<{ ticket?: string }>()

const audited = createFn({
	procedures: { public: publicProc, authed: authedProc },
	default: 'authed',
	routePolicy: ({ audit }) => {
		type _PolicyAudit = Expect<Equal<typeof audit, StoredAuditMeta | undefined>>
	},
	audit: {
		sink,
		metadata: defineMeta<{ ticket?: string }>(),
		onError: (err, { phase, events }) => {
			void err
			void phase
			void events
		},
		resolveActor: ({ context, contextReady }) => {
			if (contextReady && 'user' in context && context.user) {
				return {
					actor: { id: context.user.id, type: 'user' },
					tenantId: context.user.orgId
				}
			}
			return { id: 'anonymous', type: 'anonymous' }
		},
		resolveRequest: ({ request }) => ({
			ip: extractClientIp(request?.headers, { trustProxy: true })
		})
	}
})

const updateCategory = audited.fn({
	name: 'category.update',
	input: z.object({ id: z.string(), title: z.string() }),
	audit: {
		action: 'category.updated',
		onFailure: 'closed',
		target: ({ input }) => ({ type: 'category', id: input.id }),
		metadata: () => ({ ticket: 'CHG-101' })
	},
	handler: async ({ input, context, audit }) => {
		type _AuditNotAny = Expect<Not<IsAny<typeof audit>>>
		type _Enabled = Expect<Equal<typeof audit.enabled, boolean>>
		const orgId: string = context.user.orgId
		audit.changes(diffChanges({ title: 'Old' }, { title: input.title }))
		audit.reason('renamed')
		audit.metadata({ ticket: 'CHG-102' })
		await audit.flush(async (events) => {
			const first = events[0]
			if (first) {
				type _Ticket = Expect<
					Equal<typeof first.metadata, { ticket?: string } | undefined>
				>
			}
		})
		return { id: input.id, orgId, title: input.title }
	}
})

const ping = audited.fn({
	name: 'health.auditPing',
	procedure: 'public',
	audit: { enabled: false, reason: 'health check' },
	handler: () => ({ ok: true as const })
})

const routeMeta = audited.readMeta(updateCategory)
type _AuditMeta = Expect<
	Equal<typeof routeMeta.audit, StoredAuditMeta | undefined>
>

const auditedRouter = audited.createRouter({ updateCategory, ping })
const manifest = createAuditManifest(auditedRouter)
const report = createAuditReport(auditedRouter)
const clean = redact({ password: 'secret', ok: true })
void manifest
void report
void clean
