import { projectMcpOutput } from '../mcp.js'
import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import {
	type AuthInfo,
	InMemoryTransport,
	McpServer,
	Server
} from '@modelcontextprotocol/server'
import { os, ORPCError } from '@orpc/server'
import { z } from 'zod'
import { createFn, readFnMeta } from '../index.js'
import {
	prepareMcpTools,
	registerMcpTools,
	registerPreparedMcpTools
} from './server.js'
import { quiet } from '../../tests/fixture.js'

async function connect(
	server: Pick<Server, 'connect' | 'close'>,
	authInfo?: AuthInfo
) {
	const client = new Client({ name: 'test-client', version: '1' })
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
	if (authInfo) {
		const originalSend = clientTransport.send.bind(clientTransport)
		clientTransport.send = (message, options) =>
			originalSend(message, { ...options, authInfo })
	}
	await server.connect(serverTransport)
	await client.connect(clientTransport)
	return client
}

// The full tool behaviour runs against SDK v1 in sdk.test.ts; both share createToolHandlers.
test('MCP SDK v2 registration through McpServer.server lists, calls and cancels tools', async () => {
	const { fn } = createFn({
		procedures: { public: os },
		default: 'public',
		logger: () => quiet
	})
	let started: (() => void) | undefined
	const waiting = new Promise<void>((resolve) => {
		started = resolve
	})
	let abortObserved: (() => void) | undefined
	const cancelled = new Promise<void>((resolve) => {
		abortObserved = resolve
	})
	const ping = fn({ name: 'ping', handler: () => 'pong' })
	const wait = fn({
		name: 'wait',
		handler: ({ signal }) =>
			new Promise<void>((_resolve, reject) => {
				started?.()
				signal?.addEventListener('abort', () => {
					abortObserved?.()
					reject(signal.reason)
				})
			})
	})
	const mcp = new McpServer(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerMcpTools(
		mcp.server,
		{ ping, wait },
		{ filter: () => true, context: () => ({}) }
	)
	const client = await connect(mcp)
	try {
		expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
			'ping',
			'wait'
		])
		expect((await client.callTool({ name: 'ping' })).content).toEqual([
			{ type: 'text', text: 'pong' }
		])
		const abort = new AbortController()
		const request = client
			.callTool({ name: 'wait' }, { signal: abort.signal })
			.catch((error: unknown) => error)
		await waiting
		abort.abort()
		await request
		await cancelled
	} finally {
		await client.close()
		await mcp.close()
	}
})

test('MCP tools answer expected errors with code and fields, and hide the rest', async () => {
	const { fn } = createFn({
		procedures: { public: os },
		default: 'public',
		logger: () => quiet
	})
	const routes = {
		create: fn({
			name: 'item.create',
			input: z.object({ item: z.object({ title: z.string() }) }),
			handler: () => 'ok'
		}),
		refuse: fn({
			name: 'item.refuse',
			handler: () => {
				throw new ORPCError('FORBIDDEN', { message: 'Not your vault' })
			}
		}),
		crash: fn({
			name: 'item.crash',
			handler: () => {
				throw new Error('connection to db-7 refused')
			}
		})
	}
	const reported: Array<[unknown, string]> = []
	const prepared = prepareMcpTools(routes, { filter: () => true })
	expect(prepared.names).toEqual(['item-create', 'item-refuse', 'item-crash'])
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerPreparedMcpTools(server, prepared, {
		context: () => ({}),
		onError: (error, { tool }) => reported.push([error, tool])
	})
	const client = await connect(server)
	const text = async (name: string, args?: Record<string, unknown>) =>
		(
			(await client.callTool({ name, arguments: args ?? {} })).content as {
				text: string
			}[]
		)[0]?.text
	try {
		expect(await text('item-create', { item: {} })).toBe(
			'BAD_REQUEST: Invalid tool input\nitem.title: Invalid input: expected string, received undefined'
		)
		expect(await text('item-refuse')).toBe('FORBIDDEN: Not your vault')
		expect(await text('item-crash')).toBe(
			'item-crash failed unexpectedly. The error was reported.'
		)
		expect(reported.map(([, tool]) => tool)).toEqual(['item-crash'])
	} finally {
		await client.close()
		await server.close()
	}
})

