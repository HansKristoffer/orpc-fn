import {
	createFieldRedactor,
	createRedactor,
	isPlainObject,
	type RedactOptions
} from './redact.js'
import type { AuditChanges, AuditFieldChange } from './types.js'

export type DiffChangesOptions = {
	/** Redaction applied with key/path context to diff values and snapshots. Default: `DEFAULT_REDACTED_KEYS`. */
	redact?:
		| RedactOptions
		| ((value: unknown, context: { key: string; path: string }) => unknown)
		| false
	/** Include redacted `before`/`after` snapshots alongside `diff`. Default: `false`. */
	includeSnapshots?: boolean
	/** Max object traversal depth before treating nested values as atomic. Default: 8. */
	maxDepth?: number
}

const DEFAULT_DIFF_MAX_DEPTH = 8
const CIRCULAR_MARKER = '[CIRCULAR]'

function escapePointerSegment(segment: string): string {
	return segment.replace(/~/g, '~0').replace(/\//g, '~1')
}

function deepEqual(
	a: unknown,
	b: unknown,
	depth: number,
	maxDepth: number,
	seenA: WeakSet<object>,
	seenB: WeakSet<object>
): boolean {
	if (Object.is(a, b)) return true
	if (
		a === null ||
		b === null ||
		typeof a !== 'object' ||
		typeof b !== 'object'
	) {
		return false
	}
	if (a instanceof Date && b instanceof Date) {
		return a.getTime() === b.getTime()
	}
	if (a instanceof RegExp && b instanceof RegExp) {
		return a.source === b.source && a.flags === b.flags
	}
	if (seenA.has(a) || seenB.has(b)) return false
	if (depth >= maxDepth) return false
	seenA.add(a)
	seenB.add(b)
	try {
		if (Array.isArray(a) || Array.isArray(b)) {
			if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
				return false
			}
			for (let i = 0; i < a.length; i++) {
				if (!deepEqual(a[i], b[i], depth + 1, maxDepth, seenA, seenB)) {
					return false
				}
			}
			return true
		}
		if (!isPlainObject(a) || !isPlainObject(b)) return false
		const keysA = Object.keys(a)
		const keysB = Object.keys(b)
		if (keysA.length !== keysB.length) return false
		for (const key of keysA) {
			if (!Object.hasOwn(b, key)) return false
			if (!deepEqual(a[key], b[key], depth + 1, maxDepth, seenA, seenB)) {
				return false
			}
		}
		return true
	} finally {
		seenA.delete(a)
		seenB.delete(b)
	}
}

function cloneSafe(
	value: unknown,
	depth: number,
	maxDepth: number,
	seen: WeakSet<object>
): unknown {
	if (value === null || typeof value !== 'object') return value
	if (value instanceof Date) return new Date(value.getTime())
	if (value instanceof RegExp) return new RegExp(value.source, value.flags)
	if (seen.has(value)) return CIRCULAR_MARKER
	if (depth >= maxDepth) return '[MAX_DEPTH]'
	seen.add(value)
	try {
		if (Array.isArray(value)) {
			return value.map((item) => cloneSafe(item, depth + 1, maxDepth, seen))
		}
		const out: Record<string, unknown> = {}
		for (const [key, val] of Object.entries(value)) {
			out[key] = cloneSafe(val, depth + 1, maxDepth, seen)
		}
		return out
	} finally {
		seen.delete(value)
	}
}

function cloneRecordSafe(
	record: Record<string, unknown>,
	maxDepth: number
): Record<string, unknown> {
	const seen = new WeakSet<object>([record])
	const out: Record<string, unknown> = {}
	for (const [key, val] of Object.entries(record)) {
		out[key] = cloneSafe(val, 1, maxDepth, seen)
	}
	return out
}

/**
 * Computes RFC 6901 field diffs on raw `before`/`after` FIRST (guarding circular
 * refs with `'[CIRCULAR]'` and depth with `maxDepth`) so changes to sensitive
 * fields (e.g. password rotation) are detected, then redacts each emitted value
 * with its field key and JSON Pointer path context.
 */
