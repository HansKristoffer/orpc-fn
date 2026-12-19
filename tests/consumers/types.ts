// Type tests run against the packed package (NodeNext and Bundler resolution).
import type { InferToolInput, InferToolOutput } from '@mastra/core/tools'
import * as otel from '@opentelemetry/api'
import type { AuthInfo as AuthInfoV1 } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { McpServer as McpServerV1 } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
	type AuthInfo as AuthInfoV2,
	McpServer as McpServerV2
} from '@modelcontextprotocol/server'
import type { AnyProcedureContract } from '@orpc/contract'
import {
	type AnyProcedure,
	eventIterator,
	type InferRouterInputs,
	type InferRouterOutputs,
	ORPCError,
	os,
	type RouterClient
} from '@orpc/server'
import {
	createFn,
	createStreamManifest,
	defineMeta,
	errorStatusOf,
	type Fn,
	type FnBrand,
	type FnDefinition,
	type FnLogger,
	type CreateFnOptions,
	type FnMetaOf,
	type FnOutcome,
	type FnRouteOptions,
	isAbortError,
	readFnMeta,
	isExpectedClientError
} from 'orpc-fn'
import {
	defineScopedChangeBus,
	type FnLivePatch,
	fnLivePatch,
	invalidationStream,
	type PubSubTransport,
	type PubSubTransportStats,
	streamLiveSnapshots
} from 'orpc-fn/live'
import { createMastraTool } from 'orpc-fn/mastra'
import {
	allOf,
	anyOf,
	hasTag,
	hasTags,
	listTools,
	not,
	projectMcpOutput
} from 'orpc-fn/mcp'
import {
	prepareMcpTools,
	registerMcpTools,
	registerPreparedMcpTools
} from 'orpc-fn/mcp/sdk'
import {
	prepareMcpTools as prepareMcpToolsV2,
	registerMcpTools as registerMcpToolsV2,
	registerPreparedMcpTools as registerPreparedMcpToolsV2
} from 'orpc-fn/mcp/server'
import { CLIENT_REQUEST_HEADERS, mountOrpc } from 'orpc-fn/hono'
import { generateOpenApiDocument } from 'orpc-fn/openapi'
import type { OpenAPIV3_1 } from '@orpc/openapi'
import { createFetchHandler } from 'orpc-fn/fetch'
import { createNodeHandler, type MaxBodySize, timed } from 'orpc-fn/node'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { procedureCommands } from 'orpc-fn/cli'
import {
	createRpcLink,
	decodeRpcBatchRequest,
	decodeRpcBatchResponse,
	decodeRpcRequest,
	decodeRpcResponse,
	encodeRpcBatchRequest,
	encodeRpcBatchResponse,
	encodeRpcRequest,
	encodeRpcResponse,
	hasOrpcErrorCode,
	type RpcBatchCall,
	type RpcBatchResult,
	responseStatusOf
} from 'orpc-fn/client'
import { createBetterAuthExpoLink } from 'orpc-fn/expo'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import type { QueryKey } from '@tanstack/vue-query'
import * as vue from 'orpc-fn/vue'
import * as react from 'orpc-fn/react'
import { createORPCClient } from '@orpc/client'
import { ioredisTransport } from 'orpc-fn/live/ioredis'
import { bunRedisTransport } from 'orpc-fn/live/redis-bun'
import { memoryTransport } from 'orpc-fn/live/memory'
import { Hono } from 'hono'
import { z } from 'zod'

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false
type Assert<T extends true> = T

type User = { id: string; locale: string; flags: string[] }
type PublicContext = { headers?: Headers; user?: User }
type Translate = (key: string) => string
type AppLogger = FnLogger & { child(scope: string): AppLogger }
declare const appLogger: AppLogger

const base = os.$context<PublicContext>()
const authed = base.use(({ context, next }) => {
	if (!context.user) throw new ORPCError('UNAUTHORIZED')
	return next({ context: { user: context.user } })
})

const { fn, fnLive, createPubSub, readMeta, disconnectPubSubSubscribers } =
	createFn({
		procedures: { public: base, protected: authed },
		default: 'protected',
		tags: ['internal', 'external'],
		meta: defineMeta<{ readOnly?: boolean; risk?: 'low' | 'high' }>(),
		otel,
		logger: (_scope, span) => {
			// The logger factory receives the real OpenTelemetry span type.
			const typed: otel.Span | undefined = span
			void typed
			return appLogger
		},
		extras: ({ context }) => ({
			db: { query: (sql: string) => [sql] },
			t: context.user ? (((key) => key) as Translate) : undefined
		}),
		guards: {
			neededFeatureFlags: (flags: string[], { context }) => {
				// Guards see the union of every procedure's context.
				const user: User | undefined = context.user
				if (!flags.every((flag) => user?.flags.includes(flag))) {
					throw new ORPCError('FORBIDDEN')
				}
			},
			permission: (_requirement: {
				resource: string
				action: 'read' | 'write'
			}) => {}
		},
		spanAttributes: ({ context }) => ({ 'user.id': context.user?.id }),
		onCompleted: ({ durationMs, outcome }) => {
			const _outcome: FnOutcome = outcome
			void _outcome
			return { slow: durationMs > 1000 }
		},
		isExpectedError: (error) =>
			isExpectedClientError(error) || isAbortError(error),
		pubsub: { transport: memoryTransport() }
	})

// ── Context narrowing per procedure ─────────────────────────────────────────
fn({
	name: 'protected.default',
	handler: ({ context }) => {
		const user: User = context.user
		return user.id
	}
})
fn({
	name: 'public.explicit',
	procedure: 'public',
	handler: ({ context }) => {
		// @ts-expect-error user is optional on the public builder
		const user: User = context.user
		return user
	}
})
fn({
	name: 'unknown.procedure',
	// @ts-expect-error only configured procedure keys
	procedure: 'admin',
	handler: () => null
})

// ── Guard, meta and tag option typing ───────────────────────────────────────
fn({
	name: 'guarded',
	neededFeatureFlags: ['beta'],
	permission: { resource: 'orders', action: 'write' },
	meta: { readOnly: true, risk: 'high' },
	tags: ['external'],
	handler: () => null
})
// @ts-expect-error flags are strings
fn({ name: 'badFlags', neededFeatureFlags: [1], handler: () => null })
// biome-ignore format: the expected error must stay on one line
// @ts-expect-error action is 'read' | 'write'
fn({ name: 'badPermission', permission: { resource: 'x', action: 'delete' }, handler: () => null })
// @ts-expect-error risk is 'low' | 'high'
fn({ name: 'badMeta', meta: { risk: 'medium' }, handler: () => null })
// @ts-expect-error tags come from createFn({ tags })
fn({ name: 'badTag', tags: ['public'], handler: () => null })
// @ts-expect-error name is required
fn({ handler: () => null })

// ── Extras, logger and span on params ───────────────────────────────────────
fn({
	name: 'params',
	handler: ({ db, t, logger, span, signal }) => {
		const rows: string[] = db.query('select 1')
		const translate: Translate | undefined = t
		const child: AppLogger = logger.child('x')
		const active: otel.Span | undefined = span
		const abort: AbortSignal | undefined = signal
		return { rows, translate, child, active, abort }
	}
})

// ── All four overloads ──────────────────────────────────────────────────────
const inOut = fn({
	name: 'inOut',
	input: z.object({ id: z.string() }),
	output: z.object({ ok: z.boolean() }),
	handler: ({ input }) => ({ ok: input.id.length > 0 })
})
const inOnly = fn({
	name: 'inOnly',
	input: z.object({ n: z.number() }),
	handler: ({ input }) => ({ doubled: input.n * 2 })
})
const outOnly = fn({
	name: 'outOnly',
	output: z.object({ status: z.literal('ok') }),
	handler: () => ({ status: 'ok' as const })
})
const neither = fn({ name: 'neither', handler: async () => ({ value: 42 }) })
const streaming = fn({
	name: 'streaming',
	stream: true,
	handler: async function* () {
		yield { tick: 1 }
	}
})
// biome-ignore format: the expected error must stay on one line
// @ts-expect-error handler return must match the output schema
fn({ name: 'badOutput', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: 'yes' }) })

