import type { AuditChannel, AuditRawRequest } from './types.js'

/** Internal bridge symbol carrying entry adapter channel & request metadata. */
export const AUDIT_CALL_META = Symbol('orpc-fn.auditCallMeta')

export type AuditCallMeta = {
	channel: AuditChannel
	/** Lazily allocated once per HTTP request when an audited procedure reads it (shared across batches). */
	getCorrelationId?: () => string
	request?: AuditRawRequest
}

const auditEnabledProcedures = new WeakSet<object>()

/** @internal Marks a procedure whose factory configured `createFn({ audit })`. */
export function markAuditEnabled(procedure: object): void {
	auditEnabledProcedures.add(procedure)
}

/** @internal Whether a procedure's factory configured `createFn({ audit })`. */
export function isAuditEnabled(procedure: object): boolean {
	return auditEnabledProcedures.has(procedure)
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
