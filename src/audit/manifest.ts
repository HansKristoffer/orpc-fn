import {
	type AnyProcedure,
	type AnyRouter,
	walkProcedureContractsAsync,
	walkProcedureContractsSync
} from '@orpc/server'
import { isProcedure } from '../compatibility.js'
import { readFnMeta } from '../meta.js'
import type { AuditFailureMode } from './types.js'

export type AuditManifestEntry = {
	path: readonly string[]
	name: string | undefined
	procedure: string | undefined
	method: string | undefined
	stream: boolean
	tags: readonly string[]
	guards: readonly string[]
	dynamicGuards: readonly string[]
	audit:
		| {
				mode: 'enabled'
				action: string
				onFailure?: AuditFailureMode
				captureInput?: boolean
		  }
		| {
				mode: 'disabled'
				reason?: string
				auditDenials?: boolean
		  }
		| {
				mode: 'unset'
		  }
}

export type AuditReport = {
	total: number
	enabled: readonly AuditManifestEntry[]
	disabled: readonly AuditManifestEntry[]
	unset: readonly AuditManifestEntry[]
}

function toManifestEntry(
	procedure: AnyProcedure,
	path: readonly string[]
): AuditManifestEntry {
	const meta = readFnMeta(procedure)
	const stored = meta.audit
	let audit: AuditManifestEntry['audit']
	if (!stored) {
		audit = { mode: 'unset' }
	} else if (stored.enabled) {
		audit = {
			mode: 'enabled',
			action: stored.action,
			...(stored.onFailure !== undefined
				? { onFailure: stored.onFailure }
				: {}),
			...(stored.captureInput !== undefined
				? { captureInput: stored.captureInput }
				: {})
		}
	} else {
		audit = {
			mode: 'disabled',
			...(stored.reason !== undefined ? { reason: stored.reason } : {}),
			...(stored.auditDenials !== undefined
				? { auditDenials: stored.auditDenials }
				: {})
		}
	}

	return {
		path: [...path],
		name: meta.name,
		procedure: meta.procedure,
		method: meta.method,
		stream: meta.stream,
		tags: [...meta.tags],
		guards: Object.keys(meta.guards).sort(),
		dynamicGuards: [...meta.dynamicGuards].sort(),
		audit
	}
}

function sortEntries(entries: AuditManifestEntry[]): AuditManifestEntry[] {
	return entries.sort((a, b) =>
		a.path.join('.').localeCompare(b.path.join('.'))
	)
}

/** Lists every procedure in `router` with its audit classification, sorted deterministically. */
export function createAuditManifest(
	router: AnyRouter
): readonly AuditManifestEntry[] {
	const entries: AuditManifestEntry[] = []
	const unresolved = walkProcedureContractsSync(router, (entry, path) => {
		if (isProcedure(entry)) entries.push(toManifestEntry(entry, path))
	})
	if (unresolved.length) {
		throw new TypeError(
			'orpc-fn: lazy routers require createAuditManifestAsync'
		)
	}
	return sortEntries(entries)
}

/** Resolves lazy routers before producing the same sorted audit manifest. */
export async function createAuditManifestAsync(
	router: AnyRouter
): Promise<readonly AuditManifestEntry[]> {
	const entries: AuditManifestEntry[] = []
	await walkProcedureContractsAsync(router, (entry, path) => {
		if (isProcedure(entry)) entries.push(toManifestEntry(entry, path))
	})
	return sortEntries(entries)
}

/** Partitions all procedures in `router` into enabled, disabled, and unset audit coverage buckets. */
export function createAuditReport(router: AnyRouter): AuditReport {
	const all = createAuditManifest(router)
	const enabled: AuditManifestEntry[] = []
	const disabled: AuditManifestEntry[] = []
	const unset: AuditManifestEntry[] = []
	for (const entry of all) {
		if (entry.audit.mode === 'enabled') enabled.push(entry)
		else if (entry.audit.mode === 'disabled') disabled.push(entry)
		else unset.push(entry)
	}
	return {
		total: all.length,
		enabled,
		disabled,
		unset
	}
}

/** Deterministic JSON rendering for `orpc-fn audit-manifest`. */
export function renderAuditManifest(
	entries: readonly AuditManifestEntry[]
): string {
	const sorted = sortEntries([...entries])
	return `${JSON.stringify(sorted, null, '\t')}\n`
}