const router = { inOut, inOnly, outOnly, neither, streaming }
type Inputs = InferRouterInputs<typeof router>
type Outputs = InferRouterOutputs<typeof router>
export type Overloads = [
	Assert<Equal<Inputs['inOut'], { id: string }>>,
	Assert<Equal<Outputs['inOut'], { ok: boolean }>>,
	Assert<Equal<Inputs['inOnly'], { n: number }>>,
	Assert<Equal<Outputs['inOnly'], { doubled: number }>>,
	Assert<Equal<Inputs['outOnly'], unknown>>,
	Assert<Equal<Outputs['outOnly'], { status: 'ok' }>>,
	Assert<Equal<Outputs['neither'], { value: number }>>,
	Assert<
		Outputs['streaming'] extends AsyncIterable<{ tick: number }> ? true : false
	>
]

// ── Bound call: input and output inference ──────────────────────────────────
fn({
	name: 'caller',
	handler: async ({ call }) => {
		const result = await call(inOnly, { n: 2 })
		const doubled: number = result.doubled
		// @ts-expect-error n must be a number
		await call(inOnly, { n: '2' })
		// @ts-expect-error result has no `tripled`
		result.tripled
		return doubled
	}
})

// ── Meta ────────────────────────────────────────────────────────────────────
const readOnly: boolean | undefined = readMeta(inOut).meta.readOnly
// Guard values set on a route read back typed by the factory's guards.
const flagsOf: string[] | undefined = readMeta(inOut).guards.neededFeatureFlags
void flagsOf
const name: string | undefined = readFnMeta(inOut).name
void [readOnly, name]
// The public names emitted declarations use for a route's meta and key.
type RouteMeta = { readOnly?: boolean; risk?: 'low' | 'high' }
export type MetaNames = [
	Assert<typeof inOut extends FnBrand<RouteMeta, 'protected'> ? true : false>,
	Assert<
		Equal<FnMetaOf<typeof inOut>, ReturnType<typeof readFnMeta<typeof inOut>>>
	>,
	Assert<Equal<FnMetaOf<typeof inOut>['meta'], Partial<RouteMeta>>>,
	Assert<Equal<FnMetaOf<typeof inOut>['procedure'], 'protected' | undefined>>,
	Assert<
		Equal<
			FnMetaOf<ReturnType<typeof os.handler>>['meta'],
			Partial<Record<string, unknown>>
		>
	>,
	// Factory readMeta keeps exact procedure key for concrete routes and falls
	// back to factory meta & procedure keys for erased procedures/contracts.
	Assert<
		Equal<
			ReturnType<typeof readMeta<typeof inOut>>['procedure'],
			'protected' | undefined
		>
	>,
	Assert<
		Equal<ReturnType<typeof readMeta<AnyProcedure>>['meta'], Partial<RouteMeta>>
	>,
	Assert<
		Equal<
			ReturnType<typeof readMeta<AnyProcedure>>['procedure'],
			'public' | 'protected' | undefined
		>
	>,
	Assert<
		Equal<
			ReturnType<typeof readMeta<AnyProcedure | AnyProcedureContract>>['meta'],
			Partial<RouteMeta>
		>
	>,
	Assert<
		Equal<
			ReturnType<
				typeof readMeta<AnyProcedure | AnyProcedureContract>
			>['procedure'],
			'public' | 'protected' | undefined
		>
	>,
	// Standalone readFnMeta on erased AnyProcedure stays untyped.
	Assert<
		Equal<
			ReturnType<typeof readFnMeta<AnyProcedure>>['meta'],
			Partial<Record<string, unknown>>
		>
	>,
	Assert<
		Equal<
			ReturnType<typeof readFnMeta<AnyProcedure>>['procedure'],
			string | undefined
		>
	>
]

// ── Live ────────────────────────────────────────────────────────────────────
const events = createPubSub({
	name: 'events',
	procedure: 'public',
	// Shared required keys across inputSchema and eventSchema are non-optional.
	channel: ({ room }) => {
		const id: string = room
		return `room:${id}`
	},
	inputSchema: z.object({ room: z.string() }),
	eventSchema: z.object({ room: z.string(), text: z.string() }),
	authFn: ({ context }) => {
		// @ts-expect-error public context: user may be missing
		const id: string = context.user.id
		return id.length > 0
	}
})
const roomAlerts = createPubSub({
	name: 'roomAlerts',
	procedure: 'public',
	channel: 'room:alerts',
	inputSchema: z.object({}),
	eventSchema: z.object({ room: z.string(), text: z.string() }),
	authFn: true
})
// @ts-expect-error who may subscribe is an explicit choice (authFn: true for anyone)
createPubSub({
	name: 'unguarded',
	procedure: 'public',
	channel: 'x',
	inputSchema: z.object({}),
	eventSchema: z.object({})
})
// A bus reads on the server without its route, and replays its backlog typed.
export const roomEvents: Promise<
	AsyncGenerator<{ room: string; text: string }>
> = events.listen({ room: 'a' })
export const roomBacklog: Promise<{ room: string; text: string }[]> =
	events.readBacklog({ room: 'a' })
events.publish({ room: 'a', text: 'hi' })
events.publishMany([{ room: 'a', text: 'hi' }])
// @ts-expect-error text is required
events.publish({ room: 'a' })
createPubSub({
	name: 'protectedEvents',
	channel: 'x',
	inputSchema: z.object({}),
	eventSchema: z.object({}),
	authFn: ({ context }) => context.user.id.length > 0
})

// Change buses partition one scope rule across many buses.
const defineChangeBus = defineScopedChangeBus(createPubSub, {
	subscribe: (context) => context.user?.id ?? 'anonymous',
	publish: (event: { tenantId: string }) => event.tenantId
})
// `inputSchema` defaults to z.object({}).
const tenantChanges = defineChangeBus({
	name: 'tenantChanges',
	prefix: 'tenant',
	eventSchema: z.object({ tenantId: z.string(), kind: z.enum(['a', 'b']) })
})
tenantChanges.publish({ tenantId: 't', kind: 'a' })
// @ts-expect-error kind is required
tenantChanges.publish({ tenantId: 't' })
// A scope's channel needs only the fields the scope reads.
export const tenantChannel: string = tenantChanges.channelFor({ tenantId: 't' })
// @ts-expect-error the scope reads tenantId
tenantChanges.channelFor({ kind: 'a' })
defineChangeBus({
	name: 'unscopedChanges',
	prefix: 'unscoped',
	// @ts-expect-error the scope reads tenantId from every event
	eventSchema: z.object({ kind: z.string() })
})

// One multiplexed stream of `{ domain }` events over several buses.
const changes = fn({
	name: 'changes',
	stream: true,
	input: z.object({}),
	handler: ({ context, signal }) =>
		invalidationStream({
			context,
			signal,
			sources: { tenant: tenantChanges.subscribe, room: roomAlerts.subscribe },
			events: {
				tenant: (event) =>
					event.kind === 'a' ? { kind: event.kind } : undefined
			},
			skipForbidden: true
		})
})
fn({
	name: 'badChangesSkipForbidden',
	stream: true,
	input: z.object({}),
	handler: ({ context, signal }) =>
		invalidationStream({
			context,
			signal,
			sources: { tenant: tenantChanges.subscribe },
			// @ts-expect-error skipForbidden is a boolean
			skipForbidden: 'yes'
		})
})

const disconnectedCount: number = disconnectPubSubSubscribers(
	({ context, channel, name }) => {
		const id: string | undefined = context.user?.id
		const ch: string = channel
		const route: string = name
		return id === 'u1' && ch.startsWith('tenant:') && route.length > 0
	}
)
void disconnectedCount
// @ts-expect-error predicate must return boolean
disconnectPubSubSubscribers(({ context }) => context.user?.id)
fn({
	name: 'badChangesInput',
	stream: true,
	input: z.object({}),
	handler: ({ context, signal }) =>
		invalidationStream({
			context,
			signal,
			// @ts-expect-error events.subscribe requires `{ room: string }` input
			sources: { room: events.subscribe }
		})
})
const tenantStream = os
	.$context<{ tenant: string }>()
	.input(z.object({}))
	.handler(async function* () {
		yield { id: '1' }
	})
fn({
	name: 'badChangesContext',
	procedure: 'public',
	stream: true,
	input: z.object({}),
	handler: ({ context, signal }) =>
		invalidationStream({
			context,
			signal,
			// @ts-expect-error tenantStream requires `{ tenant: string }` initial context
			sources: { alerts: tenantStream }
		})
})
type ChangeEvent =
	InferRouterOutputs<{ c: typeof changes }>['c'] extends AsyncIterable<infer E>
		? E
		: never
