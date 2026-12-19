import { ORPCError, os } from '@orpc/server'
import { z } from 'zod'
import { type AuditEvent, createFn } from 'orpc-fn'
import { memoryTransport } from 'orpc-fn/live/memory'

type Site = 'north' | 'south'
type Action = 'read' | 'publish'
type Actor = {
	id: string
	type: 'employee' | 'till' | 'api_key'
	partner: string
	grants: readonly { site: Site; action: Action }[]
}

// IDs here stand for sessions verified by the app. No partner or actor comes from the route input.
export function createSiteBoard() {
	const sessions = new Map<string, Actor>([
		[
			'chef',
			{
				id: 'chef',
				type: 'employee',
				partner: 'a',
				grants: [
					{ site: 'north', action: 'read' },
					{ site: 'north', action: 'publish' },
					{ site: 'south', action: 'read' }
				]
			}
		],
		[
			'till',
			{
				id: 'till',
				type: 'till',
				partner: 'a',
				grants: [{ site: 'north', action: 'read' }]
			}
		],
		[
			'integration',
			{
				id: 'integration',
				type: 'api_key',
				partner: 'b',
				grants: [{ site: 'north', action: 'read' }]
			}
		]
	])
	const menus = new Map([
		['a:north', 'Soup'],
		['a:south', 'Salad'],
		['b:north', 'Pasta']
	])
	const events: AuditEvent[] = []
	const verified = os
		.$context<{ session: string }>()
		.use(({ context, next }) => {
			const actor = sessions.get(context.session)
			if (!actor) throw new ORPCError('UNAUTHORIZED')
			return next({ context: { actor } })
		})
	const factory = createFn({
		procedures: { verified },
		errorMessages: 'none',
		guards: {
			permission: (
				requirement: { site: Site; action: Action },
				{ context }
			) => {
				// Resolve current access on every update, including when a session has ended.
				const actor = sessions.get(context.session)
				return (
					actor === context.actor &&
					actor.grants.some(
						(grant) =>
							grant.site === requirement.site &&
							grant.action === requirement.action
					)
				)
			}
		},
		requiredGuardValues: ['permission'],
		routePolicy: ({ name, dynamicGuards, audit }) => {
			if (!dynamicGuards.includes('permission') || !audit?.enabled)
				throw new Error(`${name} needs permission and audit`)
		},
		extrasByProcedure: {
			verified: ({ context }) => ({
				keyFor: (site: Site) => `${context.actor.partner}:${site}`
			})
		},
		pubsub: { transport: memoryTransport(), ownsTransport: true },
		audit: {
			sink: (batch) => {
				events.push(...batch)
			},
			onError: () => console.error('Audit persistence failed'),
			resolveActor: ({ context, contextReady }) => {
				if (!contextReady) return
				const { id, type, partner } = context.actor
				return { actor: { id, type }, tenantId: partner }
			}
		}
	})
	const input = z.object({ site: z.enum(['north', 'south']) })
	const board = factory.fnLive({
		name: 'board.get',
		procedure: 'verified',
		input,
		audit: true,
		guardResolvers: {
			permission: ({ input }) => ({ site: input.site, action: 'read' as const })
		},
		handler: ({ input, keyFor }) => ({
			menu: menus.get(keyFor(input.site)) ?? null
		}),
		live: {
			eventSchema: z.object({ key: z.string() }),
			channel: {
				subscribe: ({ input, context }) =>
					`${context.actor.partner}:${input.site}`,
				publish: (event) => event.key
			}
		}
	})
	const publish = factory.fn({
		name: 'board.publish',
		procedure: 'verified',
		input: input.extend({ menu: z.string().min(1) }),
		audit: true,
		guardResolvers: {
			permission: ({ input }) => ({
				site: input.site,
				action: 'publish' as const
			})
		},
		handler: async ({ input, keyFor, audit }) => {
			const key = keyFor(input.site)
			audit.target({ type: 'site', id: key })
			// In production commit the menu, audit.flush(txSink) and an outbox row together.
			menus.set(key, input.menu)
			await board.publish({ key })
		}
	})
	return {
		board,
		publish,
		events,
		as: (session: string) => factory.createCall({ session }),
		revoke: (session: string) => sessions.delete(session),
		shutdown: factory.shutdown
	}
}
