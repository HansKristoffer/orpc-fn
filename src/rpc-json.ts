import { RPCJsonSerializer, type RPCJsonSerializationMeta } from '@orpc/client'

/**
 * oRPC 1 tagged serialized types with numbers, oRPC 2 with names. Data written
 * under oRPC 1 (pub/sub backlogs, persisted query caches) is still read, and
 * pub/sub keeps writing numbers where it can (see `live/codec.ts`).
 */
const LEGACY_CODES: Record<string, number> = {
	bigint: 0,
	date: 1,
	nan: 2,
	undefined: 3,
	url: 4,
	regexp: 5,
	set: 6,
	map: 7
}
const LEGACY_TYPES: Record<number, string> = {
	0: 'bigint',
	1: 'date',
	2: 'nan',
	3: 'undefined',
	4: 'url',
	5: 'regexp',
	6: 'set',
	7: 'map'
}

export type LegacyMeta = [code: number, ...path: (string | number)[]]

/**
 * oRPC's JSON serializer, plus RegExp, which oRPC 2 dropped: values written
 * under oRPC 1 keep it, as `/source/flags`.
 */
export const rpcJson = new RPCJsonSerializer({
	handlers: {
		regexp: {
			condition: (value) => value instanceof RegExp,
			serialize: (value: RegExp) => value.toString(),
			deserialize: (serialized) => {
				if (typeof serialized !== 'string')
					throw new TypeError(
						'Invalid RPC serialized data: type "regexp" expects a string.'
					)
				const match = /^\/(.*)\/([a-z]*)$/s.exec(serialized)
				if (!match)
					throw new TypeError(
						'Invalid RPC serialized data: type "regexp" expects "/pattern/flags".'
					)
				return new RegExp(match[1] ?? '', match[2])
			},
			isTerminal: true
		}
	}
})

export const EMPTY_META: readonly RPCJsonSerializationMeta[] = []

/** The same meta in oRPC 1's numbers, or undefined when a type has none. */
export function toLegacyMeta(
	meta: readonly RPCJsonSerializationMeta[]
): LegacyMeta[] | undefined {
	if (meta.length === 0) return []
	const legacy: LegacyMeta[] = new Array(meta.length)
	for (let i = 0; i < meta.length; i++) {
		const entry = meta[i]!
		const code = LEGACY_CODES[entry[0]]
		if (code === undefined) return undefined
		const converted = entry.slice() as unknown as LegacyMeta
		converted[0] = code
		legacy[i] = converted
	}
	return legacy
}

/** Reads meta written by either oRPC version. */
export function normalizeMeta(meta: unknown): RPCJsonSerializationMeta[] {
	if (!Array.isArray(meta) || meta.length === 0) return []
	const out: RPCJsonSerializationMeta[] = new Array(meta.length)
	for (let i = 0; i < meta.length; i++) {
		const entry = meta[i] as [unknown, ...(string | number)[]]
		const type = entry[0]
		const normalized = entry.slice() as unknown as RPCJsonSerializationMeta
		normalized[0] =
			typeof type === 'number'
				? (LEGACY_TYPES[type] ?? String(type))
				: String(type)
		out[i] = normalized
	}
	return out
}
