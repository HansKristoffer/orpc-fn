import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import {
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

async function connect(server: Pick<Server, 'connect' | 'close'>) {
	const client = new Client({ name: 'test-client', version: '1' })
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair()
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
