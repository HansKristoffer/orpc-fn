import { ORPCError } from '@orpc/server'
import type { FnLogger } from '../logger.js'
import { errorCodeOf, errorMessageOf, type SpanLike } from '../otel.js'
import type { BuilderLike, MaybePromise } from '../types.js'
import type { AuditCallMeta } from './bridge.js'
import {
	defaultFieldRedactor,
	defaultRedactor,
	isPlainObject,
	redactPlainRecord
} from './redact.js'
import type {
	AuditActor,
	AuditAdHocEvent,
	AuditChanges,
	AuditChannel,
	AuditConfig,
	AuditErrorPhase,
	AuditEvent,
	AuditFailureMode,
	AuditOutcome,
	AuditRecorder,
	AuditRequestInfo,
	AuditSinkFn,
	AuditStreamPhase,
	AuditTarget,
	AuditTargetInput,
	StoredAuditMeta
} from './types.js'

type Event = AuditEvent<Record<string, unknown>>
type Sink = AuditSinkFn<Record<string, unknown>>

/** @internal `AuditConfig` as the runtime sees it, after `createFn` erases its generics. */
export type RuntimeAuditConfig = AuditConfig<
	Record<string, BuilderLike>,
	Record<string, unknown>
>

const INVALID_TRACE_ID = '00000000000000000000000000000000'
const INVALID_SPAN_ID = '0000000000000000'

/** Default denial classifier: true when `errorCodeOf(error)` is `'UNAUTHORIZED'` or `'FORBIDDEN'`. */
export function isDeniedAuditError(error: unknown): boolean {
	const code = errorCodeOf(error)
	return code === 'UNAUTHORIZED' || code === 'FORBIDDEN'
}

/** Valid non-zero traceId/spanId from an optional `SpanLike.spanContext`. */
function spanIdsOf(
	span: SpanLike | undefined
): { traceId: string; spanId: string } | undefined {
	if (!span || typeof span.spanContext !== 'function') return undefined
	try {
		const ctx = span.spanContext()
		if (!ctx || typeof ctx !== 'object') return undefined
		const { traceId, spanId } = ctx
		if (
			typeof traceId !== 'string' ||
			typeof spanId !== 'string' ||
			!traceId ||
			!spanId ||
			traceId === INVALID_TRACE_ID ||
			spanId === INVALID_SPAN_ID
		) {
			return undefined
		}
		return { traceId, spanId }
	} catch {
		return undefined
	}
}

/** @internal Narrow an unknown value to a non-null, non-array record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function check(ok: boolean, label: string, expected: string): asserts ok {
	if (!ok) throw new TypeError(`orpc-fn: ${label} must be ${expected}`)
}

function checkOneOf<T extends string>(
	value: unknown,
	allowed: readonly [T, T],
	label: string
): asserts value is T | undefined {
	check(
		value === undefined || allowed.includes(value as T),
		label,
		`'${allowed[0]}' or '${allowed[1]}'`
	)
}

type RouteResolverParams = { input: unknown; context: unknown }

/** @internal Parsed route-level audit configuration; everything else is read from `stored`. */
export type NormalizedRouteAudit = {
	stored: StoredAuditMeta | undefined
	target?:
		| AuditTargetInput
		| ((
				params: RouteResolverParams
		  ) => MaybePromise<AuditTargetInput | undefined>)
	metadata?:
		| Record<string, unknown>
		| ((
				params: RouteResolverParams
		  ) => MaybePromise<Record<string, unknown> | undefined>)
}

const DISABLED_AUDIT_KEYS = new Set(['enabled', 'reason', 'auditDenials'])
const ENABLED_AUDIT_KEYS = new Set([
	'enabled',
	'action',
	'onFailure',
	'nested',
	'captureInput',
	'target',
	'metadata'
])

