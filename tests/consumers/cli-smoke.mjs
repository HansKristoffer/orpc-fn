// Verifies `orpc-fn/audit` and the `orpc-fn` CLI binary under real Node
// with ONLY the required peers installed (zero optional peers).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as audit from 'orpc-fn/audit'

for (const name of [
	'DEFAULT_REDACTED_KEYS',
	'redact',
	'createRedactor',
	'hashSensitiveValue',
	'diffChanges',
	'extractClientIp',
	'createMemoryAuditSink',
	'createAuditManifest',
	'createAuditManifestAsync',
	'createAuditReport',
	'renderAuditManifest',
	'isDeniedAuditError'
]) {
	assert.ok(name in audit, `orpc-fn/audit missing export: ${name}`)
}

const digest = audit.hashSensitiveValue('tok_123', 'secret')
assert.match(digest, /^[0-9a-f]{64}$/)
assert.deepEqual(audit.redact({ password: 'secret', ok: true }), {
	password: '[REDACTED]',
	ok: true
})

const routerFile = join(process.cwd(), 'audit-router.mjs')
const outFile = join(process.cwd(), 'audit-manifest.json')
const bin = join(process.cwd(), 'node_modules/.bin/orpc-fn')

writeFileSync(
	routerFile,
	`import { os } from '@orpc/server'
import { createFn } from 'orpc-fn'
import { createMemoryAuditSink } from 'orpc-fn/audit'
import { z } from 'zod'

const sink = createMemoryAuditSink()
const { fn } = createFn({
	procedures: { public: os.$context() },
	default: 'public',
	audit: {
		sink,
		onError: () => {},
		resolveActor: () => ({ id: 'system', type: 'system' })
	}
})

const remove = fn({
	name: 'user.delete',
	method: 'DELETE',
	input: z.object({ id: z.string() }),
	audit: { action: 'user.deleted', onFailure: 'closed' },
	handler: () => ({ ok: true })
})
const health = fn({
	name: 'health.ping',
	audit: { enabled: false, reason: 'liveness' },
	handler: () => 'ok'
})
const misc = fn({
	name: 'misc.info',
	handler: () => 'info'
})

export const appRouter = {
	z: { misc },
	lazy: os.lazy(async () => ({ default: { remove } })),
	a: { health }
}
`
)

try {
	const writeOut = execFileSync(
		process.execPath,
		[bin, 'audit-manifest', `${routerFile}#appRouter`, '--out', outFile],
		{ encoding: 'utf8' }
	)
	assert.match(writeOut, /orpc-fn: wrote/)

	const manifest = JSON.parse(readFileSync(outFile, 'utf8'))
	assert.deepEqual(
		manifest.map((entry) => ({ path: entry.path, mode: entry.audit.mode })),
		[
			{ path: ['a', 'health'], mode: 'disabled' },
			{ path: ['lazy', 'remove'], mode: 'enabled' },
			{ path: ['z', 'misc'], mode: 'unset' }
		]
	)
	assert.equal(manifest[1].audit.action, 'user.deleted')
	assert.equal(manifest[1].audit.onFailure, 'closed')
	assert.equal(manifest[0].audit.reason, 'liveness')

	const checkPass = spawnSync(
		process.execPath,
		[
			bin,
			'audit-manifest',
			`${routerFile}#appRouter`,
			'--out',
			outFile,
			'--check'
		],
		{ encoding: 'utf8' }
	)
	assert.equal(checkPass.status, 0, checkPass.stderr)

	writeFileSync(outFile, 'stale')
	const checkFail = spawnSync(
		process.execPath,
		[
			bin,
			'audit-manifest',
			`${routerFile}#appRouter`,
			'--out',
			outFile,
			'--check'
		],
		{ encoding: 'utf8' }
	)
	assert.equal(checkFail.status, 1)
	assert.equal(readFileSync(outFile, 'utf8'), 'stale')

	console.log(
		`Packed Node ${process.version} audit & CLI smoke passed without optional peers`
	)
} finally {
	rmSync(routerFile, { force: true })
	rmSync(outFile, { force: true })
}
