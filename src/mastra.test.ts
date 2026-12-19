import { describe, test, expect } from 'bun:test'
import { RequestContext } from '@mastra/core/request-context'
import { ORPCError } from '@orpc/server'
import { z as zod } from 'zod'
import { fn } from '../tests/fixture.js'
import { createMastraTool } from './mastra.js'

const InputSchema = zod.object({
	userId: zod.string(),
	count: zod.number()
})

const OutputSchema = zod.object({
	success: zod.boolean(),
	message: zod.string()
})

const testProcedureWithSchemas = fn({
	name: 'test.withSchemas',
	method: 'GET',
	procedure: 'public',
	input: InputSchema,
	output: OutputSchema,
	handler: async ({ input }) => {
		return { success: true, message: `User ${input.userId}` }
	}
})

// Tool created with createMastraTool using defaults (no id/description override)
const defaultsProcedure = fn({
	name: 'Test.With:Weird',
	method: 'GET',
	procedure: 'public',
	summary: 'Default description from route summary',
	input: InputSchema,
	handler: async ({ input }) => {
		return { success: true, message: `User ${input.userId}` }
	}
})

const wrappedToolWithDefaults = createMastraTool(defaultsProcedure)

const noInputProcedure = fn({
	name: 'test.noInput',
	method: 'GET',
	procedure: 'public',
	output: OutputSchema,
	handler: async () => {
		return { success: true, message: 'ok' }
	}
})

const supportProcedure = fn({
	name: 'test.supportContext',
	method: 'POST',
	procedure: 'support',
	input: zod.object({ echo: zod.string() }),
	output: zod.object({
		echo: zod.string(),
		sessionId: zod.string(),
		organizationId: zod.string()
	}),
	handler: async ({ input, context }) => {
		return {
			echo: input.echo,
			sessionId: context.support.sessionId,
			organizationId: context.support.organizationId
		}
	}
})

const wrappedSupportTool = createMastraTool(supportProcedure)

