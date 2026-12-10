import { describe, expect, test } from 'bun:test'
import { oc } from '@orpc/contract'
import { type AnyRouter, call } from '@orpc/server'
import { z } from 'zod'
import { createRouter, fn } from '../tests/fixture.js'
import {
	allOf,
	anyOf,
	hasTag,
	hasTags,
	listTools,
	not,
	type ProcedureFilter
} from './mcp.js'
import { readFnMeta } from './meta.js'

const isExternal = hasTag('external')
const isMcpSupport = hasTag('mcp-support')
// gey-mono's rule: GET, or a non-GET route tagged as read-only.
const readOnly: ProcedureFilter = (procedure, path) =>
	readFnMeta(procedure).method === 'GET' ||
	hasTag('mcp-readonly')(procedure, path)
const listExternalTools = (
	router: Parameters<typeof listTools>[0],
	filter: ProcedureFilter = isExternal
) => listTools(router, { filter, readOnly })

const external = fn({
	name: 'thing.get',
	method: 'GET',
	procedure: 'public',
	tags: ['external'],
	summary: 'Get a thing',
	input: z.object({ id: z.string(), since: z.coerce.date().optional() }),
	handler: async ({ input }) => ({ id: input.id })
})
const supportTool = fn({
	name: 'thing.support',
	method: 'GET',
	procedure: 'public',
	tags: ['external', 'mcp-support'],
	summary: 'Support-safe thing',
	handler: async () => ({ ok: true })
})
const postRead = fn({
	name: 'thing.report',
	procedure: 'public',
	tags: ['external', 'mcp-readonly'],
	summary: 'POST that only reads',
	handler: async () => ({ ok: true })
})
const internal = fn({
	name: 'thing.secret',
	method: 'GET',
	procedure: 'public',
	handler: async () => ({ ok: true })
})
const router = createRouter({
	thing: createRouter({ external, supportTool, postRead, internal }),
	other: createRouter({ internal })
})

describe('listExternalTools', () => {
	test('keeps only external-tagged procedures with MCP-safe names', () => {
		const tools = listExternalTools(router)
		expect(tools.map((t) => t.name)).toEqual([
			'thing-get',
			'thing-support',
			'thing-report'
		])
		expect(tools[0]?.config.description).toBe('Get a thing')
		expect(tools[0]?.config.inputSchema).toBeDefined()
	})

	test('the support MCP only sees mcp-support procedures', () => {
		expect(listExternalTools(router, isMcpSupport).map((t) => t.name)).toEqual([
			'thing-support'
		])
	})

	test('GET and mcp-readonly are read-only hints, other methods are not', () => {
		const readOnly = Object.fromEntries(
			listExternalTools(router).map((t) => [
				t.name,
				t.config.annotations?.readOnlyHint
			])
		)
		expect(readOnly).toEqual({
			'thing-get': true,
			'thing-support': true,
			'thing-report': true
		})
	})

	test('tool input JSON Schema represents dates (zod alone throws)', () => {
		const schema = listExternalTools(router)[0]?.config.inputSchema
		const json = schema?.['~standard'].jsonSchema.input({
			target: 'draft-2020-12'
		})
		expect(json?.properties).toMatchObject({
			id: { type: 'string' },
			since: { type: 'string', format: 'date-time' }
		})
		expect(
			schema?.['~standard'].validate({ id: 'x', since: '2026-01-01' })
		).toMatchObject({
			value: { id: 'x', since: new Date('2026-01-01') }
		})
	})

	test('tool validation turns date strings back into Dates for z.date() inputs', async () => {
		const strict = fn({
			name: 'thing.create',
			procedure: 'public',
			tags: ['external'],
			input: z.object({ due: z.date().nullable().optional() }),
			handler: async () => ({ ok: true })
		})
		const [tool] = listExternalTools(createRouter({ strict }))
		expect(
			await tool?.config.inputSchema?.['~standard'].validate({
				due: '2026-10-05'
			})
		).toEqual({ value: { due: new Date('2026-10-05') } })
	})

	test('defaults: every procedure, read-only means GET', () => {
		const tools = listTools(router)
		expect(tools.map((t) => t.name)).toEqual([
			'thing-get',
			'thing-support',
			'thing-report',
			'thing-secret'
		])
		expect(
			tools.find((t) => t.name === 'thing-report')?.config.annotations
		).toEqual({ readOnlyHint: false })
	})

	test('contract-only entries of a mixed router are not tools', () => {
		// Typed callers cannot mix contracts in; JavaScript callers can.
		const mixed = {
			external,
			contractOnly: oc.input(z.object({}))
		} as unknown as AnyRouter
		expect(listTools(mixed).map((t) => t.name)).toEqual(['thing-get'])
	})

	test('validated arguments are raw input: call() transforms them once', async () => {
		const counted = fn({
			name: 'thing.count',
			procedure: 'public',
			input: z.object({ n: z.string().transform(Number) }),
			handler: ({ input }) => input.n + 1
		})
		const [tool] = listTools(createRouter({ counted }))
		const validated = await tool?.config.inputSchema?.['~standard'].validate({
			n: '2'
		})
		expect(validated).toEqual({ value: { n: '2' } })
		const args = validated && 'value' in validated ? validated.value : undefined
		expect(await call(counted, args as { n: string }, { context: {} })).toBe(3)
	})

	test('invalid arguments still fail validation', async () => {
		const [tool] = listTools(router, { filter: isExternal })
		const result = await tool?.config.inputSchema?.['~standard'].validate({})
		expect(result && 'issues' in result && result.issues?.length).toBeTruthy()
	})

	test('supports non-Zod Standard JSON Schema v1 inputs via StandardJsonSchemaConverter', async () => {
		const standardInput = {
			'~standard': {
				version: 1 as const,
				vendor: 'custom',
				types: {} as { input: { query: string }; output: { query: string } },
				validate: (value: unknown) =>
					typeof value === 'object' &&
					value !== null &&
					typeof (value as { query?: unknown }).query === 'string'
						? { value: value as { query: string } }
						: { issues: [{ message: 'Expected { query: string }' }] },
				jsonSchema: {
					input: () => ({
						type: 'object',
						properties: { query: { type: 'string' } },
						required: ['query']
					}),
					output: () => ({
						type: 'object',
						properties: { query: { type: 'string' } },
						required: ['query']
					})
				}
			}
		}
		const search = fn({
			name: 'thing.search',
			procedure: 'public',
			input: standardInput,
			handler: ({ input }) => input.query
		})
		const [tool] = listTools(createRouter({ search }))
		const json = tool?.config.inputSchema?.['~standard'].jsonSchema.input()
		expect(json).toMatchObject({
			type: 'object',
			properties: { query: { type: 'string' } },
			required: ['query']
		})
		expect(
			await tool?.config.inputSchema?.['~standard'].validate({ query: 'abc' })
		).toEqual({ value: { query: 'abc' } })
		expect(
			await tool?.config.inputSchema?.['~standard'].validate({})
		).toMatchObject({ issues: [{ message: 'Expected { query: string }' }] })
	})
})

