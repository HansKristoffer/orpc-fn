import { protectTelemetry } from './logger.js'
import {
	isAsyncIteratorObject,
	onStreamEnd,
	type StreamScope
} from './stream.js'
import type { FnOutcome } from './types.js'

/** Attribute values accepted by OpenTelemetry spans. */
export type AttributeValue = string | number | boolean

/** The part of an OpenTelemetry `Span` this package uses. */
export interface SpanLike {
	setAttribute(key: string, value: AttributeValue): unknown
	setStatus(status: { code: number; message?: string }): unknown
	recordException(exception: Error): unknown
	end(): unknown
	/** Optional: used by audit logging to record active `traceId` and `spanId`. */
	spanContext?(): { traceId: string; spanId: string }
}

type SpanOptionsLike = {
	kind?: number
	attributes?: Record<string, AttributeValue>
}

interface TracerLike<TSpan> {
	startActiveSpan<F extends (span: TSpan) => unknown>(
		name: string,
		options: SpanOptionsLike,
		fn: F
	): ReturnType<F>
	startSpan(name: string, options?: SpanOptionsLike): TSpan
}

/**
 * The part of `@opentelemetry/api` this package uses. Pass the module itself:
 * `import * as otel from '@opentelemetry/api'` then `createFn({ otel })`.
 * Without it no spans are created and handlers receive `span: undefined`.
 */
export interface OtelApiLike<TSpan extends SpanLike = SpanLike> {
	trace: { getTracer(name: string): TracerLike<TSpan> }
	SpanStatusCode: { OK: number; ERROR: number }
	SpanKind: {
		INTERNAL: number
		SERVER: number
		PRODUCER: number
	}
	/** Restores a span's context for each step of a stream it returned. */
	context: {
		active(): unknown
		with<T>(context: never, fn: () => T): T
	}
}

/** The span type of an OpenTelemetry API, or `SpanLike` when absent. */
export type SpanOf<TOtel> =
	TOtel extends OtelApiLike<infer TSpan> ? TSpan : SpanLike

/** Called once when a span's work is done, before the span ends. */
type OnSettled = (span: SpanLike | undefined, ...error: [] | [unknown]) => void

type SignalSource = AbortSignal | ((error: unknown) => AbortSignal | undefined)

function resolveSignal(
	source: SignalSource | undefined,
	error: unknown
): AbortSignal | undefined {
	return typeof source === 'function' ? source(error) : source
}

export type Tracing = {
	/** True when an OpenTelemetry tracer is configured. */
	readonly enabled: boolean
	/**
	 * Run `fn` inside an active span: OK when it resolves, ERROR on defects,
	 * unset on expected errors and aborts, ended either way. When `fn` resolves
	 * to a stream, the span stays open - and active for each step of the stream -
	 * until the stream ends. `onSettled` runs once at that point, before the span
	 * ends. Without OpenTelemetry `span` is undefined and `onSettled` still runs.
	 */
	inSpan<T>(
		name: string,
		kind: 'INTERNAL' | 'SERVER' | 'PRODUCER',
		fn: (span: SpanLike | undefined) => Promise<T>,
		onSettled?: OnSettled,
		signal?: SignalSource
	): Promise<T>
	/** Start a span that the caller ends with `end` (long-lived streams). */
	startSpan(
		name: string,
		kind: 'SERVER',
		attributes: Record<string, AttributeValue>
	): SpanLike | undefined
	/** Set OK, or ERROR for defects (unset for expected errors and aborts), and end the span. */
	end(
		span: SpanLike | undefined,
		error?: unknown,
		options?: { signal?: AbortSignal | undefined }
	): void
}

function makeStreamScope(otel: OtelApiLike, active: unknown): StreamScope {
	return (step) => {
		let completed: { value: ReturnType<typeof step> } | undefined
		let failed: { error: unknown } | undefined
		try {
			return otel.context.with(active as never, () => {
				try {
					const value = step()
					completed = { value }
					return value
				} catch (error) {
					failed = { error }
					throw error
				}
			})
		} catch {
			if (completed) return completed.value
			if (failed) throw failed.error
			return step()
		}
	}
}

/**
 * Awaits `fn`, then runs `onSettled` and `end` once: right away, or when the
 * stream it resolved to ends (each step inside `scope`).
 */
