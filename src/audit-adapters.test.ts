import { describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RequestContext } from '@mastra/core/request-context'
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport as SdkInMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server as SdkServer } from '@modelcontextprotocol/sdk/server/index.js'
import { createORPCClient } from '@orpc/client'
import { os, type RouterClient } from '@orpc/server'
import { defineCli } from 'hanzio/cli'
import { Hono } from 'hono'
import { z } from 'zod'
import { quiet } from '../tests/fixture.js'
import { AUDIT_CALL_META } from './audit/bridge.js'
import { createRpcLink } from './client.js'
import { createFetchHandler } from './fetch.js'
import { mountOrpc } from './hono.js'
import {
	type AuditEvent,
	type AuditRawRequest,
	createFn,
	defineMeta,
	withFnMeta
} from './index.js'
import { createMastraTool } from './mastra.js'
import { registerMcpTools as registerSdkMcpTools } from './mcp/sdk.js'
import { createNodeHandler } from './node.js'
import { procedureCommands } from './procedure-cli.js'

type Ctx = { headers?: Headers; userId?: string }
const base = os.$context<Ctx>()

describe('adapter channel attribution', () => {
	test('Hono, Fetch, and Node adapters emit rpc/openapi channels, request metadata, Node remoteAddress, and shared batch correlationId', async () => {
		const events: AuditEvent[] = []
		const rawRequests: Array<AuditRawRequest | undefined> = []
		const completedContexts: unknown[] = []

		const { fn, createRouter } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			onCompleted: (event) => {
				completedContexts.push(event.context)
			},
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined,
				resolveRequest: ({ request }) => {
					rawRequests.push(request)
					return {
						...(request?.remoteAddress ? { ip: request.remoteAddress } : {}),
						...(request?.method ? { method: request.method } : {}),
						...(request?.path ? { path: request.path } : {}),
						...(request?.headers?.get('user-agent')
							? { userAgent: request.headers.get('user-agent')! }
							: {}),
						...(request?.headers?.get('x-request-id')
							? { requestId: request.headers.get('x-request-id')! }
							: {})
					}
				}
			}
		})

		const childOp = fn({
			name: 'item.child',
			input: z.object({ id: z.string() }),
			audit: true,
			handler: ({ input }) => ({ childId: input.id })
		})

		const getItem = fn({
			name: 'item.get',
			method: 'GET',
			path: '/items/{id}',
			input: z.object({ id: z.string() }),
			audit: true,
			handler: async ({ input, call: boundCall }) => {
				const child = await boundCall(childOp, { id: input.id })
				return { id: input.id, childId: child.childId }
			}
		})

		const saveItem = fn({
			name: 'item.save',
			input: z.object({ id: z.string() }),
			audit: true,
			handler: ({ input }) => ({ saved: input.id })
		})

		const router = createRouter({
			item: { get: getItem, save: saveItem }
		})

		// 1. Fetch handler: batched RPC (no x-request-id) + OpenAPI REST call
		const fetchHandler = createFetchHandler({
			router,
			rpcPrefix: '/rpc',
			openapi: { prefix: '/api', filter: () => true, docs: false },
			context: (_req, baseCtx) => ({ ...baseCtx, userId: 'u-http' })
		})

		const rpcClient: RouterClient<typeof router> = createORPCClient(
			createRpcLink({
				origin: 'http://localhost',
				url: '/rpc',
				fetch: (input, init) => fetchHandler(new Request(input, init))
			})
		)

		// Concurrent batch -> both calls must share ONE lazily generated correlationId
		// with distinct eventIds, and nested child retains channel: 'rpc'.
		await Promise.all([
			rpcClient.item.get({ id: 'a1' }),
			rpcClient.item.save({ id: 'b2' })
		])

		expect(events).toHaveLength(3)
		const getEv = events.find((e) => e.action === 'item.get')!
		const childEv = events.find((e) => e.action === 'item.child')!
		const saveEv = events.find((e) => e.action === 'item.save')!
		expect(getEv.channel).toBe('rpc')
		expect(childEv.channel).toBe('rpc')
		expect(saveEv.channel).toBe('rpc')
		expect(getEv.correlation.correlationId).toBe(
			saveEv.correlation.correlationId
		)
		expect(childEv.correlation.correlationId).toBe(
			getEv.correlation.correlationId
		)
		expect(getEv.eventId).not.toBe(saveEv.eventId)

		// onCompleted must NEVER see internal AUDIT_CALL_META symbol on event.context.
		for (const ctx of completedContexts) {
			expect(AUDIT_CALL_META in (ctx as Record<PropertyKey, unknown>)).toBe(
				false
			)
		}

		// OpenAPI call with x-request-id -> channel: 'openapi', requestId & correlationId match header.
		events.length = 0
		const apiRes = await fetchHandler(
			new Request('http://localhost/api/items/r9', {
				headers: {
					'x-request-id': 'req-openapi-1',
					'user-agent': 'audit-test-agent'
				}
			})
		)
		expect(apiRes.status).toBe(200)
		expect(events).toHaveLength(2)
		const restParent = events.find((e) => e.action === 'item.get')!
		const restChild = events.find((e) => e.action === 'item.child')!
		expect(restParent.channel).toBe('openapi')
		expect(restChild.channel).toBe('openapi')
		expect(restParent.correlation.correlationId).toBe('req-openapi-1')
		expect(restParent.correlation.requestId).toBe('req-openapi-1')
		expect(restParent.request?.userAgent).toBe('audit-test-agent')
		expect(restParent.request?.method).toBe('GET')
		expect(restParent.request?.path).toBe('/api/items/r9')

		// 2. Hono mountOrpc -> channel: 'rpc' and 'openapi'.
		events.length = 0
		const app = new Hono()
		mountOrpc(app, {
			router,
			rpcPrefix: '/rpc',
			openapi: { prefix: '/api', filter: () => true, docs: false },
			context: (_c, baseCtx) => ({ ...baseCtx, userId: 'u-hono' })
		})
		const honoRes = await app.request('http://localhost/api/items/h1')
		expect(honoRes.status).toBe(200)
		expect(events.find((e) => e.action === 'item.get')!.channel).toBe('openapi')

		// 3. Node handler -> captures real socket remoteAddress.
		events.length = 0
		rawRequests.length = 0
		const nodeHandler = createNodeHandler({
			router,
			rpcPrefix: '/rpc',
			openapi: { prefix: '/api', filter: () => true, docs: false },
			context: (_req, baseCtx) => ({ ...baseCtx, userId: 'u-node' })
		})
		const server = createServer((req, res) => {
			void nodeHandler(req, res)
		})
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		try {
			const port = (server.address() as AddressInfo).port
			const res = await fetch(`http://127.0.0.1:${port}/api/items/n1`)
			expect(res.status).toBe(200)
			const nodeEv = events.find((e) => e.action === 'item.get')!
			expect(nodeEv.channel).toBe('openapi')
			expect(nodeEv.request?.ip).toBeTruthy()
			expect(rawRequests[0]?.remoteAddress).toBeTruthy()
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve()))
			)
		}
	})

	test('routes keep their channel inside routers oRPC rebuilds', async () => {
		const events: AuditEvent[] = []
		const { fn } = createFn({
			procedures: { public: base },
			default: 'public',
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: () => undefined
			}
		})
		const ping = fn({ name: 'ping', audit: true, handler: () => 'pong' })
		const router = os
			.use(({ next }) => next())
			.router({
				ping: withFnMeta(ping, {})
			})
		const handler = createFetchHandler({ router, rpcPrefix: '/rpc' })
		const client: RouterClient<typeof router> = createORPCClient(
			createRpcLink({
				origin: 'http://localhost',
				url: '/rpc',
				batch: false,
				fetch: (input, init) => handler(new Request(input, init))
			})
		)
		await client.ping()
		expect(events.map((event) => event.channel)).toEqual(['rpc'])
	})

	test('MCP, Mastra, CLI, and createCall attribute channels without mutating shared context objects', async () => {
		const events: AuditEvent[] = []
		const { fn, createRouter, createCall } = createFn({
			procedures: { public: base },
			default: 'public',
			meta: defineMeta<{ cli?: boolean }>(),
			logger: () => quiet,
			audit: {
				sink: (batch) => {
					events.push(...batch)
				},
				onError: () => {},
				resolveActor: ({ context }) =>
					context.userId ? { id: context.userId, type: 'user' } : undefined
			}
		})

		const child = fn({
			name: 'tool.child',
			audit: true,
			handler: () => 'sub'
		})
		const op = fn({
			name: 'tool.run',
			meta: { cli: true },
			input: z.object({ label: z.string() }),
			audit: true,
			handler: async ({ input, call: boundCall }) => {
				await boundCall(child)
				return { label: input.label }
			}
		})
		const router = createRouter({ tool: { run: op } })

		// Reuse ONE shared context object across MCP, Mastra, CLI, and createCall:
		// none of the adapters may mutate it or leak `channel` to subsequent calls.
		const sharedContext: Ctx = { userId: 'u-shared' }

		// 1. MCP SDK
		const mcpServer = new SdkServer(
			{ name: 'test', version: '1.0.0' },
			{ capabilities: { tools: {} } }
		)
		registerSdkMcpTools(mcpServer, router, {
			filter: () => true,
			context: () => sharedContext
		})
		const [clientTransport, serverTransport] =
			SdkInMemoryTransport.createLinkedPair()
		await mcpServer.connect(serverTransport)
		const mcpClient = new SdkClient({ name: 'test-client', version: '1.0.0' })
		await mcpClient.connect(clientTransport)
		await mcpClient.callTool({ name: 'tool-run', arguments: { label: 'mcp' } })
		await mcpClient.close()
		await mcpServer.close()
		expect(AUDIT_CALL_META in sharedContext).toBe(false)
		expect(events.map((e) => `${e.action}:${e.channel}`)).toEqual([
			'tool.child:mcp',
			'tool.run:mcp'
		])

		// 2. Mastra
		events.length = 0
		const mastraTool = createMastraTool(op)
		const reqCtx = new RequestContext()
		reqCtx.set('orpcContext', sharedContext)
		await mastraTool.execute!({ label: 'mastra' }, {
			requestContext: reqCtx
		} as never)
		expect(AUDIT_CALL_META in sharedContext).toBe(false)
		expect(events.map((e) => `${e.action}:${e.channel}`)).toEqual([
			'tool.child:mastra',
			'tool.run:mastra'
		])

		// 3. CLI (`procedureCommands`)
		events.length = 0
		let out = ''
		const cli = defineCli({
			name: 'app',
			context: () => sharedContext,
			commands: procedureCommands<Ctx>(router)
		})
		const exitCode = await cli.run(['tool', 'run', '--label', 'cli'], {
			stdout: { write: (text) => (out += text) },
			stderr: { write: () => {} },
			env: {}
		})
		expect(exitCode).toBe(0)
		expect(JSON.parse(out)).toEqual({ label: 'cli' })
		expect(AUDIT_CALL_META in sharedContext).toBe(false)
		expect(events.map((e) => `${e.action}:${e.channel}`)).toEqual([
			'tool.child:cli',
			'tool.run:cli'
		])

		// 4. Internal `createCall` using the same shared context -> still `'internal'`.
		events.length = 0
		await createCall(sharedContext)(op, { label: 'direct' })
		expect(events.map((e) => `${e.action}:${e.channel}`)).toEqual([
			'tool.child:internal',
			'tool.run:internal'
		])
	})

	test('adapters attach no audit metadata to contexts on non-audit factories', async () => {
		let sawAuditMeta = true
		const sharedContext: Ctx = { userId: 'u-plain' }

		const { fn, createRouter } = createFn({
			procedures: { public: base },
			default: 'public',
			meta: defineMeta<{ cli?: boolean }>(),
			logger: () => quiet
		})
		const plain = fn({
			name: 'plain.op',
			meta: { cli: true },
			input: z.object({}),
			handler: ({ context }) => {
				sawAuditMeta = AUDIT_CALL_META in context
				return { ok: true }
			}
		})
		const router = createRouter({ plain: { op: plain } })

		const mastraTool = createMastraTool(plain)
		const reqCtx = new RequestContext()
		reqCtx.set('orpcContext', sharedContext)
		await mastraTool.execute!({}, { requestContext: reqCtx } as never)
		expect(sawAuditMeta).toBe(false)

		sawAuditMeta = true
		const cli = defineCli({
			name: 'plain',
			context: () => sharedContext,
			commands: procedureCommands<Ctx>(router)
		})
		await cli.run(['plain', 'op'], {
			stdout: { write: () => {} },
			stderr: { write: () => {} },
			env: {}
		})
		expect(sawAuditMeta).toBe(false)
	})
})
