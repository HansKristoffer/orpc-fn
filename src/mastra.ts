import type { RequestContext } from '@mastra/core/request-context'
import { createTool, type Tool } from '@mastra/core/tools'
import type { AnyProcedure } from '@orpc/server'
import { procedureDefinition, soleSchema } from './compatibility.js'
import {
	EMPTY_OBJECT_SCHEMA,
	objectInputJsonSchema,
	passThroughOutputSchema,
	procedureInputSchema
} from './json-schema.js'
import { readFnMeta, toToolName } from './meta.js'
import {
	callProcedure,
	type ToolErrorOptions,
	toolErrorText
} from './tool-errors.js'
import type { MaybePromise, ProcedureInput, ProcedureOutput } from './types.js'

export { toToolName, type ToolErrorOptions }

export type CreateMastraToolOptions = ToolErrorOptions & {
	/** Override the tool id (defaults to the sanitized `fn` name). */
	id?: string
	/** Override the tool description (defaults to the route description, else its summary). */
	description?: string
	/** Gate execution behind the AI SDK tool-approval flow. */
	requireApproval?: boolean
	/**
	 * Accept a procedure without an input schema (the tool then takes an empty
	 * object). For no-input queries like `teams.list`.
	 */
	allowMissingInputSchema?: boolean
	onExecuteFinish?: (event: {
		toolId: string
		durationMs: number
		outcome: 'success' | 'error'
	}) => void
	/** Keep patterns that repeat a standard `format` in the tool's JSON Schema. Default: false. */
	keepFormatPatterns?: boolean
	/** Key holding the oRPC context in Mastra's `RequestContext`. Default 'orpcContext'. */
	contextKey?: string
	/**
	 * Reads the oRPC context from the run's request context, in place of
	 * `contextKey`. Mastra writes plain request-context values into run
	 * snapshots and spans, so an app whose context holds a session keeps it
	 * in a slot that serializes to nothing and reads it here.
	 */
	context?: (requestContext: RequestContext) => MaybePromise<unknown>
}

/** What the tool takes: the procedure's raw input, or `{}` without a schema. */
export type MastraToolInput<TProc> =
	unknown extends ProcedureInput<TProc>
		? Record<string, never>
		: ProcedureInput<TProc>

/** A Mastra tool typed by the procedure's raw input and parsed output. */
export type MastraTool<TProc extends AnyProcedure> = Tool<
	MastraToolInput<TProc>,
	ProcedureOutput<TProc>
>

/** LLM tool parameters must be an object; other inputs are a type error. */
type ObjectInputCheck<TProc> =
	MastraToolInput<TProc> extends Record<string, unknown>
		? unknown
		: { 'orpc-fn: an agent tool needs an object input': ProcedureInput<TProc> }

/**
 * Creates a Mastra tool from a procedure made with `fn()`. Execution calls
 * the procedure with the oRPC context stored in the Mastra request context
 * (`requestContext.set('orpcContext', context)`), so auth and guards apply.
 *
 * Mastra checks the input against the procedure's schema (with dates coerced
 * from strings) but passes the raw input on for the procedure to parse;
 * the output is the procedure's parsed result, passed through unchanged.
 *
 * A failed call throws an `Error` whose message is what the model reads:
 * `CODE: message` with validation paths for an expected error, a fixed
 * sentence for anything else (reported to `onError`).
 */
export function createMastraTool<TProc extends AnyProcedure>(
	procedure: TProc & ObjectInputCheck<TProc>,
	options: CreateMastraToolOptions = {}
): MastraTool<TProc> {
	const meta = readFnMeta(procedure)
	if (meta.stream)
		throw new TypeError('orpc-fn: streaming procedures cannot be Mastra tools')
	const name = options.id ?? meta.name
	if (!name) {
		throw new Error(
			'Procedure must be created with fn() to use createMastraTool'
		)
	}
	const inputSchema = procedureInputSchema(
		procedure,
		`Mastra tool ${name}`,
		options
	)
	const procedureOutput = soleSchema(
		procedureDefinition(procedure).outputSchemas,
		`Mastra tool ${name}`
	)
	if (inputSchema) {
		if (!objectInputJsonSchema(inputSchema))
			throw new Error(`${name} must take an object input to be an agent tool`)
	} else if (!options.allowMissingInputSchema) {
		throw new Error(
			`${name} must declare an input schema to be exposed as an agent tool`
		)
	}

	const id = options.id ?? toToolName(name)
	const contextKey = options.contextKey ?? 'orpcContext'

	const tool = createTool({
		id,
		description: options.description ?? meta.description,
		requireApproval: options.requireApproval === true,
		inputSchema: inputSchema ?? EMPTY_OBJECT_SCHEMA,
		...(procedureOutput
			? {
					outputSchema: passThroughOutputSchema(procedureOutput, options)
				}
			: {}),
		execute: async (input, ctx) => {
			const startedAt = performance.now()
			const signal = ctx?.abortSignal
			const finish = (outcome: 'success' | 'error') => {
				try {
					options.onExecuteFinish?.({
						toolId: id,
						durationMs: performance.now() - startedAt,
						outcome
					})
				} catch {
					/* A telemetry hook cannot change tool execution. */
				}
			}
			const fail = (error: unknown): never => {
				finish('error')
				if (signal?.aborted) throw error
				throw new Error(toolErrorText(error, id, options))
			}
			const requestContext = ctx?.requestContext as RequestContext | undefined
			let context: unknown
			if (requestContext) {
				if (options.context) {
					try {
						context = await options.context(requestContext)
					} catch (error) {
						fail(error)
					}
				} else {
					context = requestContext.get(contextKey)
				}
			}
			if (!context) {
				throw new Error(
					options.context
						? 'createMastraTool execution found no oRPC context through its context option'
						: `createMastraTool execution requires ${contextKey} in the Mastra request context`
				)
			}
			try {
				const result = await callProcedure(
					procedure,
					inputSchema ? input : undefined,
					context,
					'mastra',
					signal
				)
				finish('success')
				return result
			} catch (error) {
				return fail(error)
			}
		}
	})

	// The runtime schemas are untyped `ToolSchema`s; `MastraTool` is the typed surface.
	return tool as unknown as MastraTool<TProc>
}
