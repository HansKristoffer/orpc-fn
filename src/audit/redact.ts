export const DEFAULT_REDACTED_KEYS = [
	'password',
	'passwd',
	'secret',
	'token',
	'accessToken',
	'refreshToken',
	'apiKey',
	'authorization',
	'cookie',
	'setCookie',
	'ssn',
	'creditCard',
	'cardNumber',
	'cvv',
	'privateKey',
	'clientSecret'
] as const

export type RedactOptions = {
	/** Keys to mask (case/separator normalized). Default: `DEFAULT_REDACTED_KEYS`. */
	denyKeys?: readonly string[]
	/** Extra keys added on top of `denyKeys`. */
	extraDenyKeys?: readonly string[]
	/** When provided, only these top-level/dotted paths are kept; everything else is stripped. */
	allowPaths?: readonly string[]
	/** Replacement marker. Default: `'[REDACTED]'`. */
	replacement?: string
	/** Max recursion depth before replacing with `'[MAX_DEPTH]'`. Default: 12. */
	maxDepth?: number
	/** Custom value redactor returning replacement or undefined to keep default handling. */
	custom?: (key: string, value: unknown, path: string) => unknown
}

const DEFAULT_REPLACEMENT = '[REDACTED]'
const DEFAULT_MAX_DEPTH = 12
const MAX_DEPTH_MARKER = '[MAX_DEPTH]'
const CIRCULAR_MARKER = '[CIRCULAR]'

/** Normalize key names so `access_token`, `access-token`, and `accessToken` all match. */
export function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[_-]/g, '')
}

export function isPlainObject(
	value: unknown
): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function buildDenySet(options: RedactOptions): ReadonlySet<string> {
	const base = options.denyKeys ?? DEFAULT_REDACTED_KEYS
	const set = new Set<string>()
	for (const key of base) set.add(normalizeKey(key))
	if (options.extraDenyKeys) {
		for (const key of options.extraDenyKeys) set.add(normalizeKey(key))
	}
	return set
}

function matchesAllowPath(
	path: string,
	allowPaths: readonly string[]
): 'exact' | 'ancestor' | 'descendant' | 'none' {
	let ancestor = false
	for (const allowed of allowPaths) {
		if (path === allowed) return 'exact'
		if (path.startsWith(`${allowed}.`)) return 'descendant'
		if (allowed.startsWith(`${path}.`)) ancestor = true
	}
	return ancestor ? 'ancestor' : 'none'
}

export function createRedactor(
	options: RedactOptions = {}
): (value: unknown) => unknown {
	const denySet = buildDenySet(options)
	const allowPaths = options.allowPaths
	const replacement = options.replacement ?? DEFAULT_REPLACEMENT
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
	const custom = options.custom
	if (!Number.isInteger(maxDepth) || maxDepth < 0) {
		throw new RangeError(
			'orpc-fn: redact maxDepth must be a nonnegative integer'
		)
	}

	const walk = (
		value: unknown,
		depth: number,
		path: string,
		key: string,
		ancestors: WeakSet<object>
	): unknown => {
		if (key && custom) {
			const customResult = custom(key, value, path)
			if (customResult !== undefined) return customResult
		}
		if (key && denySet.has(normalizeKey(key))) {
			return replacement
		}
		if (value === null || typeof value !== 'object') return value
		if (value instanceof Date) return new Date(value.getTime())
		if (value instanceof RegExp) return new RegExp(value.source, value.flags)
		if (value instanceof Uint8Array) return value
		if (ancestors.has(value)) return CIRCULAR_MARKER
		if (depth >= maxDepth) return MAX_DEPTH_MARKER

		ancestors.add(value)
		try {
			if (Array.isArray(value)) {
				return value.map((item, index) =>
					walk(
						item,
						depth + 1,
						path ? `${path}.${index}` : String(index),
						'',
						ancestors
					)
				)
			}
			if (value instanceof Map) {
				const out: Record<string, unknown> = {}
				for (const [entryKey, entryVal] of value.entries()) {
					const k = String(entryKey)
					const nextPath = path ? `${path}.${k}` : k
					if (allowPaths) {
						const match = matchesAllowPath(nextPath, allowPaths)
						if (match === 'none') continue
					}
					out[k] = walk(entryVal, depth + 1, nextPath, k, ancestors)
				}
				return out
			}
			if (value instanceof Set) {
				return Array.from(value, (item, index) =>
					walk(
						item,
						depth + 1,
						path ? `${path}.${index}` : String(index),
						'',
						ancestors
					)
				)
			}
			const out: Record<string, unknown> = {}
			for (const [entryKey, entryVal] of Object.entries(value)) {
				const nextPath = path ? `${path}.${entryKey}` : entryKey
				if (allowPaths) {
					const match = matchesAllowPath(nextPath, allowPaths)
					if (match === 'none') continue
				}
				out[entryKey] = walk(entryVal, depth + 1, nextPath, entryKey, ancestors)
			}
			return out
		} finally {
			ancestors.delete(value)
		}
	}

	return (value: unknown) => walk(value, 0, '', '', new WeakSet())
}

/** Recursively redact sensitive keys without mutating `value`. */
export function redact(value: unknown, options?: RedactOptions): unknown {
	return createRedactor(options)(value)
}

/** @internal Shared default redactor used when `createFn({ audit })` omits `audit.redact`. */
export const defaultRedactor = createRedactor()

/**
 * @internal Builds a path- and key-aware single-field redactor once for reuse
 * across diff entries so scalar leaf values at sensitive paths (e.g. `/password`)
 * are masked without rebuilding the deny set on every field.
 */
export function createFieldRedactor(
	options: RedactOptions = {}
): (value: unknown, key: string, dottedPath: string) => unknown {
	const denySet = buildDenySet(options)
	const replacement = options.replacement ?? DEFAULT_REPLACEMENT
	const custom = options.custom
	const { allowPaths: _ignored, ...nestedOptions } = options
	const nestedRedactor = createRedactor(nestedOptions)

	return (value: unknown, key: string, dottedPath: string): unknown => {
		if (custom) {
			const customResult = custom(key, value, dottedPath)
			if (customResult !== undefined) return customResult
		}
		if (key && denySet.has(normalizeKey(key))) return replacement
		// Check if any ancestor segment in dottedPath is a denied key (e.g. credentials.secret.value).
		if (dottedPath.includes('.')) {
			for (const segment of dottedPath.split('.')) {
				if (denySet.has(normalizeKey(segment))) return replacement
			}
		}
		if (value === null || typeof value !== 'object') return value
		return nestedRedactor(value)
	}
}

/** @internal Shared default field redactor for `runtime.ts`. */
export const defaultFieldRedactor = createFieldRedactor()

/**
 * @internal Redact a plain record (such as `metadata` or `changes.before`/`after`)
 * validating that the result remains a plain record.
 */
export function redactPlainRecord(
	record: Record<string, unknown>,
	redactor: (value: unknown) => unknown
): Record<string, unknown> {
	const redacted = redactor(record)
	if (!isPlainObject(redacted)) {
		throw new TypeError(
			'orpc-fn: audit redactor must return a plain object for metadata and state snapshots'
		)
	}
	return redacted
}