test('MCP SDK v2 include filters tools/list and tools/call per caller', async () => {
	const { fn } = createFn({
		procedures: { public: os.$context<{ isAdmin: boolean }>() },
		default: 'public',
		tags: ['public', 'admin'],
		logger: () => quiet
	})
	const routes = {
		status: fn({
			name: 'status.get',
			tags: ['public'],
			handler: () => 'ok'
		}),
		purge: fn({
			name: 'admin.purge',
			tags: ['admin'],
			input: z.object({ confirm: z.literal(true) }),
			handler: () => 'purged'
		})
	}
	const prepared = prepareMcpTools(routes, { filter: () => true })
	let isAdmin = false
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerPreparedMcpTools(server, prepared, {
		context: () => ({ isAdmin }),
		include: (tool, context) =>
			context.isAdmin || !readFnMeta(tool.procedure).tags.includes('admin')
	})
	const client = await connect(server)
	try {
		expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
			'status-get'
		])
		const denied = await client.callTool({
			name: 'admin-purge',
			arguments: {}
		})
		expect(denied.isError).toBe(true)
		expect(denied.content).toEqual([
			{ type: 'text', text: 'Unknown tool: admin-purge' }
		])

		isAdmin = true
		expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
			'status-get',
			'admin-purge'
		])
		const allowed = await client.callTool({
			name: 'admin-purge',
			arguments: { confirm: true }
		})
		expect(allowed.isError).toBeUndefined()
		expect(allowed.content).toEqual([{ type: 'text', text: 'purged' }])
	} finally {
		await client.close()
		await server.close()
	}
})