describe('streaming procedures', () => {
	const watch = fn({
		name: 'thing.watch',
		procedure: 'public',
		tags: ['external'],
		stream: true,
		async *handler() {
			yield { ok: true }
		}
	})
	const withStream = createRouter({ external, watch })

	test('are left out by default, so one filter serves REST and MCP', () => {
		expect(listExternalTools(withStream).map((t) => t.name)).toEqual([
			'thing-get'
		])
	})

	test("streams: 'throw' fails on one the filter accepts", () => {
		expect(() =>
			listTools(withStream, { filter: isExternal, streams: 'throw' })
		).toThrow('streaming procedure thing.watch cannot be an MCP tool')
	})
})

describe('filter combinators', () => {
	const names = (filter: ProcedureFilter) =>
		listTools(router, { filter }).map((t) => t.name)

	test('hasTags needs every tag; allOf, anyOf and not combine filters', () => {
		expect(names(hasTags('external', 'mcp-support'))).toEqual(['thing-support'])
		expect(names(allOf(isExternal, isMcpSupport))).toEqual(['thing-support'])
		expect(names(anyOf(isMcpSupport, hasTag('mcp-readonly')))).toEqual([
			'thing-support',
			'thing-report'
		])
		expect(names(not(isExternal))).toEqual(['thing-secret'])
		expect(names(allOf())).toHaveLength(4)
		expect(names(anyOf())).toEqual([])
	})

	test('filters see the router path', () => {
		const underOther: ProcedureFilter = (_procedure, path) =>
			path[0] === 'other'
		expect(
			listTools(router, { filter: allOf(underOther, not(isExternal)) }).map(
				(t) => t.name
			)
		).toEqual(['thing-secret'])
	})
})

describe('tool JSON Schema size', () => {
	const lookup = fn({
		name: 'thing.lookup',
		procedure: 'public',
		input: z.object({
			id: z.uuid(),
			email: z.email(),
			ref: z.cuid(),
			note: z.string().min(1).max(200)
		}),
		handler: ({ input }) => input.id
	})
	const inputOf = (options: { keepFormatPatterns?: boolean } = {}) => {
		const [tool] = listTools(createRouter({ lookup }), options)
		return tool?.config.inputSchema
	}

	test('a pattern that repeats a standard format is left out; limits and other patterns stay', async () => {
		const schema = inputOf()
		const json = schema?.['~standard'].jsonSchema.input() as {
			properties: Record<string, Record<string, unknown>>
		}
		expect(json.properties.id).toEqual({ type: 'string', format: 'uuid' })
		expect(json.properties.email).toEqual({ type: 'string', format: 'email' })
		expect(json.properties.ref?.pattern).toBeString()
		expect(json.properties.note).toEqual({
			type: 'string',
			minLength: 1,
			maxLength: 200
		})
		// Validation still applies every check.
		const rejected = await schema?.['~standard'].validate({
			id: 'not-a-uuid',
			email: 'a@b.co',
			ref: 'cjld2cjxh0000qzrmn831i7rn',
			note: 'x'
		})
		expect(rejected && 'issues' in rejected && rejected.issues?.length).toBe(1)
	})

	test('keepFormatPatterns keeps them', () => {
		const json = inputOf({ keepFormatPatterns: true })?.[
			'~standard'
		].jsonSchema.input() as {
			properties: Record<string, Record<string, unknown>>
		}
		expect(json.properties.id?.pattern).toBeString()
	})
})

