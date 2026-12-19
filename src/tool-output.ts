import type { AnySchema, InferSchemaInput } from '@orpc/contract'
import type { MaybePromise, ProcedureOutput } from './types.js'

/** Select fields from a parsed procedure result and validate them before a tool sees them. */
export type ToolProjection<TProc, TSchema extends AnySchema> = {
	outputSchema: TSchema
	projectOutput: (
		value: ProcedureOutput<TProc>
	) => MaybePromise<InferSchemaInput<NoInfer<TSchema>>>
}

export type PreparedProjection = {
	outputSchema: AnySchema
	project: (value: unknown) => Promise<unknown>
}

/** Bind the original procedure type before erasing it for a heterogeneous tool list. */
export function prepareProjection<TProc, TSchema extends AnySchema>({
	outputSchema,
	projectOutput
}: ToolProjection<TProc, TSchema>): PreparedProjection {
	if (
		typeof projectOutput !== 'function' ||
		typeof outputSchema?.['~standard']?.validate !== 'function'
	)
		throw new TypeError(
			'orpc-fn: projectOutput requires a matching outputSchema and vice versa'
		)
	return {
		outputSchema,
		async project(value) {
			try {
				const projected = await projectOutput(value as ProcedureOutput<TProc>)
				const result = await outputSchema['~standard'].validate(projected)
				if (result.issues)
					throw new Error('Invalid projected output', { cause: result.issues })
				return result.value
			} catch (cause) {
				// A projector can throw an expected domain error with private text.
				throw new Error('Tool output projection failed', { cause })
			}
		}
	}
}