test('MCP SDK v2 accepts McpServer directly and forwards authInfo to context on list and call', async () => {
	const { fn } = createFn({
		procedures: {
			public: os.$context<{ scopes: string[]; clientId?: string | undefined }>()
		},
		default: 'public',
		tags: ['public', 'admin'],
		logger: () => quiet
	})
	const routes = {
		whoami: fn({
			name: 'auth.whoami',
			tags: ['public'],
			handler: ({ context }) => ({
				clientId: context.clientId ?? 'anon',
				scopes: context.scopes
			})
		}),
		secret: fn({
			name: 'auth.secret',
			tags: ['admin'],
			handler: () => 'top-secret'
		})
	}
	const seenRequests: Array<{
		name: string
		hasAuthKey: boolean
		token: string | undefined
	}> = []
	const mcp = new McpServer(
		{ name: 'direct-mcp', version: '1' },
		{ capabilities: { tools: {} } }
	)
	const prepared = prepareMcpTools(routes, { filter: () => true })
	expect(prepared.toolsByName).toBeInstanceOf(Map)
	expect(prepared.toolsByName.get('auth-whoami')?.name).toBe('auth-whoami')

	// Pass McpServer directly (not mcp.server).
	registerPreparedMcpTools(mcp, prepared, {
		context: (req) => {
			seenRequests.push({
				name: req.name,
				hasAuthKey: 'authInfo' in req,
				token: req.authInfo?.token
			})
			return {
				scopes: req.authInfo?.scopes ?? [],
				clientId: req.authInfo?.clientId
			}
		},
		include: (tool, context) =>
			context.scopes.includes('admin') ||
			!readFnMeta(tool.procedure).tags.includes('admin')
	})

	const authInfo: AuthInfo = {
		token: 'tok-123',
		clientId: 'client-a',
		scopes: ['read']
	}
	const client = await connect(mcp, authInfo)
	try {
		const listed = await client.listTools()
		expect(listed.tools.map((t) => t.name)).toEqual(['auth-whoami'])
		const called = await client.callTool({ name: 'auth-whoami' })
		expect(called.content).toEqual([
			{ type: 'text', text: '{"clientId":"client-a","scopes":["read"]}' }
		])
		expect(seenRequests).toEqual([
			{ name: 'tools/list', hasAuthKey: true, token: 'tok-123' },
			{ name: 'auth-whoami', hasAuthKey: true, token: 'tok-123' }
		])
	} finally {
		await client.close()
		await mcp.close()
	}

	// Without authInfo on the transport, authInfo is omitted from the context request.
	seenRequests.length = 0
	const unauthMcp = new McpServer(
		{ name: 'unauth-mcp', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerMcpTools(unauthMcp, routes, {
		filter: () => true,
		context: (req) => {
			seenRequests.push({
				name: req.name,
				hasAuthKey: 'authInfo' in req,
				token: req.authInfo?.token
			})
			return { scopes: [] }
		}
	})
	const unauthClient = await connect(unauthMcp)
	try {
		await unauthClient.callTool({ name: 'auth-whoami' })
		expect(seenRequests).toEqual([
			{ name: 'auth-whoami', hasAuthKey: false, token: undefined }
		])
	} finally {
		await unauthClient.close()
		await unauthMcp.close()
	}

	// Rejects non-server targets at runtime.
	expect(() =>
		registerPreparedMcpTools(
			// @ts-expect-error invalid server target
			{},
			prepared,
			{ context: () => ({ scopes: [] }) }
		)
	).toThrow('orpc-fn: registerMcpTools expects an MCP Server or McpServer')
})

test('MCP SDK v2 emits outputSchema, structuredContent, title and full annotations', async () => {
	const { fn } = createFn({
		procedures: { public: os },
		default: 'public',
		logger: () => quiet
	})
	const routes = {
		getItem: fn({
			name: 'item.get',
			method: 'GET',
			summary: 'Get item',
			description: 'Retrieve an item with its timestamp and counter.',
			output: z.object({
				id: z.string(),
				count: z.bigint(),
				createdAt: z.date(),
				note: z.string().optional()
			}),
			handler: () => ({
				id: 'it-1',
				count: 9007199254740993n,
				createdAt: new Date('2026-01-02T03:04:05.000Z')
			})
		}),
		unionObj: fn({
			name: 'item.lookup',
			method: 'GET',
			output: z.union([
				z.object({ found: z.literal(true), id: z.string() }),
				z.object({ found: z.literal(false) })
			]),
			handler: () => ({ found: true as const, id: 'it-2' })
		}),
		listItems: fn({
			name: 'item.list',
			method: 'GET',
			output: z.array(z.string()),
			handler: () => ['a', 'b']
		}),
		countItems: fn({
			name: 'item.count',
			method: 'GET',
			output: z.number(),
			handler: () => 5
		}),
		maybeItem: fn({
			name: 'item.maybe',
			method: 'GET',
			output: z.object({ id: z.string() }).nullable(),
			handler: () => ({ id: 'x' })
		}),
		optionalItem: fn({
			name: 'item.optional',
			method: 'GET',
			output: z.object({ id: z.string() }).optional(),
			handler: () => ({ id: 'x' })
		}),
		deleteItem: fn({
			name: 'item.delete',
			method: 'DELETE',
			summary: 'Delete item',
			handler: () => ({ deleted: true })
		})
	}

	const mcp = new McpServer(
		{ name: 'structured', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerMcpTools(mcp, routes, {
		filter: () => true,
		context: () => ({}),
		annotations: (proc) =>
			readFnMeta(proc).method === 'DELETE'
				? { destructiveHint: true, idempotentHint: true, openWorldHint: false }
				: undefined
	})

	const client = await connect(mcp)
	try {
		const { tools } = await client.listTools()
		const byName = new Map(tools.map((t) => [t.name, t]))

		// Object output schema + distinct title + default readOnlyHint.
		const getTool = byName.get('item-get')
		expect(getTool?.title).toBe('Get item')
		expect(getTool?.description).toBe(
			'Retrieve an item with its timestamp and counter.'
		)
		expect(getTool?.outputSchema).toMatchObject({
			type: 'object',
			required: ['id', 'count', 'createdAt']
		})
		expect(getTool?.annotations).toEqual({ readOnlyHint: true })

		// Object union output schema is included with type: 'object'.
		expect(byName.get('item-lookup')?.outputSchema).toMatchObject({
			type: 'object',
			anyOf: expect.any(Array)
		})

		// Non-object, nullable, optional, and absent output schemas omit outputSchema.
		expect(byName.get('item-list')?.outputSchema).toBeUndefined()
		expect(byName.get('item-count')?.outputSchema).toBeUndefined()
		expect(byName.get('item-maybe')?.outputSchema).toBeUndefined()
		expect(byName.get('item-optional')?.outputSchema).toBeUndefined()
		expect(byName.get('item-delete')?.outputSchema).toBeUndefined()

		// Full annotations forwarded through tools/list.
		expect(byName.get('item-delete')?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false
		})

		// Object output returns both text content and BigInt/Date-normalized structuredContent.
		const getResult = await client.callTool({ name: 'item-get' })
		const expectedJson = {
			id: 'it-1',
			count: '9007199254740993',
			createdAt: '2026-01-02T03:04:05.000Z'
		}
		expect(getResult.content).toEqual([
			{ type: 'text', text: JSON.stringify(expectedJson) }
		])
		expect(getResult.structuredContent).toEqual(expectedJson)

		// Object union also populates structuredContent.
		const lookupResult = await client.callTool({ name: 'item-lookup' })
		expect(lookupResult.structuredContent).toEqual({ found: true, id: 'it-2' })

		// Non-object and schemaless tools omit structuredContent.
		expect(
			(await client.callTool({ name: 'item-list' })).structuredContent
		).toBeUndefined()
		expect(
			(await client.callTool({ name: 'item-count' })).structuredContent
		).toBeUndefined()
		expect(
			(await client.callTool({ name: 'item-maybe' })).structuredContent
		).toBeUndefined()
		expect(
			(await client.callTool({ name: 'item-optional' })).structuredContent
		).toBeUndefined()
		expect(
			(await client.callTool({ name: 'item-delete' })).structuredContent
		).toBeUndefined()
	} finally {
		await client.close()
		await mcp.close()
	}

	// Custom formatResult takes precedence and does not inject structuredContent.
	const customMcp = new McpServer(
		{ name: 'custom-fmt', version: '1' },
		{ capabilities: { tools: {} } }
	)
	registerMcpTools(
		customMcp,
		{ getItem: routes.getItem },
		{
			filter: () => true,
			context: () => ({}),
			formatResult: () => ({ content: [{ type: 'text', text: 'custom' }] })
		}
	)
	const customClient = await connect(customMcp)
	try {
		const res = await customClient.callTool({ name: 'item-get' })
		expect(res.content).toEqual([{ type: 'text', text: 'custom' }])
		expect(res.structuredContent).toBeUndefined()
	} finally {
		await customClient.close()
		await customMcp.close()
	}
})

test('MCP SDK v2 emits progress heartbeats and passes progress reporter to context', async () => {
	const { fn } = createFn({
		procedures: {
			public: os.$context<{
				report?:
					| ((update: {
							progress: number
							total?: number
							message?: string
					  }) => Promise<void>)
					| undefined
			}>()
		},
		default: 'public',
		logger: () => quiet
	})
	const slow = fn({
		name: 'slow.job',
		handler: async () => {
			await new Promise((resolve) => setTimeout(resolve, 90))
			return 'done'
		}
	})
	const stepped = fn({
		name: 'stepped.job',
		handler: async ({ context }) => {
			await context.report?.({ progress: 1, total: 2, message: 'halfway' })
			await context.report?.({ progress: 2, total: 2, message: 'finished' })
			return 'ok'
		}
	})

	const mcp = new McpServer(
		{ name: 'progress-test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	expect(() =>
		registerMcpTools(
			mcp,
			{ slow },
			{
				filter: () => true,
				context: () => ({}),
				progressHeartbeatMs: -1
			}
		)
	).toThrow(TypeError)

	registerMcpTools(
		mcp,
		{ slow, stepped },
		{
			filter: () => true,
			context: ({ progress }) => ({ report: progress }),
			progressHeartbeatMs: 25
		}
	)
	const client = await connect(mcp)
	try {
		const heartbeatEvents: Array<{
			progress: number
			message?: string | undefined
		}> = []
		const slowResult = await client.callTool(
			{ name: 'slow-job' },
			{
				timeout: 60,
				resetTimeoutOnProgress: true,
				onprogress: (p) => {
					heartbeatEvents.push({ progress: p.progress, message: p.message })
				}
			}
		)
		expect(slowResult.content).toEqual([{ type: 'text', text: 'done' }])
		expect(heartbeatEvents.length).toBeGreaterThanOrEqual(2)
		expect(heartbeatEvents[0]).toEqual({
			progress: 1,
			message: 'Running slow-job…'
		})

		const countAfterFinish = heartbeatEvents.length
		await new Promise((resolve) => setTimeout(resolve, 60))
		expect(heartbeatEvents.length).toBe(countAfterFinish)

		const customEvents: Array<{
			progress: number
			total?: number | undefined
			message?: string | undefined
		}> = []
		await client.callTool(
			{ name: 'stepped-job' },
			{
				onprogress: (p) => {
					customEvents.push({
						progress: p.progress,
						total: p.total,
						message: p.message
					})
				}
			}
		)
		expect(customEvents).toEqual([
			{ progress: 1, total: 2, message: 'halfway' },
			{ progress: 2, total: 2, message: 'finished' }
		])
	} finally {
		await client.close()
		await mcp.close()
	}
})

test('projected MCP tools advertise and deliver only the validated result', async () => {
	const { fn } = createFn({ procedures: { public: os }, default: 'public' })
	const route = fn({
		name: 'board',
		output: z.object({ count: z.number(), internal: z.string() }),
		handler: () => ({ count: 5, internal: 'private' })
	})
	const server = new Server(
		{ name: 'test', version: '1' },
		{ capabilities: { tools: {} } }
	)
	let fail = false
	const projection = projectMcpOutput(route, {
		outputSchema: z.object({ total: z.number(), internal: z.string() }),
		projectOutput: (result) => ({
			total: fail ? -1 : result.count,
			internal: result.internal
		})
	})
	expect(() =>
		prepareMcpTools({ route }, { filter: () => true, outputs: [] })
	).toThrow('missing output projection')
	expect(() =>
		prepareMcpTools(
			{ route },
			{ filter: () => true, outputs: [projection, projection] }
		)
	).toThrow('one projectMcpOutput')
	registerMcpTools(
		server,
		{ route },
		{
			filter: () => true,
			context: () => ({}),
			outputs: [
				{
					...projection,
					outputSchema: z.object({ total: z.number().nonnegative() })
				}
			]
		}
	)
	const client = await connect(server)
	try {
		const { tools } = await client.listTools()
		expect(tools[0]?.outputSchema?.properties).toEqual({
			total: expect.anything()
		})
		const result = await client.callTool({ name: 'board' })
		expect(result.content).toEqual([{ type: 'text', text: '{"total":5}' }])
		expect(result.structuredContent).toEqual({ total: 5 })
		fail = true
		const error = await client.callTool({ name: 'board' })
		expect(error.isError).toBe(true)
		expect(JSON.stringify(error)).not.toContain('private')
	} finally {
		await client.close()
		await server.close()
	}
})