describe('titles, full annotations, and outputSchema', () => {
	const getThing = fn({
		name: 'thing.get',
		method: 'GET',
		procedure: 'public',
		summary: 'Get thing',
		description: 'Fetch a thing by its identifier.',
		output: z.object({ id: z.uuid(), count: z.number() }),
		handler: () => ({ id: '00000000-0000-4000-8000-000000000000', count: 1 })
	})
	const deleteThing = fn({
		name: 'thing.delete',
		method: 'DELETE',
		procedure: 'public',
		summary: 'Delete thing',
		output: z.boolean(),
		handler: () => true
	})
	const updateThing = fn({
		name: 'thing.update',
		method: 'PUT',
		procedure: 'public',
		description: 'Replace a thing completely.',
		handler: () => 'ok'
	})
	const catalog = createRouter({ getThing, deleteThing, updateThing })

	test('title defaults to summary only when description is distinct, and title callback overrides it', () => {
		const tools = listTools(catalog)
		expect(tools.find((t) => t.name === 'thing-get')?.config).toMatchObject({
			title: 'Get thing',
			description: 'Fetch a thing by its identifier.'
		})
		// Only summary set: used as description, not duplicated into title.
		const del = tools.find((t) => t.name === 'thing-delete')?.config
		expect(del?.description).toBe('Delete thing')
		expect(del?.title).toBeUndefined()
		expect('title' in (del ?? {})).toBe(false)
		// Only description set: no title.
		const upd = tools.find((t) => t.name === 'thing-update')?.config
		expect(upd?.description).toBe('Replace a thing completely.')
		expect(upd?.title).toBeUndefined()

		// Explicit title callback overrides (and returning undefined/'' omits title).
		const custom = listTools(catalog, {
			title: (proc, path) =>
				readFnMeta(proc).method === 'DELETE'
					? `Danger: ${path.join('.')}`
					: undefined
		})
		expect(custom.find((t) => t.name === 'thing-get')?.config.title).toBe(
			undefined
		)
		expect(custom.find((t) => t.name === 'thing-delete')?.config.title).toBe(
			'Danger: deleteThing'
		)
	})

	test('annotations merges full MCP hints on top of readOnlyHint', () => {
		const tools = listTools(catalog, {
			readOnly: (proc) => readFnMeta(proc).method === 'GET',
			annotations: (proc) => {
				const method = readFnMeta(proc).method
				if (method === 'DELETE') {
					return {
						destructiveHint: true,
						idempotentHint: true,
						openWorldHint: false,
						title: 'Delete record'
					}
				}
				if (method === 'PUT') {
					return {
						readOnlyHint: true,
						destructiveHint: undefined
					}
				}
				return undefined
			}
		})
		expect(
			tools.find((t) => t.name === 'thing-get')?.config.annotations
		).toEqual({ readOnlyHint: true })
		expect(
			tools.find((t) => t.name === 'thing-delete')?.config.annotations
		).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
			title: 'Delete record'
		})
		const putAnnotations = tools.find((t) => t.name === 'thing-update')?.config
			.annotations
		expect(putAnnotations).toEqual({ readOnlyHint: true })
		expect('destructiveHint' in (putAnnotations ?? {})).toBe(false)
	})

	test('outputSchema is attached for single output schemas and respects keepFormatPatterns', () => {
		const compact = listTools(catalog)
		const getOut = compact
			.find((t) => t.name === 'thing-get')
			?.config.outputSchema?.['~standard'].jsonSchema.output() as {
			properties: Record<string, Record<string, unknown>>
		}
		expect(getOut.properties.id).toEqual({ type: 'string', format: 'uuid' })
		expect(
			compact.find((t) => t.name === 'thing-update')?.config.outputSchema
		).toBeUndefined()

		const verbose = listTools(catalog, { keepFormatPatterns: true })
		const verboseOut = verbose
			.find((t) => t.name === 'thing-get')
			?.config.outputSchema?.['~standard'].jsonSchema.output() as {
			properties: Record<string, Record<string, unknown>>
		}
		expect(verboseOut.properties.id?.pattern).toBeString()
	})

	test('non-function annotations and title throw TypeError', () => {
		expect(() =>
			listTools(catalog, {
				// @ts-expect-error annotations must be a function
				annotations: { destructiveHint: true }
			})
		).toThrow('orpc-fn: MCP annotations must be a function')
		expect(() =>
			listTools(catalog, {
				// @ts-expect-error title must be a function
				title: 'static'
			})
		).toThrow('orpc-fn: MCP title must be a function')
	})
})
