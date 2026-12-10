import type { AnyProcedureContract } from '@orpc/contract'
import type { AnyProcedure, AnyRouter } from '@orpc/server'
import { openapiRoute } from './compatibility.js'
import {
	procedureInputSchema,
	procedureOutputSchema,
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
import { walkResolvedProcedures } from './router.js'

export { allOf, anyOf, hasTag, hasTags, not, toToolName }
export { rawInputSchema as toolInputSchema }
export type { ProcedureFilter, ToolSchema }

/** MCP tool annotations (all fields are optional hints). */
export type McpToolAnnotations = {
	title?: string | undefined
	readOnlyHint?: boolean | undefined
	destructiveHint?: boolean | undefined
	idempotentHint?: boolean | undefined
	openWorldHint?: boolean | undefined
}

export type McpTool = {
	/** Tool name: the sanitized `fn` name (`user.me` becomes `user-me`). */
	name: string
	procedure: AnyProcedure
	config: {
		title?: string
		description?: string
		/**
		 * Validates and coerces (date strings to `Date`) but returns the raw
		 * input: pass it to `call(procedure, args)`, which parses it.
		 */
		inputSchema?: ToolSchema
		/**
		 * The procedure's single output schema, if declared. `prepareMcpTools`
		 * advertises it as MCP `outputSchema` when its JSON Schema is a
		 * non-optional top-level object.
		 */
		outputSchema?: ToolSchema
		annotations: McpToolAnnotations & { readOnlyHint: boolean }
	}
}

/** Which procedures become tools, and their names, titles and hints. */
type ListToolsOptions = {
	filter?: ProcedureFilter
	/** Sets `readOnlyHint`. Default: GET routes. */
	readOnly?: ProcedureFilter
	/**
	 * Sets full MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`,
	 * `idempotentHint`, `openWorldHint`, `title`), merged on top of the
	 * `readOnlyHint` from `readOnly`.
	 */
	annotations?: (
		procedure: AnyProcedureContract | AnyProcedure,
		path: readonly string[]
	) => Partial<McpToolAnnotations> | undefined
	/**
	 * Human-readable tool title. Defaults to `route.summary` when the route
	 * also sets a distinct `description`.
	 */
	title?: (
		procedure: AnyProcedureContract | AnyProcedure,
		path: readonly string[]
	) => string | undefined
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
	 * Keep a string's `pattern` in input/output schemas when a standard `format`
	 * (`uuid`, `email`, `date-time`, …) already describes it. Default:
	 * false, which keeps tool lists short; validation is unchanged.
	 */
	keepFormatPatterns?: boolean
}

const isGet: ProcedureFilter = (procedure) =>
	openapiRoute(procedure).method === 'GET'

function buildAnnotations(
	readOnlyHint: boolean,
	extra: Partial<McpToolAnnotations> | undefined
): McpTool['config']['annotations'] {
	const annotations: McpTool['config']['annotations'] = {
		readOnlyHint: extra?.readOnlyHint ?? readOnlyHint
	}
	if (extra) {
		if (extra.title !== undefined) annotations.title = extra.title
		if (extra.destructiveHint !== undefined)
			annotations.destructiveHint = extra.destructiveHint
		if (extra.idempotentHint !== undefined)
			annotations.idempotentHint = extra.idempotentHint
		if (extra.openWorldHint !== undefined)
			annotations.openWorldHint = extra.openWorldHint
	}
	return annotations
}

/**
 * MCP tool definitions for the procedures in `router` matching `filter`
 * (default: all). These are inspection definitions, not McpServer.registerTool configs.
 * Use registerMcpTools from orpc-fn/mcp/sdk or orpc-fn/mcp/server for executable registration.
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
	if (
		options.annotations !== undefined &&
		typeof options.annotations !== 'function'
	)
		throw new TypeError('orpc-fn: MCP annotations must be a function')
	if (options.title !== undefined && typeof options.title !== 'function')
		throw new TypeError('orpc-fn: MCP title must be a function')
	const tools: McpTool[] = []
	const names = new Map<string, AnyProcedure>()
	walkResolvedProcedures(
		router,
		(procedure, path) => {
			if (filter && !filter(procedure, path)) return
			const meta = readFnMeta(procedure)
			if (meta.stream) {
				if (streams === 'skip') return
				throw new TypeError(
					`orpc-fn: streaming procedure ${meta.name ?? path.join('.')} cannot be an MCP tool`
				)
			}
			const name =
				options.name?.(procedure, path) ??
				toToolName(meta.name ?? path.join('.'))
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
			const outputSchema = procedureOutputSchema(procedure, options)
			const description = meta.description || undefined
			const title = options.title
				? options.title(procedure, path) || undefined
				: meta.summary && meta.summary !== description
					? meta.summary
					: undefined
			const annotations = buildAnnotations(
				readOnly(procedure, path),
				options.annotations?.(procedure, path)
			)
			tools.push({
				name,
				procedure,
				config: {
					...(title === undefined ? {} : { title }),
					...(description === undefined ? {} : { description }),
					...(inputSchema ? { inputSchema } : {}),
					...(outputSchema ? { outputSchema } : {}),
					annotations
				}
			})
		},
		'orpc-fn: resolve lazy routers with unlazyRouter before listing MCP tools'
	)
	return tools
}
