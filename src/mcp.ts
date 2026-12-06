import type { AnyProcedureContract } from '@orpc/contract'
import {
	type AnyProcedure,
	type AnyRouter,
	type InferRouterInitialContext,
	ORPCError,
	walkProcedureContractsSync
} from '@orpc/server'
import { isProcedure, openapiRoute } from './compatibility.js'
import {
	EMPTY_OBJECT_SCHEMA,
	objectInputJsonSchema,
	procedureInputSchema,
	rawInputSchema,
	type ToolSchema
} from './json-schema.js'
import {
	allOf,
	anyOf,
	hasTag,
	hasTags,
	not,
	type ProcedureFilter,
	readFnMeta,
	toToolName
} from './meta.js'
import {
	callProcedure,
	type ToolErrorOptions,
	toolErrorText
} from './tool-errors.js'

export { allOf, anyOf, hasTag, hasTags, not, toToolName }
export { rawInputSchema as toolInputSchema }
export type { ProcedureFilter, ToolSchema }

export type McpTool = {
	/** Tool name: the sanitized `fn` name (`user.me` becomes `user-me`). */
	name: string
	procedure: AnyProcedure
	config: {
		description?: string
		/**
		 * Validates and coerces (date strings to `Date`) but returns the raw
		 * input: pass it to `call(procedure, args)`, which parses it.
		 */
		inputSchema?: ToolSchema
		annotations: { readOnlyHint: boolean }
	}
}

/** Which procedures become tools, and their names and hints. */
export type ListToolsOptions = {
	filter?: ProcedureFilter
	/** Sets `readOnlyHint`. Default: GET routes. */
	readOnly?: ProcedureFilter
	name?: (
		procedure: AnyProcedureContract | AnyProcedure,
		path: readonly string[]
	) => string
	/**
	 * A streaming procedure the filter accepts: `'skip'` leaves it out
	 * (default), so one filter such as `hasTag('external')` can describe
	 * a REST surface with streams; `'throw'` fails instead.
	 */
	streams?: 'skip' | 'throw'
	/**
	 * Keep a string's `pattern` in input schemas when a standard `format`
	 * (`uuid`, `email`, `date-time`, …) already describes it. Default:
	 * false, which keeps tool lists short; validation is unchanged.
	 */
	keepFormatPatterns?: boolean
}

/** {@link ListToolsOptions} for an executable server: tool exposure is an explicit choice. */
export type PrepareMcpToolsOptions = ListToolsOptions & {
	filter: ProcedureFilter
}

const isGet: ProcedureFilter = (procedure) =>
	openapiRoute(procedure).method === 'GET'

/**
 * MCP tool definitions for the procedures in `router` matching `filter`
 * (default: all). These are inspection definitions, not McpServer.registerTool configs.
 * Use registerMcpTools from orpc-fn/mcp/sdk for executable registration.
 *
 * `readOnly` sets `readOnlyHint`; it defaults to GET routes, since an MCP
 * client treats anything else as a mutation and may ask for approval.
 */
export function listTools(
	router: AnyRouter,
	options: ListToolsOptions = {}
): McpTool[] {
	const { filter, readOnly = isGet, streams = 'skip' } = options
	if (streams !== 'skip' && streams !== 'throw')
		throw new TypeError("orpc-fn: streams must be 'skip' or 'throw'")
	const tools: McpTool[] = []
	const names = new Map<string, AnyProcedure>()
	const unresolved = walkProcedureContractsSync(router, (procedure, path) => {
		if (!isProcedure(procedure) || (filter && !filter(procedure, path))) return
		const meta = readFnMeta(procedure)
		if (meta.stream) {
			if (streams === 'skip') return
			throw new TypeError(
				`orpc-fn: streaming procedure ${meta.name ?? path.join('.')} cannot be an MCP tool`
			)
		}
		const name =
			options.name?.(procedure, path) ?? toToolName(meta.name ?? path.join('.'))
		const previous = names.get(name)
		if (previous === procedure) return
		if (previous)
			throw new TypeError(
				`orpc-fn: MCP tool name collision: ${name}; provide a name override`
			)
		names.set(name, procedure)
		const inputSchema = procedureInputSchema(
			procedure,
			`MCP tool ${name}`,
			options
		)
		const description = meta.description || undefined
		tools.push({
			name,
			procedure,
			config: {
				...(description === undefined ? {} : { description }),
				...(inputSchema ? { inputSchema } : {}),
				annotations: { readOnlyHint: readOnly(procedure, path) }
			}
		})
	})
	if (unresolved.length)
		throw new TypeError(
			'orpc-fn: resolve lazy routers with unlazyRouter before listing MCP tools'
		)
	return tools
}

