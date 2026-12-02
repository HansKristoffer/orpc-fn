import { protectTelemetry } from './logger.js'
import {
	isAsyncIteratorObject,
	onStreamEnd,
	type StreamScope
} from './stream.js'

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
export type OnSettled = (
	span: SpanLike | undefined,
	...error: [] | [unknown]
) => void

export type Tracing = {
	/** True when an OpenTelemetry tracer is configured. */
	readonly enabled: boolean
	/**
	 * Run `fn` inside an active span: OK when it resolves, ERROR when it throws,
	 * ended either way. When `fn` resolves to a stream, the span stays open -
	 * and active for each step of the stream - until the stream ends.
	 * `onSettled` runs once at that point, before the span ends. Without
	 * OpenTelemetry `span` is undefined and `onSettled` still runs.
	 */
	inSpan<T>(
		name: string,
		kind: 'INTERNAL' | 'SERVER' | 'PRODUCER',
		fn: (span: SpanLike | undefined) => Promise<T>,
		onSettled?: OnSettled
	): Promise<T>
	/** Start a span that the caller ends with `end` (long-lived streams). */
	startSpan(
		name: string,
		kind: 'SERVER',
		attributes: Record<string, AttributeValue>
	): SpanLike | undefined
	/** Set OK, or ERROR with `error`, and end the span. */
	end(span: SpanLike | undefined, error?: unknown): void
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

const NOOP_TRACING: Tracing = {
	enabled: false,
	async inSpan(_name, _kind, fn, onSettled) {
		if (!onSettled) return fn(undefined)
		let result: Awaited<ReturnType<typeof fn>>
		try {
			result = await fn(undefined)
		} catch (error) {
			try {
				onSettled(undefined, error)
			} catch {
				/* Telemetry callbacks cannot replace the original result. */
			}
			throw error
		}
		if (isAsyncIteratorObject(result)) {
			return onStreamEnd(result, (...error) => {
				try {
					onSettled(undefined, ...error)
				} catch {
					/* Telemetry callbacks cannot replace the original result. */
				}
			}) as typeof result
		}
		try {
			onSettled(undefined)
		} catch {
			/* Telemetry callbacks cannot replace the original result. */
		}
		return result
	},
	startSpan: () => undefined,
	end() {}
}

export function createTracing(
	otel: OtelApiLike | undefined,
	/**
	 * Errors the caller drives (4xx, aborts). Their span keeps an unset status
	 * and no exception event, as OpenTelemetry asks of server spans, so the
	 * caller's text stays out of the trace; `fn.error_code` still names them.
	 */
	isExpectedError: (error: unknown) => boolean = () => false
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
	const end: Tracing['end'] = (span, ...error) => {
		if (!span) return
		const safeSpan = protectSpan(span)
		if (error.length === 0) {
			safeSpan.setStatus({ code: otel.SpanStatusCode.OK })
		} else {
			const code = errorCodeOf(error[0])
			if (code !== undefined) safeSpan.setAttribute('fn.error_code', code)
			let expected = false
			try {
				expected = isExpectedError(error[0])
			} catch {
				/* A failing classifier treats the error as unexpected. */
			}
			if (!expected) {
				safeSpan.setStatus({
					code: otel.SpanStatusCode.ERROR,
					message: errorMessageOf(error[0])
				})
				if (error[0] instanceof Error) safeSpan.recordException(error[0])
			}
		}
		safeSpan.end()
	}

	const settle = (
		onSettled: OnSettled | undefined,
		span: SpanLike | undefined,
		...error: [] | [unknown]
	) => {
		if (onSettled) {
			try {
				onSettled(span, ...error)
			} catch {
				/* Telemetry callbacks cannot replace the original result. */
			}
		}
		end(span, ...error)
	}

	return {
		enabled: true,
		inSpan(name, kind, fn, onSettled) {
			const run = async (
				rawSpan: SpanLike | undefined,
				active?: unknown,
				hasActive = false
			): Promise<Awaited<ReturnType<typeof fn>>> => {
				const span = rawSpan ? protectSpan(rawSpan) : undefined
				let result: Awaited<ReturnType<typeof fn>>
				try {
					result = await fn(span)
				} catch (error) {
					settle(onSettled, span, error)
					throw error
				}
				if (isAsyncIteratorObject(result)) {
					const scope = hasActive ? makeStreamScope(otel, active) : undefined
					return onStreamEnd(
						result,
						(...error) => settle(onSettled, span, ...error),
						scope
					) as typeof result
				}
				settle(onSettled, span)
				return result
			}

			let started: Promise<Awaited<ReturnType<typeof fn>>> | undefined
			try {
				return activeTracer.startActiveSpan(
					name,
					{ kind: otel.SpanKind[kind] },
					(span) => {
						let active: unknown
						let hasActive = false
						try {
							active = otel.context.active()
							hasActive = true
						} catch {
							/* Fall back to the span without scope restoration. */
						}
						started = run(span, active, hasActive)
						return started
					}
				)
			} catch {
				return started ?? run(undefined)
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
