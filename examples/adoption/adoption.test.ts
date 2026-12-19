import { createSiteBoard } from './site-board.js'
import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runCoreExample } from './core.js'
import { runTenantExample } from './tenant-live.js'
import { runRevisionExample } from './revisions.js'
import { runExpoExample } from './expo.js'
import { createExampleMcpServer } from './mcp.js'

test('independent adoption examples execute', async () => {
	expect(await runCoreExample()).toEqual({ id: '123', title: 'Example' })
	expect(await runTenantExample()).toEqual({ initial: 0, updated: 7 })
	expect(await runRevisionExample()).toEqual({
		initial: { total: 1, revision: 1 },
		recovered: { total: 4, revision: 3 }
	})
	expect(await runExpoExample()).toEqual({
		cookie: { cookie: 'session=abc', authorization: null },
		bearer: { cookie: null, authorization: 'Bearer abc' }
	})
	const server = createExampleMcpServer()
	const client = new Client({ name: 'example-client', version: '1' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await server.connect(b)
	await client.connect(a)
	try {
		expect(
			(await client.callTool({ name: 'item-get', arguments: { id: '123' } }))
				.content
		).toEqual([{ type: 'text', text: '{"id":"123","title":"Example"}' }])
	} finally {
		await client.close()
		await server.close()
	}
})

test('site board keeps assignments together, isolates partners and rechecks access on update', async () => {
	const app = createSiteBoard()
	const chef = app.as('chef'),
		till = app.as('till'),
		api = app.as('integration')
	const north = { site: 'north' } as const
	try {
		expect(await api(app.board.procedure, north)).toEqual({ menu: 'Pasta' })
		expect(await chef(app.board.procedure, { site: 'south' })).toEqual({
			menu: 'Salad'
		})
		await expect(
			chef(app.publish, { site: 'south', menu: 'Toast' })
		).rejects.toMatchObject({ code: 'FORBIDDEN' })
		await expect(
			till(app.publish, { ...north, menu: 'Toast' })
		).rejects.toMatchObject({ code: 'FORBIDDEN' })
		const stream = await till(app.board.subscribe, north)
		try {
			expect((await stream.next()).value).toEqual({ menu: 'Soup' })
			await chef(app.publish, { ...north, menu: 'Toast' })
			expect((await stream.next()).value).toEqual({ menu: 'Toast' })
			expect(await api(app.board.procedure, north)).toEqual({ menu: 'Pasta' })
			app.revoke('till')
			await chef(app.publish, { ...north, menu: 'Sandwich' })
			await expect(stream.next()).rejects.toMatchObject({ code: 'FORBIDDEN' })
			await expect(till(app.board.procedure, north)).rejects.toMatchObject({
				code: 'UNAUTHORIZED'
			})
			expect(
				app.events.some(
					(event) =>
						event.route.streamPhase === 'revoked' &&
						event.actor.id === 'till' &&
						event.tenantId === 'a'
				)
			).toBe(true)
		} finally {
			await stream.return(undefined)
		}
	} finally {
		await app.shutdown()
	}
})
