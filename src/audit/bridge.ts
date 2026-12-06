import { readStoredFnMeta } from '../compatibility.js'
import type { AuditChannel, AuditRawRequest } from './types.js'

/** Internal bridge symbol carrying entry adapter channel & request metadata. */
export const AUDIT_CALL_META = Symbol('orpc-fn.auditCallMeta')

export type AuditCallMeta = {
	channel: AuditChannel
	/** Lazily allocated once per HTTP request when an audited procedure reads it (shared across batches). */
	getCorrelationId?: () => string
	request?: AuditRawRequest
}

/**
 * @internal Whether a procedure's factory configured `createFn({ audit })`.
 * Read from the route's stored meta, which survives routers oRPC rebuilds.
 */
export function isAuditEnabled(procedure: object): boolean {
	return (
		(readStoredFnMeta(procedure) as { auditEnabled?: true } | undefined)
			?.auditEnabled === true
	)
}

/**
 * @internal Attaches adapter channel metadata to `context` without mutating it,
 * returning `context` untouched when the procedure's factory did not enable audit.
 */
export function withAuditChannel<TContext>(
	procedure: object,
	context: TContext,
	channel: AuditChannel
): TContext {
	if (
		!isAuditEnabled(procedure) ||
		typeof context !== 'object' ||
		context === null
	) {
		return context
	}
	return Object.assign({}, context, {
		[AUDIT_CALL_META]: { channel } satisfies AuditCallMeta
	})
}
