import {
	type AnyRouter,
	type InferRouterInitialContext,
	ORPCError
} from '@orpc/server'
import {
	EMPTY_OBJECT_SCHEMA,
	objectInputJsonSchema,
	objectOutputJsonSchema
} from '../json-schema.js'
import {
	listTools,
	type McpTool,
	type McpToolAnnotations,
	type ProcedureFilter
} from '../mcp.js'
import { isPromiseLike } from '../stream.js'
import {
	callProcedure,
	type ToolErrorOptions,
	toolErrorText
} from '../tool-errors.js'

export type { McpTool, McpToolAnnotations }

/** Progress payload emitted via MCP `notifications/progress`. */
export type McpProgressUpdate = {
	progress: number
	total?: number | undefined
	message?: string | undefined
}

/** Sends a `notifications/progress` update for the active `tools/call` request. */
export type McpProgressReporter = (update: McpProgressUpdate) => Promise<void>

/** listTools options for an executable server: tool exposure is an explicit choice. */
export type PrepareMcpToolsOptions = NonNullable<
	Parameters<typeof listTools>[1]
> & {
	filter: ProcedureFilter
}

/** Text-only (with optional structuredContent) tool result: accepted by both MCP SDK majors. */
export type TextToolResult = {
	content: { type: 'text'; text: string }[]
	structuredContent?: Record<string, unknown>
	isError?: boolean
}

/** How a registered tool is called and how its outcome reads. */
export type McpCallOptions<
	R extends AnyRouter,
	TResult,
	TAuthInfo = unknown
> = ToolErrorOptions & {
	context: (request: {
		name: string
		signal: AbortSignal
		authInfo?: TAuthInfo | undefined
		progress?: McpProgressReporter | undefined
	}) => InferRouterInitialContext<R> | Promise<InferRouterInitialContext<R>>
	/**
	 * Per-caller tool filter, evaluated on `tools/list` (after resolving
	 * `context` with `{ name: 'tools/list', signal, authInfo? }`) and enforced on
	 * `tools/call` before input validation. Hidden tools are omitted from
	 * `tools/list` and answered as `Unknown tool` on `tools/call`.
	 */
	include?: (
		tool: McpTool,
		context: InferRouterInitialContext<R>
	) => boolean | Promise<boolean>
	formatResult?: (value: unknown, tool: McpTool) => TResult | Promise<TResult>
	/**
	 * Emit periodic `notifications/progress` heartbeats while a `tools/call`
	 * runs, keeping MCP clients with `resetTimeoutOnProgress` alive on slow
	 * tools. Only active when the client supplies `_meta.progressToken`. Pass a
	 * positive millisecond interval (e.g. `10_000`); omit or pass `0` to disable.
	 */
	progressHeartbeatMs?: number
}

type ToolDescription = {
	name: string
	title?: string
	description?: string
	inputSchema: Record<string, unknown> & { type: 'object' }
	outputSchema?: Record<string, unknown> & { type: 'object' }
	annotations: McpTool['config']['annotations']
}