/** @internal Runtime validation for route-level `audit` option. */
export function normalizeRouteAudit(
	raw: unknown,
	routeName: string,
	factoryAuditConfigured: boolean
): NormalizedRouteAudit {
	if (raw === undefined) return { stored: undefined }
	if (!factoryAuditConfigured) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" declares audit, but createFn({ audit }) is not configured`
		)
	}
	if (raw === false) return { stored: { enabled: false } }
	if (raw === true) return { stored: { enabled: true, action: routeName } }
	const label = `route "${routeName}" audit`
	check(isRecord(raw), `${label} option`, 'a boolean or object')
	const options = raw as Record<string, unknown>
	const allowedKeys =
		options.enabled === false ? DISABLED_AUDIT_KEYS : ENABLED_AUDIT_KEYS
	for (const key of Object.keys(options)) {
		if (!allowedKeys.has(key)) {
			throw new TypeError(
				`orpc-fn: unknown audit option "${key}" on route "${routeName}"`
			)
		}
	}
	const { enabled, reason, auditDenials, onFailure, nested } = options
	const { captureInput, target, metadata } = options
	const action = options.action ?? routeName
	if (enabled === false) {
		check(
			reason === undefined || typeof reason === 'string',
			`${label}.reason`,
			'a string'
		)
		check(
			auditDenials === undefined || typeof auditDenials === 'boolean',
			`${label}.auditDenials`,
			'a boolean'
		)
		return {
			stored: {
				enabled: false,
				...(reason !== undefined ? { reason } : {}),
				...(auditDenials !== undefined ? { auditDenials } : {})
			}
		}
	}
	check(
		enabled === undefined || enabled === true,
		`${label}.enabled`,
		'a boolean'
	)
	check(
		typeof action === 'string' && action !== '',
		`${label}.action`,
		'a non-empty string'
	)
	checkOneOf(onFailure, ['open', 'closed'], `${label}.onFailure`)
	checkOneOf(nested, ['emit', 'skip'], `${label}.nested`)
	check(
		captureInput === undefined || typeof captureInput === 'boolean',
		`${label}.captureInput`,
		'a boolean'
	)
	check(
		target === undefined ||
			typeof target === 'function' ||
			isValidTargetInput(target),
		`${label}.target`,
		'a target, array of targets, or function'
	)
	check(
		metadata === undefined ||
			typeof metadata === 'function' ||
			isPlainObject(metadata),
		`${label}.metadata`,
		'an object or function'
	)
	return {
		stored: {
			enabled: true,
			action,
			...(onFailure !== undefined ? { onFailure } : {}),
			...(nested !== undefined ? { nested } : {}),
			...(captureInput === true ? { captureInput } : {})
		},
		...(target !== undefined
			? { target: target as NonNullable<NormalizedRouteAudit['target']> }
			: {}),
		...(metadata !== undefined
			? { metadata: metadata as NonNullable<NormalizedRouteAudit['metadata']> }
			: {})
	}
}

function isTarget(value: unknown): value is AuditTarget {
	return (
		isRecord(value) &&
		typeof value.type === 'string' &&
		typeof value.id === 'string'
	)
}

function isValidTargetInput(value: unknown): value is AuditTargetInput {
	return isTarget(value) || (Array.isArray(value) && value.every(isTarget))
}

function normalizeTargets(value: AuditTargetInput | undefined): AuditTarget[] {
	if (value === undefined) return []
	return Array.isArray(value) ? [...value] : [value as AuditTarget]
}

function validateAuditConfig(config: RuntimeAuditConfig): void {
	check(isRecord(config), 'audit', 'an object')
	const { sink } = config
	check(
		typeof sink === 'function' ||
			(typeof sink === 'object' &&
				sink !== null &&
				typeof sink.write === 'function'),
		'audit.sink',
		'a function or an object with a write() method'
	)
	check(typeof config.onError === 'function', 'audit.onError', 'a function')
	check(
		typeof config.resolveActor === 'function',
		'audit.resolveActor',
		'a function'
	)
	checkOneOf(config.onFailure, ['open', 'closed'], 'audit.onFailure')
	checkOneOf(config.nested, ['emit', 'skip'], 'audit.nested')
	check(
		config.auditDenials === undefined ||
			typeof config.auditDenials === 'boolean' ||
			typeof config.auditDenials === 'function',
		'audit.auditDenials',
		'a boolean or function'
	)
	check(
		config.redact === undefined ||
			config.redact === false ||
			typeof config.redact === 'function',
		'audit.redact',
		'a function or false'
	)
}