export type ChangeEvents = [
	Assert<Equal<ChangeEvent['domain'], 'tenant' | 'room'>>,
	Assert<
		Equal<
			Extract<ChangeEvent, { domain: 'tenant' }>,
			{ domain: 'tenant' } & { kind?: 'a' }
		>
	>
]

const list = fnLive({
	name: 'list',
	input: z.object({ org: z.string() }),
	handler: ({ input, context }) => ({ org: input.org, by: context.user.id }),
	live: {
		eventSchema: z.object({ org: z.string() }),
		channel: ({ org }) => `org:${org}`,
		authFn: ({ input, context }) =>
			input.org.length > 0 && context.user.id.length > 0,
		reauthorize: true,
		stateSchema: z.object({ org: z.string(), by: z.string() }),
		emitSchema: z.object({ touched: z.string() }),
		transformerFn: ({ previous, event }) =>
			previous ? fnLivePatch(previous, { touched: event.org }) : undefined
	}
})
fnLive({
	name: 'listOptOutReauth',
	input: z.object({ org: z.string() }),
	handler: ({ input }) => ({ org: input.org }),
	live: {
		eventSchema: z.object({ org: z.string() }),
		channel: ({ org }) => `org:${org}`,
		authFn: ({ context }) => context.user.id.length > 0,
		reauthorize: false,
		maxStreamAgeMs: null
	}
})
createPubSub({
	name: 'busWithStreamAge',
	channel: 'bus:age',
	authFn: true,
	inputSchema: z.object({}),
	eventSchema: z.object({ id: z.string() }),
	maxStreamAgeMs: 60_000
})
defineChangeBus({
	name: 'scopedWithStreamAge',
	prefix: 'scoped:age',
	eventSchema: z.object({ tenantId: z.string() }),
	maxStreamAgeMs: 0
})
fnLive({
	name: 'listCustomReauth',
	input: z.object({ org: z.string() }),
	handler: ({ input }) => ({ org: input.org }),
	live: {
		eventSchema: z.object({ org: z.string() }),
		channel: ({ org }) => `org:${org}`,
		reauthorize: ({ input, context }) =>
			input.org.length > 0 && context.user.id.length > 0
	}
})
fnLive({
	name: 'listBadReauth',
	input: z.object({ org: z.string() }),
	handler: ({ input }) => ({ org: input.org }),
	live: {
		eventSchema: z.object({ org: z.string() }),
		channel: ({ org }) => `org:${org}`,
		// @ts-expect-error reauthorize is a function or boolean
		reauthorize: 'always'
	}
})
type LiveOutputs = InferRouterOutputs<{ list: typeof list.procedure }>
export type LiveOutput = Assert<
	Equal<LiveOutputs['list'], { org: string; by: string }>
>
type LiveItem =
	InferRouterOutputs<{ s: typeof list.subscribe }>['s'] extends AsyncIterable<
		infer U
	>
		? U
		: never
export type LiveStream = Assert<
	Equal<LiveItem, { org: string; by: string } | { touched: string }>
>
list.publish({ org: 'a' })
// Reducer schemas may transform, e.g. brand IDs: input string, output branded.
const ArtifactId = z.string().brand<'ArtifactId'>()
type ArtifactId = z.output<typeof ArtifactId>
const branded = fnLive({
	name: 'branded',
	input: z.object({}),
	output: z.object({ id: ArtifactId }),
	handler: () => ({ id: ArtifactId.parse('a') }),
	live: {
		eventSchema: z.object({ id: z.string() }),
		channel: 'artifacts',
		stateSchema: z.object({ id: ArtifactId }),
		emitSchema: z.object({ latest: ArtifactId }),
		transformerFn: ({ previous, event }) => {
			const id = ArtifactId.parse(event.id)
			return fnLivePatch({ ...previous, id }, { latest: id })
		}
	}
})
type BrandedItem =
	InferRouterOutputs<{
		s: typeof branded.subscribe
	}>['s'] extends AsyncIterable<infer U>
		? U
		: never
export type BrandedStream = Assert<
	Equal<BrandedItem, { id: ArtifactId } | { latest: ArtifactId }>
>
const patch: FnLivePatch<number, string> = fnLivePatch(1, 'x')
void [patch, streamLiveSnapshots]

// ── Transports ──────────────────────────────────────────────────────────────
declare const bunClient: import('orpc-fn/live/redis-bun').BunRedisClientLike
declare const ioClient: import('orpc-fn/live/ioredis').IORedisLike
const transports: PubSubTransport[] = [
	memoryTransport(),
	bunRedisTransport(bunClient),
	ioredisTransport(ioClient)
]
void transports
const stats: PubSubTransportStats = memoryTransport().stats()
const redisStats: PubSubTransportStats = bunRedisTransport(bunClient).stats()
// A command client with only `send` works when the subscriber is given.
bunRedisTransport({ send: async () => null }, { subscriber: bunClient })
void [stats, redisStats]

// ── Adapters ────────────────────────────────────────────────────────────────
const tool = createMastraTool(inOut)
export type ToolTypes = [
	// Raw procedure input in, parsed procedure output out.
	Assert<Equal<InferToolInput<typeof tool>, { id: string }>>,
	Assert<Equal<InferToolOutput<typeof tool>, { ok: boolean }>>
]
const stringInput = fn({
	name: 'stringInput',
	input: z.string(),
	handler: () => 1
})
// @ts-expect-error agent tools need an object input
createMastraTool(stringInput)
const tools = listTools(router, { filter: hasTag('external') })
const toolName: string | undefined = tools[0]?.name
void toolName
mountOrpc(new Hono(), {
	router,
	rpcPrefix: '/rpc',
	openapi: { prefix: '/api', filter: hasTag('external') },
	context: (c, { headers }) =>
		c.req.header('x-deny') ? new Response(null, { status: 401 }) : { headers }
})
mountOrpc(new Hono(), {
	router,
	rpcPrefix: '/rpc',
	// @ts-expect-error the factory must return the router's context
	context: () => ({ headers: 'not headers' })
})
const strict = os
	.$context<{ tenant: string }>()
	.handler(({ context }) => context.tenant)
// @ts-expect-error `context` is required when the base context is not enough
mountOrpc(new Hono(), { router: { strict }, rpcPrefix: '/rpc' })
mountOrpc(new Hono(), {
	router,
	// @ts-expect-error which routes the REST API publishes is an explicit choice
	openapi: { prefix: '/api' }
})
mountOrpc(new Hono(), {
	router,
	openapi: { prefix: '/api', filter: () => true, docs: false }
})
// Several OpenAPI surfaces, docs pages with their own spec options, named
// components, an app-built document and an error body with its status.
const ErrorBody = z.object({ code: z.string(), status: z.number() })
mountOrpc(new Hono(), {
	router,
	errorStatusMap: { RATE_LIMITED: 429 },
	openapi: [
		{ prefix: '/api', filter: () => true },
		{
			prefix: '/v1',
			filter: allOf(hasTag('external'), not(hasTags('internal', 'external'))),
			spec: { base: { security: [{ basicAuth: [] }] } },
			components: {
				Error: ErrorBody,
				Event: { schema: ErrorBody, only: 'output' }
			},
			errorResponseBodyEncoder: (error, status) => ({
				...error.toJSON(),
				status
			}),
			docs: [
				{
					path: '/customer',
					specPath: '/customer/spec.json',
					filter: anyOf(hasTag('external')),
					info: { title: 'Customer API', version: '1.0.0' },
					spec: { version: '3.1.1' }
				},
				{
					document: () =>
						generateOpenApiDocument(router, {
							filter: () => true,
							version: '3.1.1'
						})
				}
			]
		}
	]
})
// biome-ignore format: keep the expected error on one line
// @ts-expect-error a component is named for 'input' or 'output' only
mountOrpc(new Hono(), { router, openapi: { prefix: '/v1', filter: () => true, components: { Error: { schema: ErrorBody, only: 'both' } } } })
// `version` picks oRPC's document type, e.g. OpenAPI 3.1's.
const pinned = generateOpenApiDocument(router, {
	filter: () => true,
	version: '3.1.1'
})
export type PinnedVersion = Assert<
	Equal<Awaited<typeof pinned>, OpenAPIV3_1.OpenAPIObject>
