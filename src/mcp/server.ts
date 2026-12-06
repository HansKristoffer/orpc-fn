import type { CallToolResult, Server } from '@modelcontextprotocol/server'
import type { AnyRouter } from '@orpc/server'
import {
	createToolHandlers,
	type McpCallOptions,
	type PreparedMcpTools,
	type PrepareMcpToolsOptions,
	prepareMcpTools
} from '../mcp.js'

export {
	formatMcpResult,
	prepareMcpTools,
	type PreparedMcpTools
} from '../mcp.js'

export type RegisterMcpToolsOptions<R extends AnyRouter> =
	PrepareMcpToolsOptions & RegisterPreparedMcpToolsOptions<R>

/** Options for registering tools from {@link prepareMcpTools}. */
export type RegisterPreparedMcpToolsOptions<R extends AnyRouter> =
	McpCallOptions<R, CallToolResult>

/**
 * Register on the SDK v2 (`@modelcontextprotocol/server`) low-level Server, or
 * on McpServer.server. Declare `capabilities: { tools: {} }` on the Server.
 */
export function registerMcpTools<R extends AnyRouter>(
	server: Pick<Server, 'setRequestHandler'>,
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
	server: Pick<Server, 'setRequestHandler'>,
	tools: PreparedMcpTools<R>,
	options: RegisterPreparedMcpToolsOptions<R>
): readonly string[] {
	const handlers = createToolHandlers(tools, options)
	server.setRequestHandler('tools/list', handlers.list)
	server.setRequestHandler('tools/call', (request, ctx) =>
		handlers.call(
			request.params.name,
			request.params.arguments,
			ctx.mcpReq.signal
		)
	)
	return tools.names
}