const executableSupportTool = wrappedSupportTool as unknown as {
	execute: (
		input: { echo: string },
		ctx: { requestContext?: RequestContext }
	) => Promise<{
		echo: string
		sessionId: string
		organizationId: string
	}>
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests: Mastra's built-in inference works (regression)
// ═══════════════════════════════════════════════════════════════════════════

describe('createMastraTool runtime behavior', () => {
	test('defaults id from procedure name', () => {
		expect(wrappedToolWithDefaults.id).toBe('test-with-weird')
	})

	test('defaults description from route summary', () => {
		expect(wrappedToolWithDefaults.description).toBe(
			'Default description from route summary'
		)
	})

	test('throws when procedure has no input schema', () => {
		expect(() => createMastraTool(noInputProcedure)).toThrow('input schema')
	})

	test('passes support request context to support-aware procedures', async () => {
		const requestContext = new RequestContext()
		requestContext.set('orpcContext', {
			support: {
				sessionId: 'support-session-1',
				organizationId: 'organization-1'
			}
		})

		const output = await executableSupportTool.execute(
			{ echo: 'hello' },
			{ requestContext }
		)

		expect(output).toEqual({
			echo: 'hello',
			sessionId: 'support-session-1',
			organizationId: 'organization-1'
		})
	})

	test('throws a focused error when orpcContext is missing', async () => {
		await expect(
			executableSupportTool.execute({ echo: 'hello' }, {})
		).rejects.toThrow(
			'createMastraTool execution requires orpcContext in the Mastra request context'
		)
	})

	test('reports tool execution outcome and duration', async () => {
		const events: Array<{
			toolId: string
			durationMs: number
			outcome: 'success' | 'error'
		}> = []
		const tool = createMastraTool(testProcedureWithSchemas, {
			id: 'instrumented-tool',
			onExecuteFinish: (event) => events.push(event)
		}) as unknown as {
			execute: (
				input: zod.infer<typeof InputSchema>,
				ctx: { requestContext: RequestContext }
			) => Promise<zod.infer<typeof OutputSchema>>
		}
		const requestContext = new RequestContext()
		requestContext.set('orpcContext', {})

		await tool.execute({ userId: 'user-1', count: 1 }, { requestContext })

		expect(events).toHaveLength(1)
		expect(events[0]?.toolId).toBe('instrumented-tool')
		expect(events[0]?.outcome).toBe('success')
		expect(events[0]?.durationMs).toBeGreaterThanOrEqual(0)
	})

	test('reads the oRPC context from a custom key', async () => {
		const tool = createMastraTool(supportProcedure, {
			contextKey: 'rpc'
		}) as unknown as typeof executableSupportTool
		const requestContext = new RequestContext()
		requestContext.set('rpc', {
			support: { sessionId: 's', organizationId: 'o' }
		})
		await expect(
			tool.execute({ echo: 'x' }, { requestContext })
		).resolves.toMatchObject({ sessionId: 's' })
	})

	test('reads the oRPC context through the context option, kept out of serialized values', async () => {
		// A slot that serializes to nothing, as an app keeps a session out of
		// Mastra's run snapshots and spans
		const holder = {
			value: { support: { sessionId: 's', organizationId: 'o' } },
			toJSON: () => undefined
		}
		const tool = createMastraTool(supportProcedure, {
			context: (requestContext) =>
				(requestContext.get('held') as typeof holder | undefined)?.value
		}) as unknown as typeof executableSupportTool
		const requestContext = new RequestContext()
		requestContext.set('held', holder)

		await expect(
			tool.execute({ echo: 'x' }, { requestContext })
		).resolves.toMatchObject({ sessionId: 's', organizationId: 'o' })
		expect(JSON.stringify(requestContext.toJSON())).not.toContain('"s"')
	})

	test('output schemas leave out patterns a standard format repeats; keepFormatPatterns reaches the input', () => {
		const byId = fn({
			name: 'test.byId',
			procedure: 'public',
			input: zod.object({ id: zod.uuid() }),
			output: zod.object({ id: zod.uuid() }),
			handler: ({ input }) => input
		})
		// The schema a model reads for the `id` field.
		const idOf = (schema: unknown) =>
			(
				schema as {
					'~standard': {
						jsonSchema: { input: () => { properties: { id: unknown } } }
					}
				}
			)['~standard'].jsonSchema.input().properties.id
		// Input-side compaction is covered in mcp.test.ts.
		const compact = createMastraTool(byId)
		expect(idOf(compact.outputSchema)).toEqual({
			type: 'string',
			format: 'uuid'
		})
		const kept = createMastraTool(byId, { keepFormatPatterns: true })
		expect(idOf(kept.inputSchema)).toHaveProperty('pattern')
	})

	test('validates union inputs and passes the raw input on, so transforms run once per pass', async () => {
		let passes = 0
		const union = fn({
			name: 'test.union',
			procedure: 'public',
			input: zod.discriminatedUnion('kind', [
				zod.object({
					kind: zod.literal('count'),
					n: zod.string().transform((n) => {
						passes++
						return Number(n)
					})
				}),
				zod.object({ kind: zod.literal('date'), due: zod.date() })
			]),
			handler: ({ input }) =>
				input.kind === 'count' ? input.n + 1 : input.due.getUTCFullYear()
		})
		const tool = createMastraTool(union, {
			onExecuteFinish: () => {
				throw new Error('metrics failure')
			}
		})
		const requestContext = new RequestContext()
		requestContext.set('orpcContext', {})
		const ctx = {
			requestContext,
			observe: { span: async (_name, run) => run(), log: () => {} }
		} satisfies Parameters<NonNullable<typeof tool.execute>>[1]
		expect(await tool.execute?.({ kind: 'count', n: '2' }, ctx)).toBe(3)
		expect(passes).toBe(2)
		expect(
			await tool.execute?.({ kind: 'date', due: new Date('2026-01-01') }, ctx)
		).toBe(2026)
	})

	test('allowMissingInputSchema exposes no-input procedures', () => {
		const tool = createMastraTool(noInputProcedure, {
			allowMissingInputSchema: true
		})
		expect(tool.id).toBe('test-noinput')
	})
})

describe('tool errors', () => {
	const run = (tool: { execute?: unknown }) =>
		(
			tool.execute as (
				input: unknown,
				ctx: { requestContext: RequestContext }
			) => Promise<unknown>
		)({ userId: 'u', count: 1 }, { requestContext: withContext() })
	const withContext = () => {
		const requestContext = new RequestContext()
		requestContext.set('orpcContext', {})
		return requestContext
	}

	test('projects parsed results, validates once and never falls back to the full result', async () => {
		const schema = zod.object({ allowed: zod.boolean() })
		const tool = createMastraTool(testProcedureWithSchemas, {
			outputSchema: schema,
			projectOutput: async (result) => ({
				allowed: result.success,
				unexpected: result.message
			})
		})
		expect(await run(tool)).toEqual({ allowed: true })
		const reported: unknown[] = []
		for (const projectOutput of [
			() => ({ allowed: 'wrong' as never }),
			() => {
				throw new ORPCError('BAD_REQUEST', { message: 'private' })
			}
		]) {
			const failed = createMastraTool(testProcedureWithSchemas, {
				outputSchema: schema,
				projectOutput,
				onError: (error) => reported.push(error)
			})
			await expect(run(failed)).rejects.toThrow('failed unexpectedly')
		}
		expect(reported).toHaveLength(2)
		expect(() =>
			createMastraTool(testProcedureWithSchemas, {
				outputSchema: schema
			} as never)
		).toThrow('projectOutput')
	})
	test('an expected error reads as CODE: message', async () => {
		const refuse = fn({
			name: 'test.refuse',
			procedure: 'public',
			input: InputSchema,
			handler: () => {
				throw new ORPCError('NOT_FOUND', { message: 'No such user' })
			}
		})
		await expect(run(createMastraTool(refuse))).rejects.toThrow(
			'NOT_FOUND: No such user'
		)
	})

	test('an unexpected error is reported and hidden from the model', async () => {
		const reported: unknown[] = []
		const crash = fn({
			name: 'test.crash',
			procedure: 'public',
			input: InputSchema,
			handler: () => {
				throw new Error('secret connection string')
			}
		})
		const tool = createMastraTool(crash, {
			onError: (error) => reported.push(error)
		})
		await expect(run(tool)).rejects.toThrow(
			'test-crash failed unexpectedly. The error was reported.'
		)
		expect((reported[0] as Error).message).toBe('secret connection string')
	})

	test('throwing and async context factories route through error reporting and metrics', async () => {
		const reported: unknown[] = []
		const outcomes: string[] = []
		const failing = createMastraTool(testProcedureWithSchemas, {
			context: async () => {
				throw new Error('vault secret leaked')
			},
			onError: (error) => reported.push(error),
			onExecuteFinish: (event) => outcomes.push(event.outcome)
		})
		await expect(run(failing)).rejects.toThrow(
			'failed unexpectedly. The error was reported.'
		)
		expect((reported[0] as Error).message).toBe('vault secret leaked')
		expect(outcomes).toEqual(['error'])

		const ok = createMastraTool(testProcedureWithSchemas, {
			context: async () => ({})
		})
		await expect(run(ok)).resolves.toEqual({
			success: true,
			message: 'User u'
		})
	})

	test('accepts z.intersection of object schemas', () => {
		const intersected = fn({
			name: 'test.intersected',
			procedure: 'public',
			input: zod.intersection(
				zod.object({ a: zod.string() }),
				zod.object({ b: zod.number() })
			),
			handler: ({ input }) => `${input.a}:${input.b}`
		})
		const tool = createMastraTool(intersected)
		expect(tool.id).toBe('test-intersected')
	})
})
