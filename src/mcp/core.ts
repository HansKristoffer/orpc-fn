import {
	type AnyRouter,
	type InferRouterInitialContext,
	ORPCError
} from '@orpc/server'
import { EMPTY_OBJECT_SCHEMA, objectInputJsonSchema } from '../json-schema.js'
import { listTools, type McpTool, type ProcedureFilter } from '../mcp.js'
import { isPromiseLike } from '../stream.js'
import {
	callProcedure,
	type ToolErrorOptions,
	toolErrorText
} from '../tool-errors.js'

export type { McpTool }

/** listTools options for an executable server: tool exposure is an explicit choice. */
export type PrepareMcpToolsOptions = NonNullable<
	Parameters<typeof listTools>[1]
> & {
	filter: ProcedureFilter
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
	/**
	 * Per-caller tool filter, evaluated on `tools/list` (after resolving
	 * `context` with `{ name: 'tools/list', signal }`) and enforced on
	 * `tools/call` before input validation. Hidden tools are omitted from
	 * `tools/list` and answered as `Unknown tool` on `tools/call`.
	 */
	include?: (
		tool: McpTool,
		context: InferRouterInitialContext<R>
	) => boolean | Promise<boolean>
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
	const { include } = options
	if (include !== undefined && typeof include !== 'function')
		throw new TypeError('orpc-fn: MCP include must be a function')

	return {
		list: async (signal: AbortSignal) => {
			if (!include) return { tools: [...prepared.descriptions] }
			signal.throwIfAborted()
			const context = await options.context({ name: 'tools/list', signal })
			const tools: ToolDescription[] = []
			for (let i = 0; i < prepared.tools.length; i++) {
				signal.throwIfAborted()
				const allowed = include(prepared.tools[i]!, context)
				if (isPromiseLike(allowed) ? await allowed : allowed) {
					tools.push(prepared.descriptions[i]!)
				}
			}
			return { tools }
		},
		call: async (
			name: string,
			args: Record<string, unknown> | undefined,
			signal: AbortSignal
		): Promise<TResult | TextToolResult> => {
			const tool = prepared.tools.find((tool) => tool.name === name)
			if (!tool) return errorResult(`Unknown tool: ${name}`)
			try {
				signal.throwIfAborted()
				let context: InferRouterInitialContext<R> | undefined
				if (include) {
					const resolved = await options.context({ name: tool.name, signal })
					const allowed = include(tool, resolved)
					if (!(isPromiseLike(allowed) ? await allowed : allowed)) {
						return errorResult(`Unknown tool: ${name}`)
					}
					context = resolved
				}
				const validation = await tool.config.inputSchema?.[
					'~standard'
				].validate(args ?? {})
				if (validation?.issues) {
					throw new ORPCError('BAD_REQUEST', {
						message: 'Invalid tool input',
						data: { issues: validation.issues }
					})
				}
				if (!include) {
					context = await options.context({ name: tool.name, signal })
				}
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
