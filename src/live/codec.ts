import type { RPCJsonSerializationMeta } from '@orpc/client'
import {
	EMPTY_META,
	type LegacyMeta,
	normalizeMeta,
	rpcJson,
	toLegacyMeta
} from '../rpc-json.js'

const MARKER = 'orpc-fn'
// Random per-process prefix + monotonic sequence gives globally unique message
// IDs across pods with no per-publish CSPRNG syscall and shorter wire frames.
const ID_PREFIX = `${crypto.randomUUID().slice(0, 13)}-`
let nextMessageSeq = 0
const nextMessageId = () => `${ID_PREFIX}${++nextMessageSeq}`

const FALLBACK = Symbol('orpc-fn.codecFallback')
const walkPath: (string | number)[] = []
// Never mutated: the first `Date` replaces it with a fresh list.
const NO_DATES: LegacyMeta[] = []
let walkMeta = NO_DATES

/**
 * Single-pass serializer for plain JSON values and valid `Date`s (zero object
 * cloning on plain payloads, one pass for `Date`s). Returns `FALLBACK` when
 * encountering types handled by `rpcJson.serializeJson` (`BigInt`, `Map`,
 * `Set`, `URL`, `RegExp`, `undefined`, non-finite numbers, invalid `Date`,
 * `toJSON`, files/blobs, or deep/cyclic graphs).
 */
function serializeFast(value: unknown, depth: number): unknown {
	if (depth > 32) return FALLBACK
	if (value === null) return null
	const type = typeof value
	if (type === 'string' || type === 'boolean') return value
	if (type === 'number') return Number.isFinite(value) ? value : FALLBACK
	if (type !== 'object') return FALLBACK
	if (Array.isArray(value)) {
		let cloned: unknown[] | undefined
		for (let i = 0; i < value.length; i++) {
			if (!(i in value)) return FALLBACK
			walkPath.push(i)
			const item = value[i]
			const serialized = serializeFast(item, depth + 1)
			walkPath.pop()
			if (serialized === FALLBACK) return FALLBACK
			if (serialized !== item) {
				cloned ??= value.slice()
				cloned[i] = serialized
			}
		}
		return cloned ?? value
	}
	const ctor = (value as { constructor?: unknown }).constructor
	if (ctor === Date) {
		if (Number.isNaN((value as Date).getTime())) return FALLBACK
		const entry: LegacyMeta = [1]
		for (let i = 0; i < walkPath.length; i++) entry.push(walkPath[i]!)
		if (walkMeta === NO_DATES) walkMeta = [entry]
		else walkMeta.push(entry)
		return (value as Date).toISOString()
	}
	if (ctor !== Object) {
		if (ctor !== undefined) return FALLBACK
		const proto = Object.getPrototypeOf(value)
		if (proto !== null && Object.getPrototypeOf(proto) !== null) return FALLBACK
	}
	const record = value as Record<string, unknown>
	if (record.toJSON !== undefined && typeof record.toJSON === 'function')
		return FALLBACK
	let cloned: Record<string, unknown> | undefined
	for (const key in record) {
		if (!Object.hasOwn(record, key)) continue
		const prop = record[key]
		if (prop === undefined) continue
		walkPath.push(key)
		const serialized = serializeFast(prop, depth + 1)
		walkPath.pop()
		if (serialized === FALLBACK) return FALLBACK
		if (serialized !== prop) {
			cloned ??= { ...record }
			cloned[key] = serialized
		}
	}
	return cloned ?? value
}

/**
 * Runs `serializeFast` from the root. Unless it returns `FALLBACK`, `walkMeta`
 * then holds the value's `Date` entries until the next call.
 */
function serializeRoot(value: unknown): unknown {
	walkPath.length = 0
	walkMeta = NO_DATES
	return serializeFast(value, 0)
}

/**
 * Wire format for pub/sub payloads: oRPC's own JSON serializer, so values
 * plain JSON loses (`Date`, `Map`, `Set`, `BigInt`, `URL`, `undefined`) arrive
 * intact. Payloads without the envelope are read as plain JSON, so a
 * publisher on the old format keeps working during a rolling deploy.
 *
 * Envelope version 2 holds oRPC 1's numeric type tags, which every orpc-fn
 * version reads, so instances on either oRPC major share a broker and each
 * other's backlogs. Only a type oRPC 1 lacked (`Infinity`) needs version 3,
 * with oRPC 2's named tags.
 */
export function encodePayload(
	value: unknown,
	id: string = nextMessageId()
): string {
	const fast = serializeRoot(value)
	if (fast !== FALLBACK) {
		return JSON.stringify({
			[MARKER]: 2,
			id,
			json: fast,
			meta: walkMeta
		})
	}
	const { json, meta = EMPTY_META, maps, blobs } = rpcJson.serializeJson(value)
	if (maps?.length || blobs?.length)
		throw new TypeError('orpc-fn: pub/sub events cannot contain files or blobs')
	const legacy = toLegacyMeta(meta)
	return JSON.stringify(
		legacy
			? { [MARKER]: 2, id, json, meta: legacy }
			: { [MARKER]: 3, id, json, meta }
	)
}

/** A comparable serialization of a snapshot; undefined when it holds files. */
export function snapshotKey(value: unknown): string | undefined {
	const fast = serializeRoot(value)
	if (fast !== FALLBACK) return JSON.stringify([fast, walkMeta])
	const serialized = rpcJson.serializeJson(value)
	if (serialized.maps?.length || serialized.blobs?.length) return undefined
	return JSON.stringify([serialized.json, serialized.meta ?? EMPTY_META])
}

/** IDs distinguish replay/live overlap; legacy payloads remain readable. */
export function decodeMessage(payload: string): {
	id: string | undefined
	value: unknown
} {
	const parsed: unknown = JSON.parse(payload)
	if (typeof parsed !== 'object' || parsed === null)
		return { id: undefined, value: parsed }
	const envelope = parsed as Record<string, unknown>
	const version = Number(envelope[MARKER])
	if (version !== 1 && version !== 2 && version !== 3)
		return { id: undefined, value: parsed }
	const id =
		version !== 1 && typeof envelope.id === 'string' ? envelope.id : undefined
	const rawMeta = envelope.meta
	if (!Array.isArray(rawMeta) || rawMeta.length === 0) {
		return { id, value: envelope.json }
	}
	return {
		id,
		value: rpcJson.deserializeJson({
			json: envelope.json,
			meta:
				version === 3
					? (rawMeta as RPCJsonSerializationMeta[])
					: normalizeMeta(rawMeta)
		})
	}
}