/** Redacts `changes` snapshots as plain records and each diff value with its field path. */
function redactChanges(
	changes: AuditChanges,
	redactor: (value: unknown) => unknown
): AuditChanges {
	const out: AuditChanges = {}
	if (changes.before !== undefined) {
		out.before = redactPlainRecord(changes.before, redactor)
	}
	if (changes.after !== undefined) {
		out.after = redactPlainRecord(changes.after, redactor)
	}
	if (changes.diff !== undefined) {
		out.diff = changes.diff.map((entry) => {
			const segments = entry.path
				.replace(/^\//, '')
				.split('/')
				.map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
			const key = segments[segments.length - 1] ?? ''
			const dotted = segments.join('.')
			const mask = (value: unknown) =>
				redactor === defaultRedactor
					? defaultFieldRedactor(value, key, dotted)
					: redactor(value)
			return {
				path: entry.path,
				op: entry.op,
				...(entry.before !== undefined ? { before: mask(entry.before) } : {}),
				...(entry.after !== undefined ? { after: mask(entry.after) } : {})
			}
		})
	}
	return out
}

type ResolvedRequestResult = {
	requestInfo?: AuditRequestInfo
	requestId?: string
	correlationId?: string
	error?: unknown
}

type ParentAuditChain = {
	correlationId: string
	channel: AuditChannel
	depth: number
	/** Outermost audited ancestor's event ID, if any. */
	rootEventId?: string | undefined
	/** Nearest audited ancestor's event ID, if any. */
	parentEventId?: string | undefined
	/** Memoized request resolution shared across a call tree so root & nested calls agree on `correlationId`. */
	resolveTreeRequest: () => Promise<ResolvedRequestResult>
}

type AuditInvocationParams = {
	routeAudit: NormalizedRouteAudit
	routeName: string
	procedureKey: string
	stream: boolean
	tags: readonly string[]
	meta: Record<string, unknown>
	callMeta: AuditCallMeta | undefined
	parent: ParentAuditChain | undefined
	startedAt: number
	getState: () => {
		context: unknown
		input: unknown
		span: SpanLike | undefined
		logger: FnLogger
		middlewarePassed: boolean
		handlerEntered: boolean
	}
}

/** @internal Per-call audit state used by `createFn` middleware and live streams. */
export type AuditInvocationHandle = {
	/** Chain metadata passed to nested `call()` invocations. */
	readonly childChain: ParentAuditChain
	/** Handler-facing recorder. */
	readonly recorder: AuditRecorder<Record<string, unknown>>
	/** No-op recorder for `fnLive` snapshot reruns. */
	readonly detachedRecorder: AuditRecorder<Record<string, unknown>>
	/** Release admission tracking when the invocation finishes. */
	finish: () => void
	/** Check shutdown admission before executing an audited route. */
	checkAdmission: () => void
	/** Called when a non-streaming route settles. */
	settle: (outcome: { success: boolean; error?: unknown }) => Promise<void>
	/** Called by streaming routes once opened and authorized, before yielding items. */
	markStreamOpened: () => Promise<void>
	/** Skip the open event (e.g. the subscription closed before opening). */
	suppressStreamOpen: () => void
	/** Called when a stream ends, with its error if it failed. */
	settleStream: (error?: unknown) => Promise<void>
}

/** @internal */
export function createAuditRuntime(
	config: RuntimeAuditConfig,
	includeErrorMessages = true
) {
	validateAuditConfig(config)

	const defaultFailureMode = config.onFailure ?? 'open'
	const defaultNested = config.nested ?? 'emit'
	const denialClassifier = config.isDeniedError ?? isDeniedAuditError
	const redactor =
		config.redact === false ? undefined : (config.redact ?? defaultRedactor)

	const sink = config.sink
	const writeToSink: Sink =
		typeof sink === 'function' ? sink : (events) => sink.write(events)
	const flushSink = typeof sink === 'function' ? undefined : sink.flush
	const closeSink = typeof sink === 'function' ? undefined : sink.close

	let terminated = false
	let shutdownPromise: Promise<void> | undefined

	// Every admitted in-flight invocation and active write, so `shutdown()`
	// drains them before `sink.flush()` / `sink.close()`.
	const activeOperations = new Set<Promise<void>>()
	const track = (promise: Promise<unknown>): void => {
		const settled = promise.then(
			() => {},
			() => {}
		)
		activeOperations.add(settled)
		void settled.finally(() => activeOperations.delete(settled))
	}

	const reportError = (
		error: unknown,
		events: readonly Event[],
		route: { name: string; procedure: string },
		phase: AuditErrorPhase,
		logger: FnLogger
	) => {
		try {
			config.onError(error, { events, route, phase })
		} catch (hookError) {
			logger.error('audit.onError failed', {
				...(includeErrorMessages ? { error: errorMessageOf(hookError) } : {})
			})
		}
	}

	const beginInvocation = ({
		routeAudit,
		routeName,
		procedureKey,
		stream,
		tags,
		meta,
		callMeta,
		parent,
		startedAt,
		getState
	}: AuditInvocationParams): AuditInvocationHandle => {
		const routeInfo = { name: routeName, procedure: procedureKey }
		const stored = routeAudit.stored
		const route = stored?.enabled ? stored : undefined
		const depth = parent ? parent.depth + 1 : 0
		const channel: AuditChannel =
			parent?.channel ?? callMeta?.channel ?? 'internal'
		const enabled =
			route !== undefined &&
			!(depth > 0 && (route.nested ?? defaultNested) === 'skip')
		const failureMode = route?.onFailure ?? defaultFailureMode
		const routeAction = route?.action ?? routeName

		const eventId = globalThis.crypto.randomUUID()
		let cachedCorrelationId: string | undefined
		const resolveBaseCorrelationId = (): string => {
			if (parent) return parent.correlationId
			cachedCorrelationId ??=
				callMeta?.getCorrelationId?.() ?? globalThis.crypto.randomUUID()
			return cachedCorrelationId
		}

		let resolvedRequestPromise: Promise<ResolvedRequestResult> | undefined
		const resolveRequest = async (): Promise<ResolvedRequestResult> => {
			if (config.resolveRequest) {
				try {
					const resolved = await config.resolveRequest({
						context: getState().context,
						request: callMeta?.request,
						channel
					})
					if (!resolved || typeof resolved !== 'object') return {}
					const { correlationId, requestId, ...info } = resolved
					if (correlationId && cachedCorrelationId === undefined) {
						cachedCorrelationId = correlationId
					}
					return {
						...(Object.keys(info).length > 0 ? { requestInfo: info } : {}),
						...(requestId ? { requestId } : {}),
						...(correlationId ? { correlationId } : {})
					}
				} catch (error) {
					return { error }
				}
			}
			if (!callMeta?.request) return {}
			const { method, path, headers } = callMeta.request
			const requestId = headers?.get('x-request-id') || undefined
			const userAgent = headers?.get('user-agent') || undefined
			const info: AuditRequestInfo = {
				...(method ? { method } : {}),
				...(path ? { path } : {}),
				...(userAgent ? { userAgent } : {})
			}
			return {
				...(Object.keys(info).length > 0 ? { requestInfo: info } : {}),
				...(requestId ? { requestId } : {})
			}
		}
		const resolveTreeRequest = (): Promise<ResolvedRequestResult> => {
			if (parent) return parent.resolveTreeRequest()
			resolvedRequestPromise ??= resolveRequest()
			return resolvedRequestPromise
		}

		const childChain: ParentAuditChain = {
			get correlationId() {
				return resolveBaseCorrelationId()
			},
			channel,
			depth,
			rootEventId: enabled
				? (parent?.rootEventId ?? eventId)
				: parent?.rootEventId,
			parentEventId: enabled ? eventId : parent?.parentEventId,
			resolveTreeRequest
		}

		// Admission lifetime for the `shutdown()` drain.
		let releaseAdmission: (() => void) | undefined
		const admitted = !terminated
		if (admitted) {
			track(
				new Promise<void>((resolve) => {
					releaseAdmission = resolve
				})
			)
		}
		const finish = () => {
			const release = releaseAdmission
			releaseAdmission = undefined
			release?.()
		}

		let rejectedAtAdmission = false
		const checkAdmission = () => {
			if (!terminated || !enabled || failureMode !== 'closed') return
			rejectedAtAdmission = true
			const err = new ORPCError('SERVICE_UNAVAILABLE', {
				message: 'Audit runtime has shut down'
			})
			reportError(err, [], routeInfo, 'shutdown', getState().logger)
			throw err
		}

		// Handler enrichment for the primary event.
		const recorderTargets: AuditTarget[] = []
		let recorderChanges: AuditChanges | undefined
		let recorderReason: string | undefined
		let recorderMetadata: Record<string, unknown> | undefined
		let flushedSuccess = false
		// `settleStream` runs once; a failed open emit also ends stream auditing.
		let streamState: 'pending' | 'suppressed' | 'opened' | 'openFailed' =
			'pending'
		let streamSettled = false

		/** Reports a failed audit stage, rethrowing in closed mode. */
		const fail = (
			error: unknown,
			phase: AuditErrorPhase,
			mode: AuditFailureMode,
			events: readonly Event[] = []
		): void => {
			reportError(error, events, routeInfo, phase, getState().logger)
			if (mode === 'closed') throw error
		}

		/** Runs one audit stage; on failure reports it, then rethrows (closed) or returns `fallback` (open). */
		const step = async <T>(
			phase: AuditErrorPhase,
			mode: AuditFailureMode,
			run: () => Promise<T>,
			fallback: T,
			events?: readonly Event[]
		): Promise<T> => {
			try {
				return await run()
			} catch (error) {
				fail(error, phase, mode, events)
				return fallback
			}
		}

		const buildEvent = async (params: {
			id: string
			action: string
			outcome: AuditOutcome
			mode: AuditFailureMode
			reasonCode?: string | undefined
			reason?: string | undefined
			streamPhase?: AuditStreamPhase | undefined
			/** Mid-stream events link to this invocation's open event instead of its parent. */
			linkToOpen?: boolean
			adHoc?: AuditAdHocEvent<Record<string, unknown>> | undefined
		}): Promise<Event | null> => {
			const { mode, adHoc } = params
			const { context, input, span, middlewarePassed, handlerEntered } =
				getState()

			const resolvedActor = await step(
				'resolve',
				mode,
				async (): Promise<{
					actor?: AuditActor
					tenantId?: string | undefined
				}> => {
					const resolved = await config.resolveActor({
						procedure: procedureKey,
						name: routeName,
						meta,
						handlerStarted: handlerEntered,
						contextReady: middlewarePassed,
						context
					})
					if (!resolved || typeof resolved !== 'object') return {}
					if ('actor' in resolved && resolved.actor) {
						return { actor: resolved.actor, tenantId: resolved.tenantId }
					}
					if ('id' in resolved && 'type' in resolved) {
						return { actor: resolved }
					}
					return {}
				},
				{}
			)
			// A fresh object per event, so a sink mutating one event cannot leak into the next.
			const actor = resolvedActor.actor ?? {
				id: 'anonymous',
				type: 'anonymous'
			}
			const tenantId =
				adHoc?.tenantId !== undefined ? adHoc.tenantId : resolvedActor.tenantId

			const request = await resolveTreeRequest()
			if (request.error !== undefined) fail(request.error, 'resolve', mode)
			const correlationId = resolveBaseCorrelationId()
			const trace = spanIdsOf(span)

			// Declarative route selectors run only once builder middleware passed.
			const targets: AuditTarget[] = []
			let metadata: Record<string, unknown> | undefined
			if (adHoc) {
				targets.push(...normalizeTargets(adHoc.targets))
				if (adHoc.metadata) metadata = { ...adHoc.metadata }
			} else {
				if (route && middlewarePassed) {
					const { target, metadata: routeMetadata } = routeAudit
					if (target !== undefined) {
						const resolved = await step(
							'resolve',
							mode,
							async () =>
								normalizeTargets(
									await (typeof target === 'function'
										? target({ input, context })
										: target)
								),
							[]
						)
						targets.push(...resolved)
					}
					if (routeMetadata !== undefined) {
						metadata = await step(
							'resolve',
							mode,
							async () => {
								const resolved = await (typeof routeMetadata === 'function'
									? routeMetadata({ input, context })
									: routeMetadata)
								return resolved && isPlainObject(resolved)
									? { ...resolved }
									: undefined
							},
							undefined
						)
					}
				}
				targets.push(...recorderTargets)
				if (recorderMetadata) metadata = { ...metadata, ...recorderMetadata }
			}

			const safeMetadata =
				metadata && redactor
					? await step(
							'redact',
							mode,
							async () => redactPlainRecord(metadata, redactor),
							undefined
						)
					: metadata
			const changes = adHoc ? adHoc.changes : recorderChanges
			const safeChanges =
				changes && redactor
					? await step(
							'redact',
							mode,
							async () => redactChanges(changes, redactor),
							undefined
						)
					: changes
			const capturesInput =
				!adHoc && route?.captureInput === true && middlewarePassed
			const capturedInput =
				capturesInput && redactor
					? await step('redact', mode, async () => redactor(input), undefined)
					: input

			const link = params.linkToOpen ? childChain : parent
			const reason = adHoc ? adHoc.reason : (params.reason ?? recorderReason)
			const event: Event = {
				schemaVersion: 1,
				eventId: params.id,
				timestamp: new Date().toISOString(),
				action: params.action,
				outcome: params.outcome,
				...(params.reasonCode !== undefined
					? { reasonCode: params.reasonCode }
					: {}),
				...(reason !== undefined ? { reason } : {}),
				actor,
				...(tenantId !== undefined ? { tenantId } : {}),
				targets,
				...(safeChanges !== undefined ? { changes: safeChanges } : {}),
				...(capturesInput ? { input: capturedInput } : {}),
				channel,
				...(request.requestInfo !== undefined
					? { request: request.requestInfo }
					: {}),
				correlation: {
					correlationId,
					...(request.requestId !== undefined
						? { requestId: request.requestId }
						: {}),
					...(trace ? { traceId: trace.traceId, spanId: trace.spanId } : {}),
					...(link?.rootEventId !== undefined
						? { rootEventId: link.rootEventId }
						: {}),
					...(link?.parentEventId !== undefined
						? { parentEventId: link.parentEventId }
						: {}),
					depth
				},
				route: {
					name: routeName,
					procedure: procedureKey,
					stream,
					tags: [...tags],
					...(params.streamPhase !== undefined
						? { streamPhase: params.streamPhase }
						: {})
				},
				durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
				handlerStarted: handlerEntered,
				...(safeMetadata !== undefined ? { metadata: safeMetadata } : {})
			}

			const { beforeEmit } = config
			if (!beforeEmit) return event
			return step('beforeEmit', mode, async () => beforeEmit(event), null, [
				event
			])
		}

		/** Builds one event and writes it; returns the written event, or undefined when dropped. */
		const emit = async (
			params: Parameters<typeof buildEvent>[0],
			destination: { sink?: Sink; phase?: AuditErrorPhase } = {}
		): Promise<Event | undefined> => {
			const event = await buildEvent(params)
			if (!event) return undefined
			const events = [event]
			const phase = destination.phase ?? 'sink'
			if (terminated && !admitted) {
				const err = new ORPCError('SERVICE_UNAVAILABLE', {
					message: 'Audit runtime has shut down'
				})
				fail(err, 'shutdown', params.mode, events)
				return event
			}
			const write = destination.sink ?? writeToSink
			const task = Promise.resolve().then(() => write(events))
			track(task)
			try {
				await task
			} catch (err) {
				fail(err, phase, params.mode, events)
			}
			return event
		}

		const classifyError = (error: unknown) => {
			let denied: boolean
			try {
				denied = denialClassifier(error)
			} catch {
				denied = isDeniedAuditError(error)
			}
			const reasonCode = errorCodeOf(error)
			const shouldEmit =
				enabled ||
				(denied &&
					!(stored?.enabled === false && stored.auditDenials === false) &&
					config.auditDenials !== false &&
					(typeof config.auditDenials !== 'function' ||
						config.auditDenials({
							name: routeName,
							procedure: procedureKey,
							error,
							errorCode: reasonCode,
							handlerStarted: getState().handlerEntered
						})))
			return { shouldEmit, denied, reasonCode }
		}

		const warnDisabled = (method: string) => {
			getState().logger.warn(
				`orpc-fn: audit.${method}() called on a route that is not audited`,
				{ operation: routeName }
			)
		}

		const flushPrimary = async (customSink?: Sink) => {
			if (!enabled) {
				warnDisabled('flush')
				return undefined
			}
			// A transaction-bound sink always fails closed so the transaction rolls back.
			const event = await emit(
				{
					id: eventId,
					action: routeAction,
					outcome: 'success',
					mode: customSink ? 'closed' : failureMode
				},
				{ ...(customSink ? { sink: customSink } : {}), phase: 'flush' }
			)
			flushedSuccess = true
			return event
		}

		/** `attached: false` is the silent no-op recorder `fnLive` hands to snapshot reruns. */
		const createRecorder = (
			attached: boolean
		): AuditRecorder<Record<string, unknown>> => {
			const active = attached && enabled
			const canEdit = (method: string): boolean => {
				if (attached && !active) warnDisabled(method)
				return active
			}
			return {
				enabled: active,
				eventId,
				get correlationId() {
					return resolveBaseCorrelationId()
				},
				target(target) {
					if (canEdit('target'))
						recorderTargets.push(...normalizeTargets(target))
				},
				changes(changes) {
					if (canEdit('changes')) recorderChanges = changes
				},
				reason(reason) {
					if (canEdit('reason')) recorderReason = reason
				},
				metadata(fields) {
					if (canEdit('metadata')) {
						recorderMetadata = { ...recorderMetadata, ...fields }
					}
				},
				emit: async (adHoc) => {
					await emit({
						id: globalThis.crypto.randomUUID(),
						action: adHoc.action,
						outcome: adHoc.outcome ?? 'success',
						reasonCode: adHoc.reasonCode,
						reason: adHoc.reason,
						adHoc,
						mode: failureMode
					})
				},
				flush: attached ? flushPrimary : async () => undefined
			}
		}

		const settleFailure = async (error: unknown): Promise<void> => {
			const { shouldEmit, denied, reasonCode } = classifyError(error)
			if (!shouldEmit) return
			// After a `'success'` flush persisted `eventId`, the failure gets a fresh
			// ID so deduplicating sinks keep both records.
			await emit({
				id: flushedSuccess ? globalThis.crypto.randomUUID() : eventId,
				action: routeAction,
				outcome: denied ? 'denied' : 'failed',
				reasonCode,
				mode: failureMode
			})
		}

		return {
			childChain,
			recorder: createRecorder(true),
			get detachedRecorder() {
				return createRecorder(false)
			},
			finish,
			checkAdmission,
			settle: async ({ success, error }) => {
				if (rejectedAtAdmission) return
				if (!success) return settleFailure(error)
				if (!enabled || flushedSuccess) return
				await emit({
					id: eventId,
					action: routeAction,
					outcome: 'success',
					mode: failureMode
				})
			},
			markStreamOpened: async () => {
				if (streamState !== 'pending') return
				streamState = 'opened'
				if (!enabled || flushedSuccess) return
				try {
					await emit({
						id: eventId,
						action: routeAction,
						outcome: 'success',
						streamPhase: 'open',
						mode: failureMode
					})
				} catch (err) {
					streamState = 'openFailed'
					throw err
				}
			},
			suppressStreamOpen: () => {
				if (streamState === 'pending') streamState = 'suppressed'
			},
			settleStream: async (error) => {
				if (streamSettled || rejectedAtAdmission) return
				if (streamState === 'openFailed') return
				streamSettled = true
				if (error === undefined) return
				if (streamState !== 'opened') return settleFailure(error)
				const { shouldEmit, denied, reasonCode } = classifyError(error)
				if (!shouldEmit) return
				await emit({
					id: globalThis.crypto.randomUUID(),
					action: routeAction,
					outcome: denied ? 'denied' : 'failed',
					reasonCode,
					streamPhase: denied ? 'revoked' : 'error',
					linkToOpen: true,
					mode: 'open'
				})
			}
		}
	}

	const shutdown = (beforeDrain: () => Promise<void>): Promise<void> => {
		if (shutdownPromise) return shutdownPromise
		terminated = true
		shutdownPromise = (async () => {
			await beforeDrain()
			while (activeOperations.size > 0) {
				await Promise.allSettled([...activeOperations])
			}
			const shutdownRoute = { name: 'shutdown', procedure: 'internal' }
			// A throwing `onError` during shutdown is swallowed: there is no route logger here.
			const noopLogger: FnLogger = {
				debug() {},
				info() {},
				warn() {},
				error() {}
			}
			try {
				if (flushSink) {
					try {
						await flushSink()
					} catch (err) {
						reportError(err, [], shutdownRoute, 'shutdown', noopLogger)
					}
				}
			} finally {
				if (closeSink) {
					try {
						await closeSink()
					} catch (err) {
						reportError(err, [], shutdownRoute, 'shutdown', noopLogger)
					}
				}
			}
		})()
		return shutdownPromise
	}

	return { beginInvocation, shutdown }
}
