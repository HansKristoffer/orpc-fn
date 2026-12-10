import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'
import type { AnyRouter } from '@orpc/server'
import {
	createToolHandlers,
	makeProgressReporter,
	type McpCallOptions,
	type PreparedMcpTools,
	type PrepareMcpToolsOptions,
	prepareMcpTools,
	unwrapMcpServer
} from './core.js'

export {
	formatMcpResult,
	type McpProgressReporter,
	type McpProgressUpdate,
	type McpTool,
	type McpToolAnnotations,
	prepareMcpTools,
	type PreparedMcpTools
} from './core.js'

/** Either a low-level MCP v1 `Server` or an `McpServer` wrapping `.server`. */
export type McpServerLike =
	| Pick<Server, 'setRequestHandler'>
	| { readonly server: Pick<Server, 'setRequestHandler'> }

export type RegisterMcpToolsOptions<R extends AnyRouter> =
	PrepareMcpToolsOptions & RegisterPreparedMcpToolsOptions<R>

/** Options for registering tools from {@link prepareMcpTools}. */
export type RegisterPreparedMcpToolsOptions<R extends AnyRouter> =
	McpCallOptions<R, CallToolResult, AuthInfo>

/**
 * Register on an SDK v1 `McpServer` or low-level `Server` (including
 * `McpServer.server`). For SDK v2 (`@modelcontextprotocol/server`) use
 * `orpc-fn/mcp/server`.
 */
export function registerMcpTools<R extends AnyRouter>(
	server: McpServerLike,
	router: R,
	options: RegisterMcpToolsOptions<R>
): readonly string[] {
	return registerPreparedMcpTools(
		server,
		prepareMcpTools(router, options),
		options
	)
}

/** Register tools listed once with {@link prepareMcpTools}, e.g. on a server built per request. */
export function registerPreparedMcpTools<R extends AnyRouter>(
	server: McpServerLike,
	tools: PreparedMcpTools<R>,
	options: RegisterPreparedMcpToolsOptions<R>
): readonly string[] {
	const target = unwrapMcpServer(server)
	const handlers = createToolHandlers(tools, options)
	target.setRequestHandler(ListToolsRequestSchema, (_request, extra) =>
		handlers.list(extra.signal, extra.authInfo)
	)
	target.setRequestHandler(CallToolRequestSchema, (request, extra) =>
		handlers.call(
			request.params.name,
			request.params.arguments,
			extra.signal,
			extra.authInfo,
			makeProgressReporter(
				request.params._meta?.progressToken,
				extra.sendNotification
			)
		)
	)
	return tools.names
}