async function runInSpan<T>(
	fn: (span: SpanLike | undefined) => Promise<T>,
	span: SpanLike | undefined,
	onSettled: OnSettled | undefined,
	end: Tracing['end'],
	scope?: StreamScope,
	signal?: SignalSource
): Promise<T> {
	const settle = (...error: [] | [unknown]) => {
		if (onSettled) {
			try {
				onSettled(span, ...error)
			} catch {
				/* Telemetry callbacks cannot replace the original result. */
			}
		}
		if (error.length === 0) {
			end(span)
		} else {
			const resolvedSignal = resolveSignal(signal, error[0])
			if (resolvedSignal !== undefined) {
				end(span, error[0], { signal: resolvedSignal })
			} else {
				end(span, error[0])
			}
		}
	}
	let result: T
	try {
		result = await fn(span)
	} catch (error) {
		settle(error)
		throw error
	}
	if (isAsyncIteratorObject(result)) {
		return onStreamEnd(result, settle, scope) as T
	}
	settle()
	return result
}

export const NOOP_TRACING: Tracing = {
	enabled: false,
	async inSpan(_name, _kind, fn, onSettled) {
		if (!onSettled) return fn(undefined)
		return runInSpan(fn, undefined, onSettled, NOOP_TRACING.end)
	},
	startSpan: () => undefined,
	end() {}
}

export function createTracing(
	otel: OtelApiLike | undefined,
	/**
	 * Classifies an error as `'expected'`, `'aborted'`, or `'defect'`.
	 * Expected errors and aborts keep an unset span status and no exception
	 * event, as OpenTelemetry asks of server spans, so caller text stays out of
	 * the trace; aborts set `fn.aborted = true`. Must not throw.
	 */
	classifyError: (
		error: unknown,
		signal?: AbortSignal
	) => Exclude<FnOutcome, 'success'>,
	includeErrorMessages = true
): Tracing {
	if (!otel) return NOOP_TRACING
	let tracer: TracerLike<SpanLike> | undefined
	try {
		tracer = otel.trace.getTracer('orpc-fn')
	} catch {
		/* Missing telemetry cannot prevent execution. */
	}
	if (!tracer) return NOOP_TRACING

	const activeTracer = tracer
	const end: Tracing['end'] = (span, ...args) => {
		if (!span) return
		const safeSpan = protectSpan(span)
		if (args.length === 0) {
			safeSpan.setStatus({ code: otel.SpanStatusCode.OK })
		} else {
			const error = args[0]
			const signal = args[1]?.signal
			const code = errorCodeOf(error)
			if (code !== undefined) safeSpan.setAttribute('fn.error_code', code)
			const outcome = classifyError(error, signal)
			if (outcome === 'aborted') {
				safeSpan.setAttribute('fn.aborted', true)
			} else if (outcome === 'defect') {
				safeSpan.setStatus({
					code: otel.SpanStatusCode.ERROR,
					...(includeErrorMessages ? { message: errorMessageOf(error) } : {})
				})
				if (includeErrorMessages && error instanceof Error)
					safeSpan.recordException(error)
			}
		}
		safeSpan.end()
	}

	return {
		enabled: true,
		inSpan(name, kind, fn, onSettled, signal) {
			let started: ReturnType<typeof fn> | undefined
			try {
				return activeTracer.startActiveSpan(
					name,
					{ kind: otel.SpanKind[kind] },
					(span) => {
						let scope: StreamScope | undefined
						try {
							scope = makeStreamScope(otel, otel.context.active())
						} catch {
							/* Fall back to the span without scope restoration. */
						}
						started = runInSpan(
							fn,
							span ? protectSpan(span) : undefined,
							onSettled,
							end,
							scope,
							signal
						)
						return started
					}
				)
			} catch {
				return (
					started ?? runInSpan(fn, undefined, onSettled, end, undefined, signal)
				)
			}
		},
		startSpan(name, kind, attributes) {
			try {
				return protectSpan(
					activeTracer.startSpan(name, {
						kind: otel.SpanKind[kind],
						attributes
					})
				)
			} catch {
				return undefined
			}
		},
		end
	}
}

export function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/** An error's string `code` (`ORPCError`'s `NOT_FOUND`, Node's `ECONNRESET`). */
export function errorCodeOf(error: unknown): string | undefined {
	const code =
		typeof error === 'object' && error !== null
			? (error as { code?: unknown }).code
			: undefined
	return typeof code === 'string' ? code : undefined
}

/**
 * Error fields for a log line, named like the `fn.completed` ones. Without
 * `message`, the error's text (written for the caller) is left out.
 */
export function errorAttributes(error: unknown, message = true) {
	const code = errorCodeOf(error)
	return {
		error_type: error instanceof Error ? error.name : typeof error,
		...(code === undefined ? {} : { error_code: code }),
		...(message ? { error_message: errorMessageOf(error) } : {})
	}
}

const SPAN_METHODS = new Set<PropertyKey>([
	'setAttribute',
	'setStatus',
	'recordException',
	'end'
])
const protectedSpans = new WeakMap<object, object>()

function protectSpan<T extends SpanLike>(span: T): T {
	return protectTelemetry(span, SPAN_METHODS, protectedSpans)
}
