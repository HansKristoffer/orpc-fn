import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { os, ORPCError } from '@orpc/server'
import { z } from 'zod'
import { createFn } from '../index.js'
import { registerMcpTools } from './sdk.js'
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
