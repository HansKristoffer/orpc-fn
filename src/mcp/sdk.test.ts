import { projectMcpOutput } from '../mcp.js'
import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { os, ORPCError } from '@orpc/server'
import { z } from 'zod'
import { createFn, readFnMeta } from '../index.js'
import {
	prepareMcpTools,
	registerMcpTools,
	registerPreparedMcpTools
} from './sdk.js'
import { quiet } from '../../tests/fixture.js'

test('actual MCP SDK lists, validates, coerces, executes and cancels tools', async () => {
	const { fn } = createFn({
		procedures: { public: os.$context<{ user: string }>() },
		default: 'public',
		logger: () => quiet
	})
	let parsed = 0
	let abortObserved: (() => void) | undefined
	const cancelled = new Promise<void>((resolve) => {
		abortObserved = resolve
	})
	const route = fn({
		name: 'dates.get',
		method: 'GET',
		input: z.object({
			due: z.date(),
			n: z.string().transform((s) => {
				parsed++
				return Number(s)
			})
		}),
		handler: ({ input, context }) => ({
			year: input.due.getUTCFullYear(),
			n: input.n,
			user: context.user
		})
	})
	const deny = fn({
		name: 'deny',
		handler: () => {
			throw new ORPCError('FORBIDDEN')
		}
	})
	const noInput = fn({ name: 'ping', handler: () => 'pong' })
	let started: (() => void) | undefined
	const waiting = new Promise<void>((resolve) => {
		started = resolve
	})
	const wait = fn({
		name: 'wait',
		handler: ({ signal }) =>
			new Promise<void>((_resolve, reject) => {
				started?.()
				signal?.addEventListener(
					'abort',
					() => {
						abortObserved?.()
						reject(signal.reason)
					},
					{ once: true }
				)
			})
	})
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'test-client', version: '1' })
	expect(
		registerMcpTools(
			server,
			{ route, deny, noInput, wait },
			{ filter: () => true, context: () => ({ user: 'alice' }) }
		)
	).toEqual(['dates-get', 'deny', 'ping', 'wait'])
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	await server.connect(serverTransport)
	await client.connect(clientTransport)
	try {
		const { tools } = await client.listTools()
		expect(
			tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])
		).toEqual([
			['dates-get', true],
			['deny', false],
			['ping', false],
			['wait', false]
		])
		const result = await client.callTool({
			name: 'dates-get',
			arguments: { due: '2026-10-03T00:00:00Z', n: '2' }
		})
		expect(result.content).toEqual([
			{ type: 'text', text: '{"year":2026,"n":2,"user":"alice"}' }
		])
		expect(parsed).toBe(2) // Pure transforms validate twice; neither pass sees transformed input.
		expect(
			(await client.callTool({ name: 'dates-get', arguments: {} })).isError
		).toBe(true)
		expect((await client.callTool({ name: 'deny' })).isError).toBe(true)
		expect((await client.callTool({ name: 'missing' })).isError).toBe(true)
		expect((await client.callTool({ name: 'ping' })).content).toEqual([
			{ type: 'text', text: 'pong' }
		])
		const abort = new AbortController()
		const request = client
			.callTool({ name: 'wait' }, undefined, { signal: abort.signal })
			.catch((error: unknown) => error)
		await waiting
		abort.abort()
		await request
		await cancelled
	} finally {
		await client.close()
		await server.close()
	}
})

test('MCP formatError applies to input validation failures too', async () => {
	const { fn } = createFn({
		procedures: { public: os },
		default: 'public',
		logger: () => quiet
	})
	const route = fn({
		name: 'strict.input',
		input: z.object({ count: z.number() }),
		handler: ({ input }) => input.count
	})
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'test-client', version: '1' })
	registerMcpTools(
		server,
		{ route },
		{
			filter: () => true,
			context: () => ({}),
			formatError: (_error, { tool, expected }) => `custom:${tool}:${expected}`
		}
	)
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	await server.connect(serverTransport)
	await client.connect(clientTransport)
	try {
		const res = await client.callTool({
			name: 'strict-input',
			arguments: { count: 'nope' }
		})
		expect(res.isError).toBe(true)
		expect(res.content).toEqual([
			{ type: 'text', text: 'custom:strict-input:true' }
		])
	} finally {
		await client.close()
		await server.close()
	}
})