>
// @ts-expect-error what a document lists is an explicit choice
generateOpenApiDocument(router, {})
const corsHeaders: readonly string[] = [
	...CLIENT_REQUEST_HEADERS,
	'authorization'
]
void corsHeaders
const restStatus: number = errorStatusOf(new ORPCError('NOT_FOUND'), {
	NOT_FOUND: 410
})
const clientStatus: number | undefined = responseStatusOf(new Error('offline'))
void [restStatus, clientStatus]
listTools(router, { filter: hasTag('external'), streams: 'throw' })
// @ts-expect-error streams are skipped or thrown on
listTools(router, { filter: hasTag('external'), streams: 'keep' })
// A path constant needs no `as const`.
const rpcPath: string = '/rpc'
createRpcLink({ origin: 'http://localhost', url: rpcPath })
// A host that buffers responses, and a batch of TanStack queries only.
createRpcLink({ url: rpcPath, batch: { mode: 'buffered', only: 'queries' } })
// @ts-expect-error the mode is oRPC's 'streaming' or 'buffered'
createRpcLink({ url: rpcPath, batch: { mode: 'chunked' } })
// @ts-expect-error only queries can be singled out
createRpcLink({ url: rpcPath, batch: { only: 'mutations' } })
// The wire format for tests: bodies are text, decoded values are unknown.
const wireBody: string = encodeRpcResponse({ at: new Date() })
const wireOutput: unknown = decodeRpcResponse(wireBody)
const wireCalls: RpcBatchCall[] = decodeRpcBatchRequest(
	encodeRpcBatchRequest([{ url: '/rpc/ping' }])
)
const wireResults: RpcBatchResult[] = decodeRpcBatchResponse(
	encodeRpcBatchResponse(wireCalls.map(({ id }) => ({ id, output: 1 })))
)
void [wireOutput, wireResults, decodeRpcRequest(encodeRpcRequest(undefined))]

// ── Fetch and Node handlers ─────────────────────────────────────────────────
// Next.js App Router, TanStack Start: (request) => Promise<Response>.
const appRoute: (request: Request) => Promise<Response> = createFetchHandler({
	router,
	rpcPrefix: '/api/rpc',
	context: (request, { headers }) =>
		request.headers.has('x-deny')
			? new Response(null, { status: 401 })
			: { headers }
})
void appRoute
// The body limit is the same option on every adapter.
createFetchHandler({ router, rpcPrefix: '/rpc', maxBodySize: 1_000_000 })
createNodeHandler({ router, rpcPrefix: '/rpc', maxBodySize: 1_000_000 })
mountOrpc(new Hono(), { router, rpcPrefix: '/rpc', maxBodySize: 1_000_000 })
// A limit per procedure: a batch is asked about with no procedure.
createFetchHandler({
	router,
	rpcPrefix: '/rpc',
	maxBodySize: ({ procedure, path }) => {
		// @ts-expect-error a batch has no procedure, so it is checked first
		readFnMeta(procedure)
		const key: string = path.join('.')
		return procedure && key === 'import.upload' ? 10_000_000 : 1_000_000
	}
})
const bodyLimit: MaxBodySize = ({ path }) =>
	path.length ? 2_000_000 : 1_000_000
mountOrpc(new Hono(), { router, rpcPrefix: '/rpc', maxBodySize: bodyLimit })
// @ts-expect-error the function returns a number of bytes
createNodeHandler({ router, rpcPrefix: '/rpc', maxBodySize: () => '1mb' })
// @ts-expect-error the limit is a number of bytes
createFetchHandler({ router, rpcPrefix: '/rpc', maxBodySize: '1mb' })
// @ts-expect-error a handler serves RPC, OpenAPI or both
createFetchHandler({ router })
// @ts-expect-error `context` is required when the base context is not enough
createFetchHandler({ router: { strict }, rpcPrefix: '/rpc' })
createFetchHandler({
	router: { strict },
	openapi: { prefix: '/api', filter: () => true },
	context: () => ({ tenant: 't' })
})
// Next.js Pages Router: a NextApiHandler, also through a wrapper such as
// withInRequestStorage(handler).
type NextApiHandlerLike = (
	req: IncomingMessage & { query: Partial<Record<string, string | string[]>> },
	res: ServerResponse & { status(code: number): unknown }
) => unknown
const withRequestStorage = (handler: NextApiHandlerLike): NextApiHandlerLike =>
	handler
const pagesRoute: NextApiHandlerLike = withRequestStorage(
	createNodeHandler({
		router,
		rpcPrefix: '/api/rpc',
		context: async (req, { headers, timing }) => ({
			headers,
			user: await timed(timing, 'auth_ms', async () =>
				req.headers.authorization
					? { id: 'u1', locale: 'en', flags: [] }
					: undefined
			)
		})
	})
)
void pagesRoute
createNodeHandler({
	router,
	rpcPrefix: '/rpc',
	// @ts-expect-error the factory must return the router's context
	context: () => ({ headers: 'not headers' })
})
// @ts-expect-error a handler serves RPC, OpenAPI or both
createNodeHandler({ router })
// Procedures opt into response headers through their context; others are unchanged.
const cachedLookup = os
	.$context<{ headers: Headers; resHeaders?: Headers }>()
	.handler(({ context }) => {
		context.resHeaders?.set('cdn-cache-control', 'public, s-maxage=300')
		return 1
	})
createNodeHandler({ router: { cachedLookup, ...router }, rpcPrefix: '/rpc' })

// ── Client ──────────────────────────────────────────────────────────────────
const client: RouterClient<typeof router> = createORPCClient(
	createRpcLink({
		origin: 'http://localhost',
		url: '/rpc',
		batch: { maxSize: 10 }
	})
)
client.inOnly({ n: 1 }).then((result) => {
	const doubled: number = result.doubled
	void doubled
})
// @ts-expect-error input is typed from the server
client.inOnly({ n: '1' })
const isMissing: boolean = hasOrpcErrorCode(new Error('x'), 'NOT_FOUND')
void isMissing
// `expo/fetch`'s signature, so passing it type-checks.
declare const expoFetch: (
	input: string | URL | Request,
	init?: {
		body?: RequestInit['body']
		headers?: RequestInit['headers']
		method?: string
		signal?: AbortSignal | null
		credentials?: RequestInit['credentials']
		redirect?: RequestInit['redirect']
	}
) => Promise<Response>
createBetterAuthExpoLink<{ keepalive?: boolean }>({
	origin: 'http://localhost',
	url: '/rpc',
	fetch: expoFetch,
	native: true,
	getCookie: () => null
})
createBetterAuthExpoLink({
	origin: 'http://localhost',
	url: '/rpc',
	// @ts-expect-error a fetch must resolve to a response oRPC can read
	fetch: async () => ({ status: 200 }),
	native: true
})

// ── Transformed schemas ─────────────────────────────────────────────────────
const lengthOut = z.string().transform((value) => value.length)
const measured = fn({
	name: 'measured',
	input: z.object({ at: z.string().transform((value) => new Date(value)) }),
	output: lengthOut,
	handler: ({ input }) => input.at.toISOString()
})
export type Transformed = [
	Assert<Equal<InferRouterInputs<{ m: typeof measured }>['m'], { at: string }>>,
	Assert<Equal<InferRouterOutputs<{ m: typeof measured }>['m'], number>>
]
// biome-ignore format: the expected error must stay on one line
// @ts-expect-error the handler returns the output schema's input (string)
fn({ name: 'badMeasured', output: lengthOut, handler: () => 3 })
const transformedEvents = createPubSub({
	authFn: true,
	name: 'transformedEvents',
	channel: 'x',
	inputSchema: z.object({}),
	eventSchema: z.object({
		at: z.string().transform((value) => new Date(value))
	}),
	filterFn: ({ data }) => data.at instanceof Date
})
transformedEvents.publish({ at: '2026-01-01' })
// @ts-expect-error publish takes the event schema input
transformedEvents.publish({ at: new Date() })

// ── Context-checked calls ───────────────────────────────────────────────────
const tenantOnly = os
	.$context<{ tenant: string }>()
	.handler(({ context }) => context.tenant)
