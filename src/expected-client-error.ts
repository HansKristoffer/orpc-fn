import { ORPCError } from '@orpc/server'
import { COMMON_ERROR_STATUSES } from './compatibility.js'

// ponytail: one set per package copy; apps with two installed copies of
// orpc-fn must still pass isExpectedError to mountOrpc and the tool adapters.
const classifiedExpected = new WeakSet<object>()
const classifiedAborted = new WeakSet<object>()

function ownStatus(
	map: Record<string, number> | undefined,
	code: string
): number | undefined {
	return map && Object.hasOwn(map, code) ? map[code] : undefined
}

function statusOf(code: string, statusMap?: Record<string, number>): number {
	return (
		ownStatus(statusMap, code) ?? ownStatus(COMMON_ERROR_STATUSES, code) ?? 400
	)
}

/**
 * The HTTP status a handler answers `error` with: oRPC 2 errors carry no
 * status, so it is the code's entry in `errorStatusMap` (the one given to
 * `mountOrpc`), else oRPC's common map, else 400. Any other thrown value
 * answers as `INTERNAL_SERVER_ERROR` (500), as oRPC does.
 *
 * ```ts
 * errorResponseBodyEncoder: (error) => ({ ...error.toJSON(), status: errorStatusOf(error, statusMap) })
 * ```
 */
export function errorStatusOf(
	error: unknown,
	errorStatusMap?: Record<string, number>
): number {
	return statusOf(
		error instanceof ORPCError ? error.code : 'INTERNAL_SERVER_ERROR',
		errorStatusMap
	)
}

/**
 * An expected client failure: an `ORPCError` oRPC answers with a 4xx (validation,
 * auth, not-found) or an `AbortError` (the client closed the connection, e.g.
 * a browser leaving a live stream). These are normal outcomes the caller
 * drives, not server defects, so they must not be logged at `error` severity
 * or reported to error tracking. Only 5xx and unknown failures are defects.
 *
 * It is also true for any error a `createFn({ isExpectedError })` classified
 * as expected when a route threw it, so `mountOrpc` and the tool adapters
 * follow the factory's rule without being told it again.
 *
 * This is the default `isExpectedError`; extend it with `createFn({ isExpectedError })`.
 */
export function isExpectedClientError(error: unknown): boolean {
	return isExpectedWithStatusMap(error)
}

/** @internal `isExpectedClientError` under an adapter's `errorStatusMap`. */
export function isExpectedWithStatusMap(
	error: unknown,
	statusMap?: Record<string, number>,
	signal?: AbortSignal
): boolean {
	if (error instanceof ORPCError && statusOf(error.code, statusMap) < 500)
		return true
	if (
		typeof error === 'object' &&
		error !== null &&
		classifiedExpected.has(error)
	)
		return true
	return isAbortError(error, signal)
}

/** @internal Remembers that the factory's `isExpectedError` accepted `error`. */
export function markExpected(error: unknown): void {
	if (typeof error === 'object' && error !== null) classifiedExpected.add(error)
}

/** @internal Remembers that a `fn()` invocation classified `error` as aborted. */
export function markAborted(error: unknown): void {
	if (typeof error === 'object' && error !== null) classifiedAborted.add(error)
}

/**
 * @internal `custom`, falling back to `fallback` when it is absent or throws;
 * never throws, since logging and error reports call it while a call settles.
 */
export function classifyExpected(
	custom: ((error: unknown) => boolean) | undefined,
	fallback: (error: unknown) => boolean
): (error: unknown) => boolean {
	return (error) => {
		if (custom)
			try {
				return custom(error)
			} catch {
				// A broken rule still classifies by the default.
			}
		try {
			return fallback(error)
		} catch {
			return false
		}
	}
}

/**
 * True when `error` represents cancellation: an `AbortError`, an error a
 * `fn()` invocation previously classified as aborted, or (when `signal` is
 * aborted) `signal.reason` itself. `ORPCError` and `TimeoutError` are excluded
 * so explicit RPC errors and timeouts keep their own classification.
 * Never throws.
 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	try {
		if (error instanceof ORPCError) return false
		if (typeof error === 'object' && error !== null) {
			const name = (error as { name?: unknown }).name
			if (name === 'AbortError') return true
			if (name === 'TimeoutError') return false
			if (classifiedAborted.has(error)) return true
		}
		return Boolean(signal?.aborted && Object.is(error, signal.reason))
	} catch {
		return false
	}
}