test('MCP SDK v1 include filters tools/list per caller and hides excluded tools on tools/call before validation', async () => {
	const { fn } = createFn({
		procedures: { public: os.$context<{ role: 'viewer' | 'admin' }>() },
		default: 'public',
		tags: ['public', 'staff'],
		logger: () => quiet
	})
	let adminCalls = 0
	const routes = {
		ping: fn({
			name: 'health.ping',
			tags: ['public'],
			handler: ({ context }) => `pong:${context.role}`
		}),
		deleteUser: fn({
			name: 'admin.deleteUser',
			tags: ['staff'],
			input: z.object({ userId: z.string().min(1) }),
			handler: () => {
				adminCalls++
				return 'deleted'
			}
		})
	}
	const prepared = prepareMcpTools(routes, { filter: () => true })
	const contextRequests: string[] = []
	let currentRole: 'viewer' | 'admin' = 'viewer'

	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'test-client', version: '1' })
	registerPreparedMcpTools(server, prepared, {
		context: ({ name }) => {
			contextRequests.push(name)
			return { role: currentRole }
		},
		include: async (tool, context) => {
			const { tags } = readFnMeta(tool.procedure)
			return context.role === 'admin' || !tags.includes('staff')
		}
	})
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	await server.connect(serverTransport)
	await client.connect(clientTransport)
	try {
		// Viewer sees only public tools; context resolved once for tools/list.
		const viewerList = await client.listTools()
		expect(viewerList.tools.map((tool) => tool.name)).toEqual(['health-ping'])
		expect(contextRequests).toEqual(['tools/list'])

		// Viewer calling hidden tool with invalid args gets Unknown tool (no schema leak, handler not run).
		const hiddenCall = await client.callTool({
			name: 'admin-deleteuser',
			arguments: {}
		})
		expect(hiddenCall.isError).toBe(true)
		expect(hiddenCall.content).toEqual([
			{ type: 'text', text: 'Unknown tool: admin-deleteuser' }
		])
		expect(adminCalls).toBe(0)

		// Viewer can call allowed tool.
		const pingCall = await client.callTool({ name: 'health-ping' })
		expect(pingCall.isError).toBeUndefined()
		expect(pingCall.content).toEqual([{ type: 'text', text: 'pong:viewer' }])

		// Admin sees and can call all tools.
		currentRole = 'admin'
		const adminList = await client.listTools()
		expect(adminList.tools.map((tool) => tool.name)).toEqual([
			'health-ping',
			'admin-deleteuser'
		])
		const adminCall = await client.callTool({
			name: 'admin-deleteuser',
			arguments: { userId: 'u1' }
		})
		expect(adminCall.isError).toBeUndefined()
		expect(adminCall.content).toEqual([{ type: 'text', text: 'deleted' }])
		expect(adminCalls).toBe(1)
	} finally {
		await client.close()
		await server.close()
	}

	// Omitting include does not invoke options.context during tools/list.
	let listContextCalls = 0
	const plainServer = new Server(
		{ name: 'plain', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const plainClient = new Client({ name: 'plain-client', version: '1' })
	registerPreparedMcpTools(plainServer, prepared, {
		context: () => {
			listContextCalls++
			return { role: 'viewer' as const }
		}
	})
	const [c2, s2] = InMemoryTransport.createLinkedPair()
	await plainServer.connect(s2)
	await plainClient.connect(c2)
	try {
		expect((await plainClient.listTools()).tools).toHaveLength(2)
		expect(listContextCalls).toBe(0)
	} finally {
		await plainClient.close()
		await plainServer.close()
	}

	// Non-function include throws TypeError eagerly.
	expect(() =>
		registerPreparedMcpTools(plainServer, prepared, {
			context: () => ({ role: 'viewer' as const }),
			// @ts-expect-error include must be a function
			include: true
		})
	).toThrow('orpc-fn: MCP include must be a function')
})