fn({
	name: 'callsTenant',
	handler: ({ call }) =>
		// @ts-expect-error the protected context has no tenant
		call(tenantOnly, undefined)
})
const { createCall } = createFn({
	procedures: { public: os },
	default: 'public'
})
createCall({ tenant: 't' })(tenantOnly, undefined)
// @ts-expect-error the context lacks tenant
createCall({})(tenantOnly, undefined)

// ── Option collisions ───────────────────────────────────────────────────────
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error `name` is a route option
	guards: { name: (_value: string) => {} }
})
createFn({
	procedures: { public: os },
	default: 'public',
	// Namespaced metadata may use native option names.
	meta: defineMeta<{ path?: string }>()
})

// ── Extras ──────────────────────────────────────────────────────────────────
const asyncExtras = createFn({
	procedures: { public: os },
	default: 'public',
	extras: async () => ({ db: { ready: true as const } })
})
asyncExtras.fn({
	name: 'usesDb',
	handler: ({ db }) => {
		const ready: true = db.ready
		return ready
	}
})
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error extras need known keys
	extras: () => ({}) as Record<string, number>
})

// ── No default procedure: every route names one ─────────────────────────────
const explicit = createFn({
	procedures: { public: base, protected: authed }
})
explicit.fn({
	name: 'explicitProtected',
	procedure: 'protected',
	handler: ({ context }) => context.user.id
})
// @ts-expect-error `procedure` is required without a default
explicit.fn({ name: 'missingProcedure', handler: () => 1 })

// Adoption contracts: no assertions at the common route/handler boundary.
const native = fn({
	name: 'nativeIterator',
	output: eventIterator(z.number()),
	stream: true,
	handler: async function* () {
		yield 1
	}
})
createStreamManifest({ watch: native })
const typedErrors = fn({
	name: 'typedErrors',
	input: z.object({ id: z.string() }),
	errors: { DOMAIN: { data: z.object({ id: z.string() }) } },
	guardResolvers: {
		permission: ({ input }) => ({ resource: input.id, action: 'read' })
	},
	handler: ({ errors, lastEventId }) => {
		const cursor: string | undefined = lastEventId
		void cursor
		// @ts-expect-error declared error data is checked
		errors.DOMAIN({ data: { id: 1 } })
		throw errors.DOMAIN({ data: { id: 'correct' } })
	}
})
void typedErrors
const foreignFactory = createFn({
	procedures: { public: os },
	default: 'public',
	meta: defineMeta<{ risk?: number }>()
})
const foreign = foreignFactory.fn({
	name: 'foreign',
	meta: { risk: 123 },
	handler: () => 1
})
const honest: number | undefined = readMeta(foreign).meta.risk
void honest
// @ts-expect-error metadata follows the foreign procedure
const dishonest: 'low' | 'high' | undefined = readMeta(foreign).meta.risk
void dishonest
const scoped = createFn({
	procedures: { public: base, protected: authed },
	default: 'protected',
	extrasByProcedure: {
		protected: ({ context }) => ({
			t: (key: string) => `${context.user.id}:${key}`
		})
	},
	extras: ({ procedure, context }) => {
		if (procedure === 'protected') {
			const id: string = context.user.id
			void id
		}
		return {}
	},
	onCompleted: (event) => {
		if (event.handlerStarted && event.procedure === 'protected') {
			const id: string = event.context.user.id
			void id
		}
	}
})
scoped.fn({ name: 'protectedExtras', handler: ({ t }) => t('hello') })
scoped.fn({
	name: 'publicExtras',
	procedure: 'public',
	handler: (params) => {
		// @ts-expect-error protected extras are absent on a public route
		return params.t('hello')
	}
})
// Regression: zero-argument and context-reading scoped extras mixed, no explicit generics.
type ShopAdmin = { surface: 'admin'; shop: string }
type ShopFront = { surface: 'storefront'; shop: string }
const shopPublic = os.$context<{ shopify?: ShopAdmin | ShopFront }>()
const shopAdmin = shopPublic.use(({ next }) =>
	next({ context: { shopify: { surface: 'admin', shop: 'a' } as ShopAdmin } })
)
const shopFront = shopPublic.use(({ next }) =>
	next({
		context: { shopify: { surface: 'storefront', shop: 'f' } as ShopFront }
	})
)
const shop = createFn({
	procedures: { public: shopPublic, admin: shopAdmin, storefront: shopFront },
	extras: () => ({ db: 1 }),
	extrasByProcedure: {
		public: () => ({ shopify: undefined }),
		admin: ({ context }) => ({ shopify: context.shopify }),
		storefront: ({ context }) => ({ shopify: context.shopify })
	},
	onCompleted: (event) => {
		if (event.handlerStarted && event.procedure !== 'public')
			return { shop: event.context.shopify.shop }
	}
})
shop.fn({
	name: 'adminShop',
	procedure: 'admin',
	handler: ({ shopify, db }) => {
		const surface: 'admin' = shopify.surface
		return `${surface}${db}`
	}
})
shop.fn({
	name: 'publicShop',
	procedure: 'public',
	handler: ({ shopify }) => {
		const none: undefined = shopify
		return none
	}
})
// Scoped extras that override a key across procedures remain overridable in createTestCall.
shop.createTestCall(
	{},
	{ extras: { shopify: { surface: 'admin', shop: 'a' }, db: 2 } }
)
procedureCommands(
	{ tenantOnly },
	{
		// @ts-expect-error the router requires tenant in its initial context
		context: () => ({})
	}
)
procedureCommands({ tenantOnly }, { context: () => ({ tenant: 't' }) })
createFn({
	procedures: { public: shopPublic, admin: shopAdmin },
	extrasByProcedure: {
		public: () => ({ ok: 1 }),
		// @ts-expect-error mixed scoped extras still cannot shadow handler parameters
		admin: ({ context }) => ({ input: context.shopify })
	}
})
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error scoped extras need finite keys
	extrasByProcedure: { public: () => ({}) as Record<string, number> }
})
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error inferred guard return values cannot be numbers
	guards: { permission: () => 123 }
})
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error extras cannot shadow built-in fields
	extras: () => ({ input: 'shadow' })
})
createFn({
	procedures: { public: os },
	default: 'public',
	// @ts-expect-error scoped extras cannot shadow built-in fields
	extrasByProcedure: { public: () => ({ logger: 'shadow' }) }
})
const mcpServer = new Server(
	{ name: 'consumer', version: '1' },
	{ capabilities: { tools: {} } }
)
registerMcpTools(
	mcpServer,
	{ foreign },
	{ filter: () => true, context: () => ({}) }
)
registerMcpTools(
	mcpServer,
	{ tenantOnly },
	{
		filter: () => true,
		// @ts-expect-error the router requires tenant in its initial context
		context: () => ({})
	}
)
const preparedV1 = prepareMcpTools({ tenantOnly }, { filter: () => true })
registerPreparedMcpTools(mcpServer, preparedV1, {
	context: () => ({ tenant: 't1' }),
	include: (tool, context) => {
		const tenant: string = context.tenant
		const name: string = tool.name
		return tenant.length > 0 && name.length > 0
	}
})
registerPreparedMcpTools(mcpServer, preparedV1, {
	context: () => ({ tenant: 't1' }),
	// @ts-expect-error include must return boolean or Promise<boolean>
	include: (_tool, context) => context.tenant
})
const mcpServerV2 = new McpServerV2(
	{ name: 'consumer', version: '1' },
	{ capabilities: { tools: {} } }
)
registerMcpToolsV2(
	mcpServerV2.server,
	{ foreign },
	{ filter: () => true, context: () => ({}) }
)
registerMcpToolsV2(
	mcpServerV2.server,
	{ tenantOnly },
	{
		filter: () => true,
		// @ts-expect-error the router requires tenant in its initial context
		context: () => ({})
	}
)
const preparedV2 = prepareMcpToolsV2({ tenantOnly }, { filter: () => true })
registerPreparedMcpToolsV2(mcpServerV2.server, preparedV2, {
	context: ({ authInfo }) => {
		const typed: AuthInfoV2 | undefined = authInfo
		void typed
		return { tenant: authInfo?.clientId ?? 't1' }
	},
	include: async (tool, context) => {
		const meta = readMeta(tool.procedure)
		const risk: 'low' | 'high' | undefined = meta.meta.risk
		const proc: 'public' | 'protected' | undefined = meta.procedure
		void [risk, proc]
		return context.tenant.length > 0 && tool.name.length > 0
	}
})
// Passing McpServer directly works for both SDK v1 and SDK v2, alongside full annotations and title.
const mcpWrapperV1 = new McpServerV1(
	{ name: 'consumer-v1', version: '1' },
	{ capabilities: { tools: {} } }
)
registerMcpTools(
	mcpWrapperV1,
	{ foreign },
	{
		filter: (proc) => readMeta(proc).procedure !== 'public',
		annotations: (proc) => ({
			destructiveHint: readMeta(proc).meta.risk === 'high',
			idempotentHint: undefined,
			openWorldHint: false
		}),
		title: (proc) => readMeta(proc).summary,
		context: ({ authInfo }) => {
			const typed: AuthInfoV1 | undefined = authInfo
			void typed
			return {}
		}
	}
)
registerMcpToolsV2(
	mcpServerV2,
	{ foreign },
	{
		filter: () => true,
		annotations: () => ({ readOnlyHint: true, destructiveHint: false }),
		title: () => 'Foreign tool',
		context: () => ({})
	}
)
registerPreparedMcpToolsV2(mcpServerV2, preparedV2, {
	context: () => ({ tenant: 't1' })
})
registerMcpToolsV2(
	mcpServerV2,
	{ foreign },
	{
		filter: () => true,
		// @ts-expect-error annotations hints must be booleans
		annotations: () => ({ destructiveHint: 'yes' }),
		context: () => ({})
	}
)
registerMcpToolsV2(
	mcpServerV2,
	{ foreign },
	{
		filter: () => true,
		// @ts-expect-error title must return string or undefined
		title: () => 42,
		context: () => ({})
	}
)
const unknownError: unknown = new Error()
if (hasOrpcErrorCode(unknownError, 'NOT_FOUND')) {
	const code: 'NOT_FOUND' = unknownError.code
	const data: unknown = unknownError.data
	void code
	void data
}

