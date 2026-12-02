import { createHmac } from 'node:crypto'

/**
 * Synchronous keyed HMAC-SHA256 hex digest for correlating sensitive values
 * (session IDs, API token identifiers) in audit logs without storing raw secrets.
 * Uses `node:crypto` (Node >= 20, Bun, Deno, Workers with `nodejs_compat`).
 */
export function hashSensitiveValue(value: string, secret: string): string {
	if (typeof secret !== 'string' || !secret) {
		throw new TypeError(
			'orpc-fn: hashSensitiveValue requires a non-empty secret'
		)
	}
	return createHmac('sha256', secret).update(value).digest('hex')
}
