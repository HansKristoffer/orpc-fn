import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import { BatchLinkPlugin } from '@orpc/client/plugins'

export type CapturedBatch = {
	/** Batch path: the first call's plus `/__batch__`, e.g. `/rpc/big/__batch__`. */
	path: string
	headers: Record<string, string>
	body: Uint8Array
}

/**
 * The request oRPC's client sends for a batch of calls (a path, or a path
 * and its input), captured instead of sent, so a test can replay it with
 * its own headers. The batch format is oRPC's to define.
 */
export async function captureBatch(
	calls: readonly (string | readonly [path: string, input: unknown])[],
	{
		prefix = '/rpc',
		mode = 'streaming'
	}: { prefix?: `/${string}`; mode?: 'streaming' | 'buffered' } = {}
): Promise<CapturedBatch> {
	let captured: CapturedBatch | undefined
	const link = new RPCLink({
		origin: 'http://localhost',
		url: prefix,
		fetch: async (url, init) => {
			const request = new Request(url, init)
			captured = {
				path: new URL(url).pathname,
				headers: Object.fromEntries(request.headers),
				body: new Uint8Array(await request.arrayBuffer())
			}
			throw new Error('captured')
		},
		plugins: [
			new BatchLinkPlugin({
				mode,
				groups: [{ condition: () => true, context: {} }]
			})
		]
	})
	const client =
		createORPCClient<Record<string, (input?: unknown) => Promise<unknown>>>(
			link
		)
	await Promise.allSettled(
		calls.map((call) =>
			typeof call === 'string' ? client[call]?.() : client[call[0]]?.(call[1])
		)
	)
	if (!captured) throw new Error('no batch request was sent')
	return captured
}