// State and wire schemas must be declared for reducers/patches.
// biome-ignore format: keep the overload error on the expected line
// @ts-expect-error transformer state needs a parsed-state schema
fnLive({ name: 'missingStateSchema', input: z.object({}), handler: () => 1, live: { channel: 'x', eventSchema: z.object({}), transformerFn: () => 2 } })
// biome-ignore format: keep the overload error on the expected line
// @ts-expect-error the state schema's output must match the route output
fnLive({ name: 'wrongStateSchema', input: z.object({}), output: z.object({ n: z.number() }), handler: () => ({ n: 1 }), live: { channel: 'x', eventSchema: z.object({}), stateSchema: z.object({ n: z.string() }), transformerFn: ({ previous }) => previous } })
// biome-ignore format: keep the overload error on the expected line
// @ts-expect-error patch output needs a separate wire schema
fnLive({ name: 'missingPatchSchema', input: z.object({}), handler: () => 1, live: { channel: 'x', eventSchema: z.object({}), stateSchema: z.number(), transformerFn: () => fnLivePatch(2, { delta: 1 }) } })

// ── Vue and React ───────────────────────────────────────────────────────────
const getOrder = fnLive({
	name: 'order.get',
	input: z.object({ id: z.string() }),
	handler: ({ input }) => ({ id: input.id, total: 1 }),
	live: { eventSchema: z.object({ id: z.string() }), channel: 'orders' }
})
const updateOrder = fn({
	name: 'order.update',
	input: z.object({
		id: z.string(),
		status: z.enum(['open', 'held']),
		note: z.string().optional()
	}),
	handler: ({ input }) => ({ id: input.id, total: 1 })
})
const orderStats = fn({
	name: 'order.stats',
	input: z.object({}),
	handler: () => ({ pendingCount: 0 })
})
const appClient: RouterClient<{
	order: {
		get: typeof getOrder.procedure
		watch: typeof getOrder.subscribe
		update: typeof updateOrder
		stats: typeof orderStats
	}
	list: { get: typeof list.procedure; watch: typeof list.subscribe }
	realtime: { changes: typeof changes }
	typed: { errors: typeof typedErrors }
}> = createORPCClient(
	createRpcLink({ origin: 'http://localhost', url: '/rpc' })
)
const appUtils = createTanstackQueryUtils(appClient)
type Order = { id: string; total: number }
declare module 'orpc-fn/vue' {
	interface Register {
		utils: typeof appUtils
	}
}
// Hooks run inside a component; these only need to compile.
export function useConsumerHooks() {
	// Registered utils reach every callback without type arguments, and
	// TanStack's own generics come through: `select`, tagged keys, page
	// params and declared errors.
	const api = vue.useApiClient()
	const orderQuery = api.useQuery((o) =>
		o.order.get.queryOptions({ input: { id: '1' } })
	)
	const orderTotal = api.useQuery((o) =>
		o.order.get.queryOptions({
			input: { id: '1' },
			select: (order) => order.total
		})
	)
	const cachedOrder = api.getQueryData((o) =>
		o.order.get.queryKey({ input: { id: '1' } })
	)
	api.setQueryData(
		(o) => o.order.get.queryKey({ input: { id: '1' } }),
		(previous) => previous && { ...previous, total: previous.total + 1 }
	)
	const pages = api.useInfiniteQuery((o) =>
		o.order.get.infiniteOptions({
			input: (page: number) => ({ id: String(page) }),
			initialPageParam: 0,
			getNextPageParam: (last) => last.total
		})
	)
	const failing = api.useMutation((o) => o.typed.errors.mutationOptions())
	// The mutation's input comes from the route; a narrower `initialInput` is
	// checked against it and does not narrow the form state.
	const draft = { id: '1', status: 'open' as const }
	const form = api.useMutation(
		(o) =>
			o.order.update.mutationOptions({
				onSuccess: (result) => void result.total
			}),
		{ initialInput: draft }
	)
	form.inputData.value.note = 'rush'
	form.inputData.value.status = 'held'
	form.mutate({ id: '1', status: 'held', note: 'rush' })
	form.mutate(undefined, { onSuccess: (result) => void result.total })
	// `initialInput` is checked against the route input. TypeScript 5.7 reports
	// it at the call and later versions at the property, so it stays on one line.
	// biome-ignore format: the expected error must stay on one line
	// @ts-expect-error status 'closed' is not a route input
	api.useMutation((o) => o.order.update.mutationOptions(), { initialInput: { id: '1', status: 'closed' } })
	// Callback options see the route output.
	const stats = api.useQuery((o) =>
		o.order.stats.queryOptions({
			input: {},
			refetchInterval: (query) =>
				query.state.data?.pendingCount ? 30_000 : false
		})
	)
	// The registered utils are the default, also through `ReturnType`.
	const invalidate: vue.ApiClient['invalidate'] = api.invalidate
	const viaReturnType: ReturnType<typeof vue.useApiClient>['invalidate'] =
		invalidate
	viaReturnType((o) => o.order.get.key())
	api.orpc.order.get.queryOptions({ input: { id: '1' } })
	const liveOrder = vue.useLiveQuery(
		{ id: '1' },
		(input, o) => o.order.get.queryOptions({ input }),
		(o) => o.order.watch.call
	)
	// vue-query's own options pass through, e.g. `shallow` for large payloads.
	vue.useLiveQuery(
		{ id: '1' },
		(input, o) => ({ ...o.order.get.queryOptions({ input }), shallow: true }),
		(o) => o.order.watch.call
	)
	// biome-ignore format: keep the overload error on the expected line
	// @ts-expect-error the input is typed from the procedure
	vue.useLiveQuery({ id: 1 }, (input, o) => o.order.get.queryOptions({ input: { id: String(input.id) } }), (o) => o.order.watch.call)
	// biome-ignore format: keep the overload error on the expected line
	// @ts-expect-error a patch stream needs `applyEvent` to fold events into the cache
	vue.useLiveQuery({ org: 'a' }, (input, o) => o.list.get.queryOptions({ input }), (o) => o.list.watch.call)
	vue.useLiveQuery(
		{ org: 'a' },
		(input, o) => o.list.get.queryOptions({ input }),
		(o) => o.list.watch.call,
		{
			applyEvent: (event, previous) => ('touched' in event ? previous : event)
		}
	)
	// biome-ignore format: keep the overload error on the expected line
	// @ts-expect-error `select` changes the cache type, so the stream needs `applyEvent`
	vue.useLiveQuery({ id: '1' }, (input, o) => o.order.get.queryOptions({ input }), (o) => o.order.watch.call, { select: (order: Order) => order.total })
	// The server's `invalidationStream` route plugs straight into the client.
	vue.useInvalidationStream({}, (o) => o.realtime.changes.call, {
		domains: { tenant: { queryKeys: [appUtils.order.key()] } },
		onEvent: (event) => {
			if (event.domain === 'tenant') void event.kind
		}
	})
	vue.useInvalidationStream({}, (o) => o.realtime.changes.call, {
		// @ts-expect-error domains are the stream's domains
		domains: { shipment: { queryKeys: [] } }
	})
	react.useInvalidationStream({}, appClient.realtime.changes, {
		domains: { room: { debounceMs: 500, queryKeys: [appUtils.order.key()] } }
	})

	// React takes the client procedure as is.
	react.useOrpcSubscription({ org: 'a' }, appClient.list.watch, {
		onEvent: (event, { input }) => {
			const org: string = input.org
			void [event, org]
		}
	})
	// @ts-expect-error the input is typed from the procedure
	react.useOrpcSubscription({ org: 1 }, appClient.list.watch)
	const reactOrder = react.useLiveQuery(
		{ id: '1' },
		(input) => appUtils.order.get.queryOptions({ input }),
		appClient.order.watch
	)
	return [
		orderQuery,
		liveOrder,
		reactOrder,
		orderTotal,
		cachedOrder,
		pages,
		failing,
		form,
		stats
	] as const
}
type Hooks = ReturnType<typeof useConsumerHooks>
export type ClientHookTypes = [
	Assert<Equal<Hooks[0]['data']['value'], Order | undefined>>,
	Assert<Equal<Hooks[1]['data']['value'], Order | undefined>>,
	Assert<Equal<Hooks[2]['data'], Order | undefined>>,
	Assert<Equal<Hooks[3]['data']['value'], number | undefined>>,
	Assert<Equal<Hooks[4], Order | undefined>>,
	Assert<Equal<NonNullable<Hooks[5]['data']['value']>['pageParams'], number[]>>,
	Assert<
		Equal<
			Extract<
				NonNullable<Hooks[6]['error']['value']>,
				{ code: 'DOMAIN' }
			>['data'],
			{ id: string }
		>
	>,
	Assert<
		Equal<
			Hooks[7]['inputData']['value'],
			{ id: string; status: 'open' | 'held'; note?: string | undefined }
		>
	>,
	Assert<Equal<Hooks[8]['data']['value'], { pendingCount: number } | undefined>>
]

