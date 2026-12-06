import { decodeMessage } from './codec.js'
import type { PubSubTransport, PubSubTransportStats } from './transport.js'

/** One message the memory transport carried, decoded. */
export type PublishedEvent = { channel: string; event: unknown }

const DEFAULT_MAX_LOG_SIZE = 10_000

/**
 * In-process transport for tests and single-process development. Delivery is
 * asynchronous (a microtask), like a real broker. It records what was
 * published (bounded to `maxLogSize`, default 10,000, so long-running dev
 * processes never leak), so a test asserts on `published()` instead of mocking
 * a bus.
 */
export function memoryTransport(
	options: { maxLogSize?: number } = {}
): PubSubTransport & {
	/** Active listeners per channel, for assertions. */
	listenerCount(channel: string): number
	stats(): PubSubTransportStats
	/** Events published so far, oldest first, decoded; optionally on one channel. */
	published(channel?: string): PublishedEvent[]
	/** Forget the recorded events. */
	clearPublished(): void
} {
	const maxLogSize = options.maxLogSize ?? DEFAULT_MAX_LOG_SIZE
	if (!Number.isSafeInteger(maxLogSize) || maxLogSize < 0)
		throw new RangeError(
			'orpc-fn: maxLogSize must be a nonnegative safe integer'
		)
	const listeners = new Map<string, Set<(payload: string) => void>>()
	const backlogs = new Map<string, { items: string[]; expiresAt: number }>()
	let totalListeners = 0
	// Ring buffer for the published event log so sustained dev/test traffic stays O(1).
	let logCap = Math.min(maxLogSize, 64)
	let logBuf: Array<{ channel: string; payload: string } | undefined> =
		logCap > 0 ? new Array(logCap) : []
	let logHead = 0
	let logSize = 0

	const recordLog = (channel: string, payload: string) => {
		if (logSize === maxLogSize) {
			logBuf[logHead] = { channel, payload }
			logHead = (logHead + 1) % logCap
			return
		}
		if (logSize === logCap) {
			const nextCap = Math.min(maxLogSize, logCap * 2)
			const next: Array<{ channel: string; payload: string } | undefined> =
				new Array(nextCap)
			for (let i = 0; i < logSize; i++) {
				next[i] = logBuf[(logHead + i) % logCap]
			}
			logBuf = next
			logHead = 0
			logCap = nextCap
		}
		logBuf[(logHead + logSize) % logCap] = { channel, payload }
		logSize++
	}

	return {
		async close() {
			listeners.clear()
			backlogs.clear()
			totalListeners = 0
		},
		async publish(messages, backlog) {
			const now = backlog ? Date.now() : 0
			for (let i = 0; i < messages.length; i++) {
				const { channel, payload } = messages[i]!
				if (maxLogSize > 0) recordLog(channel, payload)
				if (backlog) {
					const current = backlogs.get(channel)
					const items = current && current.expiresAt > now ? current.items : []
					items.push(payload)
					if (items.length > backlog.size) {
						items.splice(0, items.length - backlog.size)
					}
					backlogs.set(channel, {
						items,
						expiresAt: now + backlog.ttlSeconds * 1000
					})
				}
				const set = listeners.get(channel)
				if (set) {
					for (const listener of set) {
						queueMicrotask(() => listener(payload))
					}
				}
			}
		},
		async readBacklog(channel) {
			const backlog = backlogs.get(channel)
			return backlog && backlog.expiresAt > Date.now() ? [...backlog.items] : []
		},
		async subscribe(channel, listener) {
			let set = listeners.get(channel)
			if (!set) {
				set = new Set()
				listeners.set(channel, set)
			}
			// Wrap so the same listener can subscribe twice and unsubscribe once.
			const entry = (payload: string) => listener(payload)
			set.add(entry)
			totalListeners++
			let released = false
			return async () => {
				if (released) return
				released = true
				if (set.delete(entry)) totalListeners--
				if (set.size === 0) listeners.delete(channel)
			}
		},
		listenerCount: (channel) => listeners.get(channel)?.size ?? 0,
		published: (channel) => {
			const out: PublishedEvent[] = []
			for (let i = 0; i < logSize; i++) {
				const entry = logBuf[(logHead + i) % logCap]!
				if (channel === undefined || entry.channel === channel) {
					out.push({
						channel: entry.channel,
						event: decodeMessage(entry.payload).value
					})
				}
			}
			return out
		},
		clearPublished: () => {
			logBuf.fill(undefined)
			logHead = 0
			logSize = 0
		},
		stats: () => ({
			channels: listeners.size,
			listeners: totalListeners,
			subscriberConnected: true
		})
	}
}
