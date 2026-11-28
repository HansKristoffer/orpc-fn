import type { ZodType } from 'zod/v4'
import { isPromiseLike } from '../stream.js'

/** Internal control message: live queries reload after loss; raw streams fail. */
export const LIVE_GAP = Symbol('orpc-fn.liveGap')

type ZodRunResult = { value: unknown; issues: readonly unknown[] }
type ZodInternal = {
	run?: (
		payload: { value: unknown; issues: unknown[] },
		ctx: { async: boolean }
	) => ZodRunResult | Promise<ZodRunResult>
}

/**
 * Parses a Zod 4 schema synchronously when it has no async checks or
 * transforms (avoiding Promise/microtask overhead per event), while executing
 * async schemas in a single pass with no retry.
 */
export function createZodParser(
	schema: ZodType
): (value: unknown) => unknown | Promise<unknown> {
	const internal = (schema as unknown as { _zod?: ZodInternal })._zod
	const run = internal?.run
	if (typeof run !== 'function') {
		return (value) => schema.parseAsync(value)
	}
	let isAsync = false
	return (value) => {
		if (isAsync) return schema.parseAsync(value)
		const result = run.call(internal, { value, issues: [] }, { async: true })
		if (isPromiseLike(result)) {
			isAsync = true
			return result.then((settled) =>
				settled.issues.length === 0 ? settled.value : schema.parseAsync(value)
			)
		}
		if (result.issues.length > 0) return schema.parse(value)
		return result.value
	}
}

export function positiveInteger(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new RangeError(`orpc-fn: ${name} must be a positive safe integer`)
	return value
}

export function safely(callback: (() => unknown) | undefined): void {
	try {
		callback?.()
	} catch {
		/* Observability must not disrupt delivery. */
	}
}

/** Abort and timeout only stop waiting; callers release late transport results. */
export async function waitFor<T>(
	promise: Promise<T>,
	timeoutMs: number,
	signal: AbortSignal
): Promise<T> {
	signal.throwIfAborted()
	let timer: ReturnType<typeof setTimeout> | undefined
	let abort = () => {}
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				abort = () => reject(signal.reason)
				signal.addEventListener('abort', abort, { once: true })
				timer = setTimeout(
					() =>
						reject(new Error('orpc-fn: subscription initialization timed out')),
					timeoutMs
				)
			})
		])
	} finally {
		clearTimeout(timer)
		signal.removeEventListener('abort', abort)
	}
}