/** Tools listed and converted once, then registered per server or request. */
export type PreparedMcpTools<R extends AnyRouter> = {
	readonly router: R
	readonly names: readonly string[]
	readonly tools: readonly McpTool[]
	/** @internal O(1) lookup by tool name for `tools/call`. */
	readonly toolsByName: ReadonlyMap<string, McpTool>
	/** @internal Tool names whose output schema is a top-level object. */
	readonly structuredOutputs: ReadonlySet<string>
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
	const toolsByName = new Map<string, McpTool>()
	const structuredOutputs = new Set<string>()
	const descriptions = tools.map((tool) => {
		toolsByName.set(tool.name, tool)
		const inputSchema = objectInputJsonSchema(
			tool.config.inputSchema ?? EMPTY_OBJECT_SCHEMA
		)
		if (!inputSchema)
			throw new TypeError(
				`orpc-fn: MCP tool ${tool.name} needs an object input`
			)
		const outputSchema = tool.config.outputSchema
			? objectOutputJsonSchema(tool.config.outputSchema)
			: undefined
		if (outputSchema) structuredOutputs.add(tool.name)
		// MCP requires a top-level object; object unions retain their constraints.
		return {
			name: tool.name,
			...(tool.config.title === undefined ? {} : { title: tool.config.title }),
			...(tool.config.description === undefined
				? {}
				: { description: tool.config.description }),
			inputSchema: { ...inputSchema, type: 'object' as const },
			...(outputSchema
				? { outputSchema: { ...outputSchema, type: 'object' as const } }
				: {}),
			annotations: tool.config.annotations
		}
	})
	return {
		router,
		names: tools.map((tool) => tool.name),
		tools,
		toolsByName,
		structuredOutputs,
		descriptions
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function stringifyMcpValue(value: unknown): string {
	return typeof value === 'string'
		? value
		: (JSON.stringify(value, (_key, item) =>
				typeof item === 'bigint' ? item.toString() : item
			) ?? 'null')
}

/** Default protocol result: JSON/text. Provide formatResult for other MCP content. */
export function formatMcpResult(value: unknown): TextToolResult {
	return { content: [{ type: 'text', text: stringifyMcpValue(value) }] }
}

function formatDefaultMcpResult(
	value: unknown,
	includeStructuredContent: boolean
): TextToolResult {
	const text = stringifyMcpValue(value)
	if (!includeStructuredContent || !isPlainObject(value)) {
		return { content: [{ type: 'text', text }] }
	}
	const structuredContent: unknown = JSON.parse(text)
	return isPlainObject(structuredContent)
		? { content: [{ type: 'text', text }], structuredContent }
		: { content: [{ type: 'text', text }] }
}

const errorResult = (text: string): TextToolResult => ({
	content: [{ type: 'text', text }],
	isError: true
})

/** @internal Accepts either a low-level `Server` or an `McpServer` wrapping `.server`. */
export function unwrapMcpServer<TServer extends { setRequestHandler: unknown }>(
	target: TServer | { readonly server: TServer }
): TServer {
	if (
		typeof target === 'object' &&
		target !== null &&
		'setRequestHandler' in target &&
		typeof target.setRequestHandler === 'function'
	) {
		return target
	}
	if (
		typeof target === 'object' &&
		target !== null &&
		'server' in target &&
		typeof target.server === 'object' &&
		target.server !== null &&
		typeof target.server.setRequestHandler === 'function'
	) {
		return target.server
	}
	throw new TypeError(
		'orpc-fn: registerMcpTools expects an MCP Server or McpServer'
	)
}

/** @internal Wraps an SDK-specific notification sender into an {@link McpProgressReporter}. */
export function makeProgressReporter(
	progressToken: string | number | undefined,
	notify:
		| ((notification: {
				method: 'notifications/progress'
				params: {
					progressToken: string | number
					progress: number
					total?: number
					message?: string
				}
		  }) => Promise<void>)
		| undefined
): McpProgressReporter | undefined {
	if (progressToken === undefined || !notify) return undefined
	return async ({ progress, total, message }) => {
		await notify({
			method: 'notifications/progress',
			params: {
				progressToken,
				progress,
				...(total === undefined ? {} : { total }),
				...(message === undefined ? {} : { message })
			}
		})
	}
}

/** @internal SDK-independent `tools/list` and `tools/call` behind `orpc-fn/mcp/sdk` and `orpc-fn/mcp/server`. */
export function createToolHandlers<
	R extends AnyRouter,
	TResult,
	TAuthInfo = unknown
>(
	prepared: PreparedMcpTools<R>,
	options: McpCallOptions<R, TResult, TAuthInfo>
) {
	const { include, progressHeartbeatMs } = options
	if (include !== undefined && typeof include !== 'function')
		throw new TypeError('orpc-fn: MCP include must be a function')
	if (
		progressHeartbeatMs !== undefined &&
		(typeof progressHeartbeatMs !== 'number' ||
			!Number.isFinite(progressHeartbeatMs) ||
			progressHeartbeatMs < 0)
	) {
		throw new TypeError(
			'orpc-fn: MCP progressHeartbeatMs must be a non-negative finite number'
		)
	}

	const resolveContext = (
		name: string,
		signal: AbortSignal,
		authInfo: TAuthInfo | undefined,
		progress?: McpProgressReporter
	) =>
		options.context({
			name,
			signal,
			...(authInfo === undefined ? {} : { authInfo }),
			...(progress === undefined ? {} : { progress })
		})

	return {
		list: async (signal: AbortSignal, authInfo?: TAuthInfo) => {
			if (!include) return { tools: [...prepared.descriptions] }
			signal.throwIfAborted()
			const context = await resolveContext('tools/list', signal, authInfo)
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
			signal: AbortSignal,
			authInfo?: TAuthInfo,
			progress?: McpProgressReporter
		): Promise<TResult | TextToolResult> => {
			const tool = prepared.toolsByName.get(name)
			if (!tool) return errorResult(`Unknown tool: ${name}`)
			let heartbeatTimer: ReturnType<typeof setInterval> | undefined
			const stopHeartbeat = () => {
				if (heartbeatTimer !== undefined) {
					clearInterval(heartbeatTimer)
					heartbeatTimer = undefined
				}
			}
			try {
				signal.throwIfAborted()
				let context: InferRouterInitialContext<R> | undefined
				if (include) {
					const resolved = await resolveContext(
						tool.name,
						signal,
						authInfo,
						progress
					)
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
					context = await resolveContext(tool.name, signal, authInfo, progress)
				}
				if (
					progress &&
					progressHeartbeatMs !== undefined &&
					progressHeartbeatMs > 0 &&
					!signal.aborted
				) {
					let tick = 0
					heartbeatTimer = setInterval(() => {
						if (signal.aborted) {
							stopHeartbeat()
							return
						}
						tick++
						void progress({
							progress: tick,
							message: `Running ${tool.name}…`
						}).catch(() => {})
					}, progressHeartbeatMs)
					if (
						typeof heartbeatTimer === 'object' &&
						'unref' in heartbeatTimer &&
						typeof heartbeatTimer.unref === 'function'
					) {
						heartbeatTimer.unref()
					}
					signal.addEventListener('abort', stopHeartbeat, { once: true })
				}
				const output = await callProcedure(
					tool.procedure,
					validation?.value,
					context,
					'mcp',
					signal
				)
				const result = tool.projectOutput
					? await tool.projectOutput(output)
					: output
				if (options.formatResult) {
					return await options.formatResult(result, tool)
				}
				return formatDefaultMcpResult(
					result,
					prepared.structuredOutputs.has(tool.name)
				)
			} catch (error) {
				if (signal.aborted) throw error
				return errorResult(toolErrorText(error, tool.name, options))
			} finally {
				stopHeartbeat()
				signal.removeEventListener('abort', stopHeartbeat)
			}
		}
	}
}