// A recursive output (`z.json()`) tags oRPC's query key with a type vue-query
// walked deeply, failing with TS2589 "excessively deep" at the call.
const jsonDelivery = fnLive({
	name: 'delivery.get',
	input: z.object({ id: z.string() }),
	output: z.object({ id: z.string(), body: z.json() }),
	handler: ({ input }) => ({ id: input.id, body: { status: 200 } }),
	live: { eventSchema: z.object({ id: z.string() }), channel: 'deliveries' }
})
const findDelivery = fn({
	name: 'delivery.find',
	input: z.object({ id: z.string() }),
	output: z.object({ id: z.string(), body: z.json() }).nullable(),
	handler: () => null
})
const jsonClient: RouterClient<{
	delivery: {
		find: typeof findDelivery
		get: typeof jsonDelivery.procedure
		watch: typeof jsonDelivery.subscribe
	}
}> = createORPCClient(
	createRpcLink({ origin: 'http://localhost', url: '/rpc' })
)
const jsonUtils = createTanstackQueryUtils(jsonClient)
type JsonDelivery = { id: string; body: z.core.util.JSONType }
export function useJsonOutputHooks() {
	const api = vue.useApiClient({ orpc: jsonUtils })
	const delivery = api.useQuery((o) =>
		o.delivery.get.queryOptions({ input: { id: '1' } })
	)
	const deliveryId = api.useQuery((o) =>
		o.delivery.get.queryOptions({
			input: { id: '1' },
			select: (value) => value.id
		})
	)
	const liveDelivery = vue.useLiveQuery(
		{ id: '1' },
		(input, o) => o.delivery.get.queryOptions({ input }),
		(o) => o.delivery.watch.call,
		{ orpc: jsonUtils }
	)
	const reactDelivery = react.useLiveQuery(
		{ id: '1' },
		(input) => jsonUtils.delivery.get.queryOptions({ input }),
		jsonClient.delivery.watch
	)
	return [delivery, deliveryId, liveDelivery, reactDelivery] as const
}
type JsonHooks = ReturnType<typeof useJsonOutputHooks>
export type JsonOutputHookTypes = [
	Assert<Equal<JsonHooks[0]['data']['value'], JsonDelivery | undefined>>,
	Assert<Equal<JsonHooks[1]['data']['value'], string | undefined>>,
	Assert<Equal<JsonHooks[2]['data']['value'], JsonDelivery | undefined>>,
	Assert<Equal<JsonHooks[3]['data'], JsonDelivery | undefined>>
]

// An explicit data type, and an app helper that passes options along: oRPC 2
// types `queryFn` and `throwOnError` with its tagged key, so the helper types
// its options as `ApiQueryOptions` rather than vue-query's `UseQueryOptions`.
type MaybeDelivery = JsonDelivery | null
function useDeliveryLive<TInput extends { id: string }, TSnapshot, TOrpc>(
	input: TInput,
	route: {
		queryOptions: (
			input: TInput,
			o: TOrpc
		) => vue.ApiQueryOptions<TSnapshot, Error> & { queryKey: QueryKey }
		subscribe: vue.OrpcSubscribeFn<TInput, TSnapshot, TOrpc>
		orpc: TOrpc
	}
) {
	return vue.useLiveQuery<
		TInput,
		TSnapshot,
		TSnapshot,
		TSnapshot,
		Error,
		TOrpc
	>(input, route.queryOptions, route.subscribe, { orpc: route.orpc })
}
export function useExplicitQueryTypes() {
	const api = vue.useApiClient({ orpc: jsonUtils })
	const polled = api.useQuery<MaybeDelivery>((o) => ({
		...o.delivery.find.queryOptions({ input: { id: '1' } }),
		enabled: true,
		refetchInterval: (query) => (query.state.data?.id ? 1000 : false)
	}))
	const live = useDeliveryLive(
		{ id: '1' },
		{
			queryOptions: (input, o) => o.delivery.get.queryOptions({ input }),
			subscribe: (o) => o.delivery.watch.call,
			orpc: jsonUtils
		}
	)
	return [polled, live] as const
}
type ExplicitHooks = ReturnType<typeof useExplicitQueryTypes>
export type ExplicitQueryTypes = [
	Assert<Equal<ExplicitHooks[0]['data']['value'], MaybeDelivery | undefined>>,
	Assert<Equal<ExplicitHooks[1]['data']['value'], JsonDelivery | undefined>>
]

// ── Audit type contracts ────────────────────────────────────────────────────
const auditBase = os.$context<{ user?: { id: string }; headers?: Headers }>()
const auditAuthed = auditBase.use(({ context, next }) => {
	if (!context.user) throw new Error('unauth')
	return next({ context: { user: context.user } })
})

// Without `createFn({ audit })`: `extras: () => ({ audit })` stays valid and
// route `audit` option is rejected.
const appAuditExtraFactory = createFn({
	procedures: { public: auditBase },
	default: 'public',
	extras: () => ({ audit: { log: (msg: string) => msg } })
})
export const appAuditExtraRoute = appAuditExtraFactory.fn({
	name: 'appAuditExtra.read',
	handler: ({ audit }) => audit.log('ok')
})
export const disallowAuditWithoutFactoryConfig = appAuditExtraFactory.fn({
	name: 'appAuditExtra.auditOption',
	// @ts-expect-error audit option is disallowed when createFn({ audit }) is omitted
	audit: true,
	handler: () => 'ok'
})