/** Text-only tool result: the shape both MCP SDK majors accept. */
export type TextToolResult = {
	content: { type: 'text'; text: string }[]
	isError?: boolean
}

/** How a registered tool is called and how its outcome reads. */
export type McpCallOptions<R extends AnyRouter, TResult> = ToolErrorOptions & {
	context: (request: {
		name: string
		signal: AbortSignal
	}) => InferRouterInitialContext<R> | Promise<InferRouterInitialContext<R>>
	formatResult?: (value: unknown, tool: McpTool) => TResult | Promise<TResult>
}

type ToolDescription = Omit<McpTool['config'], 'inputSchema'> & {
	name: string
	inputSchema: Record<string, unknown> & { type: 'object' }
}

/** Tools listed and converted once, then registered per server or request. */
export type PreparedMcpTools<R extends AnyRouter> = {
	readonly router: R
	readonly names: readonly string[]
	readonly tools: readonly McpTool[]
	/** @internal The `tools/list` answer. */
	readonly descriptions: readonly ToolDescription[]
}

/**
 * List and convert a router's tools once, for an app that builds an MCP
 * server per request: `registerPreparedMcpTools(server, prepared, { context })`.
 */
export function prepareMcpTools<R extends AnyRouter>(
	router: R,
	options: PrepareMcpToolsOptions
): PreparedMcpTools<R> {
	if (typeof options.filter !== 'function')
		throw new TypeError(
			'orpc-fn: MCP tools need a filter; tool exposure is an explicit choice'
		)
	const tools = listTools(router, options)
	const descriptions = tools.map((tool) => {
		const inputSchema = objectInputJsonSchema(
			tool.config.inputSchema ?? EMPTY_OBJECT_SCHEMA
		)
		if (!inputSchema)
			throw new TypeError(
				`orpc-fn: MCP tool ${tool.name} needs an object input`
			)
		// MCP requires a top-level object; object unions retain their constraints.
		return {
			name: tool.name,
			...tool.config,
			inputSchema: { ...inputSchema, type: 'object' as const }
		}
	})
	return {
		router,
		names: tools.map((tool) => tool.name),
		tools,
		descriptions
	}
}

/** Default protocol result: JSON/text. Provide formatResult for other MCP content. */
export function formatMcpResult(value: unknown): TextToolResult {
	const text =
		typeof value === 'string'
			? value
			: (JSON.stringify(value, (_key, item) =>
					typeof item === 'bigint' ? item.toString() : item
				) ?? 'null')
	return { content: [{ type: 'text', text }] }
}

const errorResult = (text: string): TextToolResult => ({
	content: [{ type: 'text', text }],
	isError: true
})

/** @internal SDK-independent `tools/list` and `tools/call` behind `orpc-fn/mcp/sdk` and `orpc-fn/mcp/server`. */
export function createToolHandlers<R extends AnyRouter, TResult>(
	prepared: PreparedMcpTools<R>,
	options: McpCallOptions<R, TResult>
) {
	return {
		list: () => ({ tools: [...prepared.descriptions] }),
		call: async (
			name: string,
			args: Record<string, unknown> | undefined,
			signal: AbortSignal
		): Promise<TResult | TextToolResult> => {
			const tool = prepared.tools.find((tool) => tool.name === name)
			if (!tool) return errorResult(`Unknown tool: ${name}`)
			try {
				signal.throwIfAborted()
				const validation = await tool.config.inputSchema?.[
					'~standard'
				].validate(args ?? {})
				if (validation?.issues) {
					throw new ORPCError('BAD_REQUEST', {
						message: 'Invalid tool input',
						data: { issues: validation.issues }
					})
				}
				const context = await options.context({ name: tool.name, signal })
				const result = await callProcedure(
					tool.procedure,
					validation?.value,
					context,
					'mcp',
					signal
				)
				return await (options.formatResult ?? formatMcpResult)(result, tool)
			} catch (error) {
				if (signal.aborted) throw error
				return errorResult(toolErrorText(error, tool.name, options))
			}
		}
	}
}
