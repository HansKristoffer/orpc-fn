// Another repository's client: it has the backend's emitted declarations
// (the `api-types` package) and the peers, not the backend's source.
import { createORPCClient, isDefinedError, safe } from '@orpc/client'
import type {
	InferRouterInputs,
	InferRouterOutputs,
	RouterClient
} from '@orpc/server'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import type { AppRouter, AuditedRouter, Cat } from 'api-types'
import { createRpcLink } from 'orpc-fn/client'

type IsAny<T> = 0 extends 1 & T ? true : false
type Expect<T extends true> = T
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false

export const link = createRpcLink({ url: 'https://api.example/rpc' })
export const client: RouterClient<AppRouter> = createORPCClient(link)
export const auditedClient: RouterClient<AuditedRouter> = createORPCClient(link)
export const orpc = createTanstackQueryUtils(client)

type Inputs = InferRouterInputs<AppRouter>
type Outputs = InferRouterOutputs<AppRouter>
type AuditedOutputs = InferRouterOutputs<AuditedRouter>
export type Checks = [
	Expect<Equal<Cat, { id: string; name: string }>>,
	Expect<Equal<Outputs['cats']['list'], Cat[]>>,
	Expect<Equal<Inputs['cats']['list'], { partnerId: string }>>,
	Expect<Equal<Inputs['cats']['create'], { partnerId: string; name: string }>>,
	Expect<Equal<Outputs['health']['ping'], { pong: true }>>,
	Expect<Equal<Outputs['cats']['count'], { count: number }>>,
	Expect<Equal<Inputs['cats']['watchCount'], { partnerId: string }>>,
	Expect<IsAny<Outputs['legacy']['read']>>,
	Expect<Equal<AuditedOutputs['cats']['delete'], { deletedId: string }>>
]

export async function createCat(name: string) {
	const cats = await client.cats.list({ partnerId: 'p1' })
	// @ts-expect-error the output is typed
	void cats[0]?.nope
	// @ts-expect-error the input is typed
	await client.cats.create({ partnerId: 'p1' })
	await client.health.ping()
	for await (const { catId } of await client.cats.changes({})) {
		const id: string = catId
		void id
	}
	const { error, data } = await safe(
		client.cats.create({ partnerId: 'p1', name })
	)
	if (isDefinedError(error)) {
		const code: 'CONFLICT' = error.code
		return code
	}
	return data
}

export const listOptions = orpc.cats.list.queryOptions({
	input: { partnerId: 'p1' }
})