// With `createFn({ audit })`: typed metadata, recorder injection, route `audit`
// before and after `handler` preserving inferred output types, and `audit` extra rejected.
const auditedConsumerFactory = createFn({
	procedures: { public: auditBase, authed: auditAuthed },
	default: 'authed',
	audit: {
		metadata: defineMeta<{ ticketId?: string; severity?: 'low' | 'high' }>(),
		sink: (events) => {
			const ticket: string | undefined = events[0]?.metadata?.ticketId
			void ticket
		},
		onError: (_err, { phase }) => {
			const p:
				| 'resolve'
				| 'redact'
				| 'beforeEmit'
				| 'sink'
				| 'flush'
				| 'shutdown' = phase
			void p
		},
		resolveActor: (params) => {
			if (params.contextReady && params.procedure === 'authed') {
				return { id: params.context.user.id, type: 'user' }
			}
			return undefined
		}
	}
})

// Audit BEFORE handler (inferred output + explicit output).
const auditBeforeInferred = auditedConsumerFactory.fn({
	name: 'audit.beforeInferred',
	input: z.object({ id: z.string() }),
	audit: {
		action: 'item.updated',
		target: ({ input, context }) => ({
			type: 'item',
			id: `${context.user.id}:${input.id}`
		}),
		metadata: { ticketId: 'SEC-1', severity: 'high' }
	},
	handler: ({ input, audit }) => {
		audit.reason('ok')
		audit.metadata({ severity: 'low' })
		return { id: input.id, count: 42 as const }
	}
})

// Audit AFTER handler (inferred output + explicit output).
const auditAfterExplicit = auditedConsumerFactory.fn({
	name: 'audit.afterExplicit',
	input: z.object({ id: z.string() }),
	output: z.object({ ok: z.boolean() }),
	handler: ({ audit }) => {
		audit.target({ type: 'item', id: '1' })
		return { ok: true }
	},
	audit: {
		captureInput: true,
		metadata: ({ input }) => ({ ticketId: input.id })
	}
})

const auditBeforeNoInput = auditedConsumerFactory.fn({
	name: 'audit.beforeNoInput',
	audit: true,
	handler: () => ({ pong: true as const })
})

const auditedConsumerClient: RouterClient<{
	beforeInferred: typeof auditBeforeInferred
	afterExplicit: typeof auditAfterExplicit
	beforeNoInput: typeof auditBeforeNoInput
}> = createORPCClient(
	createRpcLink({ origin: 'http://localhost', url: '/rpc' })
)

export type AuditClientOutputChecks = [
	Assert<
		Equal<
			Awaited<ReturnType<typeof auditedConsumerClient.beforeInferred>>,
			{ id: string; count: 42 }
		>
	>,
	Assert<
		Equal<
			Awaited<ReturnType<typeof auditedConsumerClient.afterExplicit>>,
			{ ok: boolean }
		>
	>,
	Assert<
		Equal<
			Awaited<ReturnType<typeof auditedConsumerClient.beforeNoInput>>,
			{ pong: true }
		>
	>
]

// `FnRouteOptions` includes typed `audit` option.
type AuditedFactoryDef = typeof auditedConsumerFactory extends {
	fn: Fn<infer D extends FnDefinition>
}
	? D
	: never
export const auditRouteOptionsCheck: FnRouteOptions<
	AuditedFactoryDef,
	'authed',
	{ id: string }
> = {
	name: 'route.opt',
	audit: {
		target: ({ input, context }) => ({
			type: 'x',
			id: `${input.id}:${context.user.id}`
		}),
		metadata: { severity: 'low' }
	}
}

// Reject `extras` shadowing `audit` when `createFn({ audit })` is configured.
createFn({
	procedures: { public: auditBase },
	default: 'public',
	// @ts-expect-error extras cannot shadow `audit` when audit is enabled
	extras: () => ({ audit: 'shadow' }),
	audit: {
		sink: () => {},
		onError: () => {},
		resolveActor: () => undefined
	}
})

createFn({
	procedures: { public: auditBase },
	default: 'public',
	extrasByProcedure: {
		// @ts-expect-error scoped extras cannot shadow `audit` when audit is enabled
		public: () => ({ audit: 'shadow' })
	},
	audit: {
		sink: () => {},
		onError: () => {},
		resolveActor: () => undefined
	}
})

// `fnLive`, `createPubSub`, and `defineScopedChangeBus` accept typed `audit` options.
export const auditedLiveRoute = auditedConsumerFactory.fnLive({
	name: 'audit.live',
	input: z.object({ id: z.string() }),
	audit: {
		target: ({ input, context }) => ({
			type: 'live',
			id: `${context.user.id}:${input.id}`
		}),
		metadata: { severity: 'high' }
	},
	handler: ({ input, audit }) => {
		audit.metadata({ ticketId: input.id })
		return { id: input.id }
	},
	live: {
		eventSchema: z.object({ id: z.string() }),
		channel: ({ id }) => `audit:${id}`,
		audit: { action: 'audit.live.sub', onFailure: 'closed' }
	}
})

export const auditedPubSubRoute = auditedConsumerFactory.createPubSub({
	name: 'audit.pubsub',
	channel: 'audit:pub',
	inputSchema: z.object({ room: z.string() }),
	eventSchema: z.object({ room: z.string() }),
	authFn: true,
	audit: {
		target: ({ input }) => ({ type: 'room', id: input.room }),
		metadata: { severity: 'low' }
	}
})

const defineAuditedChangeBus = defineScopedChangeBus(
	auditedConsumerFactory.createPubSub,
	{
		subscribe: () => 'scope-1',
		publish: (event: { scope: string }) => event.scope
	}
)
export const auditedScopedBus = defineAuditedChangeBus({
	name: 'audit.scoped',
	prefix: 'audit:scoped',
	eventSchema: z.object({ scope: z.string() }),
	audit: { action: 'audit.scoped.watch', metadata: { severity: 'low' } }
})

const strictFactory = createFn({
	procedures: { staff: os },
	default: 'staff',
	guards: {
		permission: (_value: string | undefined) => true,
		resource: (_value: unknown) => true,
		flag: (_value: string) => true
	},
	requiredGuardValues: ['permission', 'resource'],
	errorMessages: 'none'
})
strictFactory.fn({
	name: 'strict.ok',
	guardResolvers: { permission: async () => 'read', flag: () => undefined },
	handler: () => true
})
const skipped = { permission: () => undefined }
const routeOptions = {
	name: 'skip',
	guardResolvers: skipped,
	handler: () => true
}
// @ts-expect-error strict guard resolvers cannot implicitly skip a check
strictFactory.fn(routeOptions)
const typo = {
	procedures: { staff: os },
	guards: { permission: (_value: string) => true },
	requiredGuardValues: ['typo'] as const
}
// @ts-expect-error unknown guard
createFn(typo)
const badLive = {
	...routeOptions,
	input: z.object({}),
	live: { channel: 'strict', eventSchema: z.object({}) }
}
// @ts-expect-error strict live query resolver must return a decision
strictFactory.fnLive(badLive)
const projected = createMastraTool(inOut, {
	outputSchema: z.object({ label: z.string() }),
	projectOutput: (result) => ({ label: result.ok ? 'ok' : 'failed' })
})
export type ProjectedTool = Assert<
	Equal<InferToolOutput<typeof projected>, { label: string }>
>
const invalidOutput = { outputSchema: z.string(), projectOutput: () => true }
// @ts-expect-error projection must produce schema input
createMastraTool(inOut, invalidOutput)
// @ts-expect-error no projection without validation
createMastraTool(inOut, { projectOutput: () => true })
const output = projectMcpOutput(inOut, {
	outputSchema: z.boolean(),
	projectOutput: (result) => result.ok
})
prepareMcpTools({ inOut }, { filter: () => true, outputs: [output] })
projectMcpOutput(inOut, {
	outputSchema: z.string(),
	// @ts-expect-error unknown procedure result field
	projectOutput: (result) => result.missing
})
// @ts-expect-error a required guard must be registered
createFn({ procedures: { staff: os }, requiredGuardValues: ['permission'] })

// @ts-expect-error required values exclude explicit undefined even if the guard accepts it
strictFactory.fn({ name: 'static', permission: undefined, handler: () => true })
const missingResource = { resource: () => undefined }
// @ts-expect-error an unknown parameter type must still require a resolver result
strictFactory.fn({ ...routeOptions, guardResolvers: missingResource })

declare const originalOptions: Omit<
	CreateFnOptions<
		{ public: typeof os },
		'public',
		Record<never, never>,
		Record<never, never>,
		Record<never, never>,
		string,
		undefined,
		FnLogger
	>,
	'audit'
>
createFn(originalOptions)