test('MCP SDK v1 accepts McpServer directly, forwards authInfo, and emits structuredContent', async () => {
	const { fn } = createFn({
		procedures: { public: os.$context<{ clientId: string | undefined }>() },
		default: 'public',
		logger: () => quiet
	})
	const routes = {
		info: fn({
			name: 'app.info',
			method: 'GET',
			summary: 'App info',
			description: 'Returns caller client id.',
			output: z.object({ clientId: z.string(), count: z.bigint() }),
			handler: ({ context }) => ({
				clientId: context.clientId ?? 'none',
				count: 7n
			})
		})
	}
	const mcp = new McpServer(
		{ name: 'v1-direct', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'v1-client', version: '1' })
	registerMcpTools(mcp, routes, {
		filter: () => true,
		annotations: () => ({ openWorldHint: false }),
		context: ({ authInfo }) => ({ clientId: authInfo?.clientId })
	})
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	const authInfo: AuthInfo = {
		token: 't1',
		clientId: 'v1-client-id',
		scopes: []
	}
	const origSend = clientTransport.send.bind(clientTransport)
	clientTransport.send = (message, options) =>
		origSend(message, { ...options, authInfo })
	await mcp.connect(serverTransport)
	await client.connect(clientTransport)
	try {
		const listed = await client.listTools()
		expect(listed.tools[0]).toMatchObject({
			name: 'app-info',
			title: 'App info',
			description: 'Returns caller client id.',
			annotations: { readOnlyHint: true, openWorldHint: false },
			outputSchema: { type: 'object', required: ['clientId', 'count'] }
		})
		const called = await client.callTool({ name: 'app-info' })
		expect(called.content).toEqual([
			{ type: 'text', text: '{"clientId":"v1-client-id","count":"7"}' }
		])
		expect(called.structuredContent).toEqual({
			clientId: 'v1-client-id',
			count: '7'
		})
	} finally {
		await client.close()
		await mcp.close()
	}
})

test('MCP SDK v1 emits progress heartbeats when client sends progressToken', async () => {
	const { fn } = createFn({
		procedures: { public: os },
		default: 'public',
		logger: () => quiet
	})
	const slow = fn({
		name: 'slow.v1',
		handler: async () => {
			await new Promise((resolve) => setTimeout(resolve, 80))
			return 'ok'
		}
	})
	const mcp = new McpServer(
		{ name: 'v1-progress', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'v1-client', version: '1' })
	registerMcpTools(
		mcp,
		{ slow },
		{ filter: () => true, context: () => ({}), progressHeartbeatMs: 25 }
	)
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	await mcp.connect(serverTransport)
	await client.connect(clientTransport)
	try {
		const events: number[] = []
		const res = await client.callTool({ name: 'slow-v1' }, undefined, {
			timeout: 55,
			resetTimeoutOnProgress: true,
			onprogress: (p) => {
				events.push(p.progress)
			}
		})
		expect(res.content).toEqual([{ type: 'text', text: 'ok' }])
		expect(events.length).toBeGreaterThanOrEqual(2)
	} finally {
		await client.close()
		await mcp.close()
	}
})

test('MCP v1 custom formatters receive only projected results', async () => {
	const { fn } = createFn({ procedures: { public: os }, default: 'public' })
	const route = fn({
		name: 'board',
		handler: () => ({ count: 3, internal: 'private' })
	})
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const client = new Client({ name: 'test-client', version: '1' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	const prepared = prepareMcpTools(
		{ route },
		{
			filter: () => true,
			outputs: [
				projectMcpOutput(route, {
					outputSchema: z.string(),
					projectOutput: (result) => String(result.count)
				})
			]
		}
	)
	registerPreparedMcpTools(server, prepared, {
		context: () => ({}),
		formatResult: (value) => ({
			content: [{ type: 'text', text: String(value) }]
		})
	})
	await server.connect(b)
	await client.connect(a)
	try {
		expect((await client.callTool({ name: 'board' })).content).toEqual([
			{ type: 'text', text: '3' }
		])
	} finally {
		await client.close()
		await server.close()
	}
})