export function diffChanges(
	before: Record<string, unknown> | null | undefined,
	after: Record<string, unknown> | null | undefined,
	options: DiffChangesOptions = {}
): AuditChanges {
	const maxDepth = options.maxDepth ?? DEFAULT_DIFF_MAX_DEPTH
	if (!Number.isInteger(maxDepth) || maxDepth < 0) {
		throw new RangeError(
			'orpc-fn: diffChanges maxDepth must be a nonnegative integer'
		)
	}

	const redactOption = options.redact
	const fieldRedactor =
		redactOption !== false && typeof redactOption !== 'function'
			? createFieldRedactor(redactOption)
			: undefined
	const redactField = (
		value: unknown,
		key: string,
		pointerPath: string,
		dottedPath: string
	): unknown => {
		if (redactOption === false) {
			return cloneSafe(value, 0, maxDepth, new WeakSet())
		}
		if (typeof redactOption === 'function') {
			return redactOption(value, { key, path: pointerPath })
		}
		return fieldRedactor?.(value, key, dottedPath)
	}

	const diff: AuditFieldChange[] = []
	const seenBefore = new WeakSet<object>()
	const seenAfter = new WeakSet<object>()

	const compareObjects = (
		left: Record<string, unknown>,
		right: Record<string, unknown>,
		pointerPrefix: string,
		dottedPrefix: string,
		depth: number
	) => {
		const keys = new Set([...Object.keys(left), ...Object.keys(right)])
		for (const key of keys) {
			const pointer = `${pointerPrefix}/${escapePointerSegment(key)}`
			const dotted = dottedPrefix ? `${dottedPrefix}.${key}` : key
			const hasLeft = Object.hasOwn(left, key) && left[key] !== undefined
			const hasRight = Object.hasOwn(right, key) && right[key] !== undefined

			if (!hasLeft && !hasRight) continue
			if (!hasLeft && hasRight) {
				diff.push({
					path: pointer,
					op: 'add',
					after: redactField(right[key], key, pointer, dotted)
				})
				continue
			}
			if (hasLeft && !hasRight) {
				diff.push({
					path: pointer,
					op: 'remove',
					before: redactField(left[key], key, pointer, dotted)
				})
				continue
			}

			const lv = left[key]
			const rv = right[key]
			if (Object.is(lv, rv)) continue

			if (isPlainObject(lv) && isPlainObject(rv)) {
				const leftCirc = seenBefore.has(lv)
				const rightCirc = seenAfter.has(rv)
				if (leftCirc || rightCirc) {
					diff.push({
						path: pointer,
						op: 'replace',
						before: leftCirc
							? CIRCULAR_MARKER
							: redactField(lv, key, pointer, dotted),
						after: rightCirc
							? CIRCULAR_MARKER
							: redactField(rv, key, pointer, dotted)
					})
					continue
				}
				if (depth < maxDepth) {
					seenBefore.add(lv)
					seenAfter.add(rv)
					try {
						compareObjects(lv, rv, pointer, dotted, depth + 1)
					} finally {
						seenBefore.delete(lv)
						seenAfter.delete(rv)
					}
					continue
				}
			}

			if (!deepEqual(lv, rv, depth, maxDepth, new WeakSet(), new WeakSet())) {
				diff.push({
					path: pointer,
					op: 'replace',
					before: redactField(lv, key, pointer, dotted),
					after: redactField(rv, key, pointer, dotted)
				})
			}
		}
	}

	const leftRoot = before ?? {}
	const rightRoot = after ?? {}
	if (before) seenBefore.add(before)
	if (after) seenAfter.add(after)
	compareObjects(leftRoot, rightRoot, '', '', 0)

	const result: AuditChanges = { diff }
	if (options.includeSnapshots) {
		const objectRedactor =
			redactOption !== false && typeof redactOption !== 'function'
				? createRedactor(redactOption)
				: undefined
		const snapshotRedactor = (
			v: Record<string, unknown>
		): Record<string, unknown> => {
			if (redactOption === false) return cloneRecordSafe(v, maxDepth)
			if (typeof redactOption === 'function') {
				const out: Record<string, unknown> = {}
				for (const [k, val] of Object.entries(v)) {
					out[k] = redactOption(val, {
						key: k,
						path: `/${escapePointerSegment(k)}`
					})
				}
				return out
			}
			const redacted = objectRedactor?.(v)
			return isPlainObject(redacted) ? redacted : cloneRecordSafe(v, maxDepth)
		}
		if (before != null) result.before = snapshotRedactor(before)
		if (after != null) result.after = snapshotRedactor(after)
	}

	return result
}
