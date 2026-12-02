import type { AuditEvent, AuditSinkObject } from './types.js'

export type ExtractClientIpOptions = {
	/** Never trust forwarded headers unless explicitly enabled. Default: `false`. */
	trustProxy?: boolean
	/** Number of trusted proxy hops from the right of `x-forwarded-for`. Default: 1. */
	trustedProxyHops?: number
	/** Socket peer address fallback (used whenever `trustProxy` is false). */
	remoteAddress?: string
}

/**
 * Extracts a client IP address safely. Ignores `x-forwarded-for` and `x-real-ip`
 * unless `trustProxy: true` is explicitly set; when trusted, selects the client
 * IP counting `trustedProxyHops` (default 1) from the right of `x-forwarded-for`
 * so client-prepended spoofed addresses cannot win.
 */
export function extractClientIp(
	headers: Headers | undefined,
	options: ExtractClientIpOptions = {}
): string | undefined {
	const fallback = options.remoteAddress?.trim() || undefined
	if (!options.trustProxy || !headers) return fallback

	const hops = options.trustedProxyHops ?? 1
	if (!Number.isInteger(hops) || hops < 1) {
		throw new RangeError(
			'orpc-fn: extractClientIp trustedProxyHops must be a positive integer'
		)
	}

	const forwarded = headers.get('x-forwarded-for')
	if (forwarded) {
		const parts = forwarded
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean)
		if (parts.length > 0) {
			const idx = Math.max(0, parts.length - hops)
			return parts[idx]
		}
	}

	const realIp = headers.get('x-real-ip')?.trim()
	if (realIp) return realIp
	return fallback
}

export type MemoryAuditSink<
	TMeta extends Record<string, unknown> = Record<string, unknown>
> = AuditSinkObject<TMeta> & {
	readonly events: readonly AuditEvent<TMeta>[]
	clear: () => void
}

/** In-memory audit sink for unit and integration tests. */
export function createMemoryAuditSink<
	TMeta extends Record<string, unknown> = Record<string, unknown>
>(): MemoryAuditSink<TMeta> {
	const buffer: AuditEvent<TMeta>[] = []
	return {
		get events() {
			return buffer
		},
		write(events) {
			buffer.push(...events)
		},
		clear() {
			buffer.length = 0
		}
	}
}
