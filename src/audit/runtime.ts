import { ORPCError } from '@orpc/server'
import type { FnLogger } from '../logger.js'
import { errorCodeOf, errorMessageOf, type SpanLike } from '../otel.js'
import { isPromiseLike } from '../stream.js'
import type { MaybePromise } from '../types.js'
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
	AuditDenialPredicate,
	AuditErrorPhase,
	AuditEvent,
	AuditFailureMode,
	AuditOutcome,
	AuditRecorder,
	AuditRequestInfo,
	AuditSink,
	AuditSinkFn,
	AuditStreamPhase,
	AuditTarget,
	AuditTargetInput,
	StoredAuditMeta
} from './types.js'

const INVALID_TRACE_ID = '00000000000000000000000000000000'
const INVALID_SPAN_ID = '0000000000000000'

const ANONYMOUS_ACTOR: AuditActor = { id: 'anonymous', type: 'anonymous' }

/** Default denial classifier: true when `errorCodeOf(error)` is `'UNAUTHORIZED'` or `'FORBIDDEN'`. */
export function isDeniedAuditError(error: unknown): boolean {
	const code = errorCodeOf(error)
	return code === 'UNAUTHORIZED' || code === 'FORBIDDEN'
}

/** @internal Read valid non-zero traceId/spanId from an optional `SpanLike.spanContext`. */
export function spanIdsOf(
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

type RouteTargetResolver = (params: {
	input: unknown
	context: unknown
}) => MaybePromise<AuditTargetInput | undefined>

type RouteMetadataResolver = (params: {
	input: unknown
	context: unknown
}) => MaybePromise<Record<string, unknown> | undefined>

/** @internal Parsed route-level audit configuration. */
export type NormalizedRouteAudit =
	| {
			mode: 'unset'
			stored: undefined
	  }
	| {
			mode: 'disabled'
			reason?: string
			auditDenials?: boolean
			stored: Extract<StoredAuditMeta, { enabled: false }>
	  }
	| {
			mode: 'enabled'
			action: string
			onFailure?: AuditFailureMode
			nested?: 'emit' | 'skip'
			captureInput: boolean
			target?: AuditTargetInput | RouteTargetResolver
			metadata?: Record<string, unknown> | RouteMetadataResolver
			stored: Extract<StoredAuditMeta, { enabled: true }>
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
	if (raw === undefined) return { mode: 'unset', stored: undefined }
	if (!factoryAuditConfigured) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" declares audit, but createFn({ audit }) is not configured`
		)
	}
	if (raw === false) {
		const stored: Extract<StoredAuditMeta, { enabled: false }> = {
			enabled: false
		}
		return { mode: 'disabled', stored }
	}
	if (raw === true) {
		const stored: Extract<StoredAuditMeta, { enabled: true }> = {
			enabled: true,
			action: routeName
		}
		return {
			mode: 'enabled',
			action: routeName,
			captureInput: false,
			stored
		}
	}
	if (!isRecord(raw)) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit option must be a boolean or object`
		)
	}
	const allowedKeys =
		raw.enabled === false ? DISABLED_AUDIT_KEYS : ENABLED_AUDIT_KEYS
	for (const key of Object.keys(raw)) {
		if (!allowedKeys.has(key)) {
			throw new TypeError(
				`orpc-fn: unknown audit option "${key}" on route "${routeName}"`
			)
		}
	}
	if (raw.enabled === false) {
		if (raw.reason !== undefined && typeof raw.reason !== 'string') {
			throw new TypeError(
				`orpc-fn: route "${routeName}" audit.reason must be a string`
			)
		}
		if (
			raw.auditDenials !== undefined &&
			typeof raw.auditDenials !== 'boolean'
		) {
			throw new TypeError(
				`orpc-fn: route "${routeName}" audit.auditDenials must be a boolean`
			)
		}
		const stored: Extract<StoredAuditMeta, { enabled: false }> = {
			enabled: false,
			...(raw.reason !== undefined ? { reason: raw.reason } : {}),
			...(raw.auditDenials !== undefined
				? { auditDenials: raw.auditDenials }
				: {})
		}
		return {
			mode: 'disabled',
			...(raw.reason !== undefined ? { reason: raw.reason } : {}),
			...(raw.auditDenials !== undefined
				? { auditDenials: raw.auditDenials }
				: {}),
			stored
		}
	}
	if (raw.enabled !== undefined && raw.enabled !== true) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.enabled must be a boolean`
		)
	}
	const action = raw.action ?? routeName
	if (typeof action !== 'string' || !action) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.action must be a non-empty string`
		)
	}
	if (
		raw.onFailure !== undefined &&
		raw.onFailure !== 'open' &&
		raw.onFailure !== 'closed'
	) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.onFailure must be 'open' or 'closed'`
		)
	}
	if (
		raw.nested !== undefined &&
		raw.nested !== 'emit' &&
		raw.nested !== 'skip'
	) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.nested must be 'emit' or 'skip'`
		)
	}
	if (raw.captureInput !== undefined && typeof raw.captureInput !== 'boolean') {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.captureInput must be a boolean`
		)
	}
	if (
		raw.target !== undefined &&
		typeof raw.target !== 'function' &&
		!isValidTargetInput(raw.target)
	) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.target must be a target, array of targets, or function`
		)
	}
	if (
		raw.metadata !== undefined &&
		typeof raw.metadata !== 'function' &&
		!isPlainObject(raw.metadata)
	) {
		throw new TypeError(
			`orpc-fn: route "${routeName}" audit.metadata must be an object or function`
		)
	}

	const captureInput = raw.captureInput === true
	const stored: Extract<StoredAuditMeta, { enabled: true }> = {
		enabled: true,
		action,
		...(raw.onFailure !== undefined ? { onFailure: raw.onFailure } : {}),
		...(raw.nested !== undefined ? { nested: raw.nested } : {}),
		...(captureInput ? { captureInput: true } : {})
	}
	return {
		mode: 'enabled',
		action,
		...(raw.onFailure !== undefined ? { onFailure: raw.onFailure } : {}),
		...(raw.nested !== undefined ? { nested: raw.nested } : {}),
		captureInput,
		...(raw.target !== undefined
			? { target: raw.target as AuditTargetInput | RouteTargetResolver }
			: {}),
		...(raw.metadata !== undefined
			? {
					metadata: raw.metadata as
						| Record<string, unknown>
						| RouteMetadataResolver
				}
			: {}),
		stored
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
	if (isTarget(value)) return true
	return Array.isArray(value) && value.every(isTarget)
}

function isTargetArray(
	value: AuditTargetInput
): value is readonly AuditTarget[] {
	return Array.isArray(value)
}

function normalizeTargets(value: AuditTargetInput | undefined): AuditTarget[] {
	if (value === undefined) return []
	return isTargetArray(value) ? [...value] : [value]
}

type ResolvedActorOutput =
	| { actor: AuditActor; tenantId?: string }
	| AuditActor
	| undefined

type ResolvedRequestOutput =
	| (AuditRequestInfo & { correlationId?: string; requestId?: string })
	| undefined

/** @internal Untyped runtime representation of `AuditConfig`. */
export type RuntimeAuditConfig = {
	sink: AuditSink<Record<string, unknown>>
	onError: (
		error: unknown,
		context: {
			events: readonly AuditEvent<Record<string, unknown>>[]
			route: { name: string; procedure: string }
			phase: AuditErrorPhase
		}
	) => void
	resolveActor: (params: {
		procedure: string
		name: string
		meta: Record<string, unknown>
		handlerStarted: boolean
		contextReady: boolean
		context: unknown
	}) => MaybePromise<ResolvedActorOutput>
	resolveRequest?: (params: {
		context: unknown
		request: AuditCallMeta['request']
		channel: AuditChannel
	}) => MaybePromise<ResolvedRequestOutput>
	onFailure?: AuditFailureMode
	auditDenials?: boolean | AuditDenialPredicate
	isDeniedError?: (error: unknown) => boolean
	redact?: ((value: unknown) => unknown) | false
	beforeEmit?: (
		event: AuditEvent<Record<string, unknown>>
	) => MaybePromise<AuditEvent<Record<string, unknown>> | null>
	nested?: 'emit' | 'skip'
}

export function validateAuditConfig(config: RuntimeAuditConfig): void {
	if (typeof config !== 'object' || config === null || Array.isArray(config)) {
		throw new TypeError('orpc-fn: audit must be an object')
	}
	const validSink =
		typeof config.sink === 'function' ||
		(typeof config.sink === 'object' &&
			config.sink !== null &&
			typeof config.sink.write === 'function')
	if (!validSink) {
		throw new TypeError(
			'orpc-fn: audit.sink must be a function or an object with a write() method'
		)
	}
	if (typeof config.onError !== 'function') {
		throw new TypeError('orpc-fn: audit.onError must be a function')
	}
	if (typeof config.resolveActor !== 'function') {
		throw new TypeError('orpc-fn: audit.resolveActor must be a function')
	}
	if (
		config.onFailure !== undefined &&
		config.onFailure !== 'open' &&
		config.onFailure !== 'closed'
	) {
		throw new TypeError("orpc-fn: audit.onFailure must be 'open' or 'closed'")
	}
	if (
		config.nested !== undefined &&
		config.nested !== 'emit' &&
		config.nested !== 'skip'
	) {
		throw new TypeError("orpc-fn: audit.nested must be 'emit' or 'skip'")
	}
	if (
		config.auditDenials !== undefined &&
		typeof config.auditDenials !== 'boolean' &&
		typeof config.auditDenials !== 'function'
	) {
		throw new TypeError(
			'orpc-fn: audit.auditDenials must be a boolean or function'
		)
	}
	if (
		config.redact !== undefined &&
		config.redact !== false &&
		typeof config.redact !== 'function'
	) {
		throw new TypeError('orpc-fn: audit.redact must be a function or false')
	}
}

type ResolvedRequestResult = {
	requestInfo?: AuditRequestInfo
	requestId?: string
	correlationId?: string
	error?: unknown
}

export type ParentAuditChain = {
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

export type AuditInvocationParams = {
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

export type AuditInvocationHandle = {
	readonly eventId: string
	readonly correlationId: string
	readonly channel: AuditChannel
	readonly depth: number
	/** Chain metadata passed to nested `call()` invocations. */
	readonly childChain: ParentAuditChain
	/** Whether this invocation is actively auditing normal completion. */
	readonly enabled: boolean
	/** Handler-facing recorder (used when `createFn({ audit })` is configured). */
	readonly recorder: AuditRecorder<Record<string, unknown>>
	/** Detached no-op recorder for `fnLive` snapshot reruns. */
	readonly detachedRecorder: AuditRecorder<Record<string, unknown>>
	/** Release admission tracking when the invocation finishes. */
	finish: () => void
	/** Check shutdown admission before executing an audited route. */
	checkAdmission: () => void
	/** Called when a non-streaming route settles (success or error). */
	settle: (outcome: { success: boolean; error?: unknown }) => Promise<void>
	/** Called by streaming routes once opened & authorized (before yielding items). */
	markStreamOpened: () => Promise<void>
	/** Suppress automatic stream-open emission (e.g. subscription closed before open). */
	suppressStreamOpen: () => void
	/** Called when a stream ends (with optional error or mid-stream revocation). */
	settleStream: (error?: unknown, revoked?: boolean) => Promise<void>
}

export type AuditRuntime = {
	beginInvocation: (params: AuditInvocationParams) => AuditInvocationHandle
	shutdown: (beforeDrain: () => Promise<void>) => Promise<void>
}

export function createAuditRuntime(config: RuntimeAuditConfig): AuditRuntime {
	validateAuditConfig(config)

	const defaultFailureMode: AuditFailureMode = config.onFailure ?? 'open'
	const defaultNested = config.nested ?? 'emit'
	const denialClassifier = config.isDeniedError ?? isDeniedAuditError
	const redactor: ((value: unknown) => unknown) | undefined =
		config.redact === false ? undefined : (config.redact ?? defaultRedactor)

	const sink = config.sink
	const writeToSink: AuditSinkFn<Record<string, unknown>> =
		typeof sink === 'function' ? sink : (events) => sink.write(events)
	const flushSink = typeof sink === 'function' ? undefined : sink.flush
	const closeSink = typeof sink === 'function' ? undefined : sink.close

	let terminated = false
	let shutdownPromise: Promise<void> | undefined

	// Tracks every admitted in-flight invocation and every active audit write
	// so `shutdown()` waits for them before calling `sink.flush()` / `sink.close()`.
	const activeOperations = new Set<Promise<void>>()
	const trackPromise = <T>(promise: Promise<T>): Promise<T> => {
		const settled = promise.then(
			() => {},
			() => {}
		)
		activeOperations.add(settled)
		void settled.finally(() => activeOperations.delete(settled))
		return promise
	}

	const reportError = (
		error: unknown,
		events: readonly AuditEvent<Record<string, unknown>>[],
		route: { name: string; procedure: string },
		phase: AuditErrorPhase,
		logger: FnLogger
	) => {
		try {
			config.onError(error, { events, route, phase })
		} catch (hookError) {
			logger.error('audit.onError failed', {
				error: errorMessageOf(hookError)
			})
		}
	}

	const shouldAuditDenial = (
		routeAudit: NormalizedRouteAudit,
		params: {
			name: string
			procedure: string
			error: unknown
			errorCode: string | undefined
			handlerStarted: boolean
		}
	): boolean => {
		if (routeAudit.mode === 'disabled' && routeAudit.auditDenials === false) {
			return false
		}
		if (config.auditDenials === false) return false
		if (typeof config.auditDenials === 'function') {
			return config.auditDenials(params)
		}
		return true
	}

	const beginInvocation = (
		params: AuditInvocationParams
	): AuditInvocationHandle => {
		const {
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
		} = params
		const routeInfo = { name: routeName, procedure: procedureKey }
		const depth = parent ? parent.depth + 1 : 0
		const channel: AuditChannel =
			parent?.channel ?? callMeta?.channel ?? 'internal'
		const nestedPolicy =
			routeAudit.mode === 'enabled'
				? (routeAudit.nested ?? defaultNested)
				: defaultNested
		const enabled =
			routeAudit.mode === 'enabled' && !(depth > 0 && nestedPolicy === 'skip')
		const failureMode: AuditFailureMode =
			routeAudit.mode === 'enabled'
				? (routeAudit.onFailure ?? defaultFailureMode)
				: defaultFailureMode

		const eventId = globalThis.crypto.randomUUID()
		let cachedCorrelationId: string | undefined
		const resolveBaseCorrelationId = (): string => {
			if (parent) return parent.correlationId
			if (cachedCorrelationId !== undefined) return cachedCorrelationId
			const fromCall = callMeta?.getCorrelationId?.()
			cachedCorrelationId = fromCall ?? globalThis.crypto.randomUUID()
			return cachedCorrelationId
		}

		let resolvedRequestPromise: Promise<ResolvedRequestResult> | undefined
		const resolveTreeRequest = (): Promise<ResolvedRequestResult> => {
			if (parent) return parent.resolveTreeRequest()
			if (resolvedRequestPromise) return resolvedRequestPromise
			resolvedRequestPromise = (async (): Promise<ResolvedRequestResult> => {
				if (config.resolveRequest) {
					try {
						const rawReq = config.resolveRequest({
							context: getState().context,
							request: callMeta?.request,
							channel
						})
						const resolved = isPromiseLike(rawReq) ? await rawReq : rawReq
						if (resolved && typeof resolved === 'object') {
							const {
								correlationId: reqCorr,
								requestId: reqId,
								...info
							} = resolved
							if (reqCorr && cachedCorrelationId === undefined) {
								cachedCorrelationId = reqCorr
							}
							return {
								...(Object.keys(info).length > 0 ? { requestInfo: info } : {}),
								...(reqId ? { requestId: reqId } : {}),
								...(reqCorr ? { correlationId: reqCorr } : {})
							}
						}
						return {}
					} catch (err) {
						return { error: err }
					}
				}
				if (callMeta?.request) {
					const { method, path, headers } = callMeta.request
					const headerReqId = headers?.get('x-request-id') ?? undefined
					const userAgent = headers?.get('user-agent') ?? undefined
					const info: AuditRequestInfo = {
						...(method ? { method } : {}),
						...(path ? { path } : {}),
						...(userAgent ? { userAgent } : {})
					}
					return {
						...(Object.keys(info).length > 0 ? { requestInfo: info } : {}),
						...(headerReqId ? { requestId: headerReqId } : {})
					}
				}
				return {}
			})()
			return resolvedRequestPromise
		}

		// Correlation chain for nested calls.
		const childChain: ParentAuditChain = {
			get correlationId() {
				return resolveBaseCorrelationId()
			},
			channel,
			depth: depth,
			rootEventId: enabled
				? (parent?.rootEventId ?? eventId)
				: parent?.rootEventId,
			parentEventId: enabled ? eventId : parent?.parentEventId,
			resolveTreeRequest
		}

		// Track admission lifetime for `shutdown()` drain.
		let releaseAdmission: (() => void) | undefined
		let admitted = false
		if (!terminated) {
			admitted = true
			const done = new Promise<void>((resolve) => {
				releaseAdmission = resolve
			})
			activeOperations.add(done)
			void done.finally(() => activeOperations.delete(done))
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

		// Mutable handler-enrichment state for the primary event.
		const recorderTargets: AuditTarget[] = []
		let recorderChanges: AuditChanges | undefined
		let recorderReason: string | undefined
		let recorderMetadata: Record<string, unknown> | undefined
		let flushedSuccess = false
		let streamOpened = false
		let streamOpenSuppressed = false
		let streamOpenFailed = false
		let streamSettled = false

		const redactMetadata = (
			raw: Record<string, unknown> | undefined,
			phaseState: { failed: boolean; error: unknown }
		): Record<string, unknown> | undefined => {
			if (!raw) return undefined
			if (!redactor) return { ...raw }
			try {
				return redactPlainRecord(raw, redactor)
			} catch (err) {
				phaseState.failed = true
				phaseState.error = err
				reportError(err, [], routeInfo, 'redact', getState().logger)
				return undefined
			}
		}

		const redactChanges = (
			raw: AuditChanges | undefined,
			phaseState: { failed: boolean; error: unknown }
		): AuditChanges | undefined => {
			if (!raw) return undefined
			if (!redactor) return raw
			try {
				const out: AuditChanges = {}
				if (raw.before !== undefined) {
					out.before = redactPlainRecord(raw.before, redactor)
				}
				if (raw.after !== undefined) {
					out.after = redactPlainRecord(raw.after, redactor)
				}
				if (raw.diff !== undefined) {
					out.diff = raw.diff.map((entry) => {
						const segments = entry.path
							.replace(/^\//, '')
							.split('/')
							.map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
						const key = segments[segments.length - 1] ?? ''
						const dotted = segments.join('.')
						const maskVal = (val: unknown) =>
							redactor === defaultRedactor
								? defaultFieldRedactor(val, key, dotted)
								: redactor(val)
						return {
							path: entry.path,
							op: entry.op,
							...(entry.before !== undefined
								? { before: maskVal(entry.before) }
								: {}),
							...(entry.after !== undefined
								? { after: maskVal(entry.after) }
								: {})
						}
					})
				}
				return out
			} catch (err) {
				phaseState.failed = true
				phaseState.error = err
				reportError(err, [], routeInfo, 'redact', getState().logger)
				return undefined
			}
		}

		const redactInput = (
			raw: unknown,
			phaseState: { failed: boolean; error: unknown }
		): unknown => {
			if (!redactor) return raw
			try {
				return redactor(raw)
			} catch (err) {
				phaseState.failed = true
				phaseState.error = err
				reportError(err, [], routeInfo, 'redact', getState().logger)
				return undefined
			}
		}

		const buildEvent = async (buildParams: {
			id: string
			action: string
			outcome: AuditOutcome
			reasonCode?: string | undefined
			reason?: string | undefined
			streamPhase?: AuditStreamPhase | undefined
			parentOverride?: string | undefined
			rootOverride?: string | undefined
			adHoc?: AuditAdHocEvent<Record<string, unknown>> | undefined
			mode: AuditFailureMode
		}): Promise<{
			event: AuditEvent<Record<string, unknown>> | null
			failedError?: unknown
		}> => {
			const state = getState()
			const { context, input, span, logger, middlewarePassed, handlerEntered } =
				state
			const phaseState: { failed: boolean; error: unknown } = {
				failed: false,
				error: undefined
			}

			// 1. Resolve actor (+ optional tenantId)
			let actor: AuditActor = ANONYMOUS_ACTOR
			let tenantId: string | undefined
			try {
				const rawActor = config.resolveActor({
					procedure: procedureKey,
					name: routeName,
					meta,
					handlerStarted: handlerEntered,
					contextReady: middlewarePassed,
					context
				})
				const resolved = isPromiseLike(rawActor) ? await rawActor : rawActor
				if (resolved && typeof resolved === 'object') {
					if ('actor' in resolved && resolved.actor) {
						actor = resolved.actor
						tenantId = resolved.tenantId
					} else if ('id' in resolved && 'type' in resolved) {
						actor = resolved
					}
				}
			} catch (err) {
				phaseState.failed = true
				phaseState.error = err
				reportError(err, [], routeInfo, 'resolve', logger)
				if (buildParams.mode === 'closed') {
					return { event: null, failedError: err }
				}
			}
			if (buildParams.adHoc?.tenantId !== undefined) {
				tenantId = buildParams.adHoc.tenantId
			}

			// 2. Resolve request & correlation metadata (shared once across a nested call tree)
			const reqResolved = await resolveTreeRequest()
			if (reqResolved.error !== undefined) {
				phaseState.failed = true
				phaseState.error = reqResolved.error
				reportError(reqResolved.error, [], routeInfo, 'resolve', logger)
				if (buildParams.mode === 'closed') {
					return { event: null, failedError: reqResolved.error }
				}
			}
			const requestInfo = reqResolved.requestInfo
			const requestId = reqResolved.requestId
			const correlationId = resolveBaseCorrelationId()
			const trace = spanIdsOf(span)

			// 3. Resolve declarative route targets & metadata (only after middlewarePassed)
			const targets: AuditTarget[] = []
			let mergedMeta: Record<string, unknown> | undefined

			if (buildParams.adHoc) {
				targets.push(...normalizeTargets(buildParams.adHoc.targets))
				if (buildParams.adHoc.metadata) {
					mergedMeta = { ...buildParams.adHoc.metadata }
				}
			} else {
				if (routeAudit.mode === 'enabled' && middlewarePassed) {
					if (routeAudit.target !== undefined) {
						try {
							const rawTarget =
								typeof routeAudit.target === 'function'
									? routeAudit.target({ input, context })
									: routeAudit.target
							const resolvedTarget = isPromiseLike(rawTarget)
								? await rawTarget
								: rawTarget
							targets.push(...normalizeTargets(resolvedTarget))
						} catch (err) {
							phaseState.failed = true
							phaseState.error = err
							reportError(err, [], routeInfo, 'resolve', logger)
							if (buildParams.mode === 'closed') {
								return { event: null, failedError: err }
							}
						}
					}
					if (routeAudit.metadata !== undefined) {
						try {
							const rawMeta =
								typeof routeAudit.metadata === 'function'
									? routeAudit.metadata({ input, context })
									: routeAudit.metadata
							const resolvedMeta = isPromiseLike(rawMeta)
								? await rawMeta
								: rawMeta
							if (resolvedMeta && isPlainObject(resolvedMeta)) {
								mergedMeta = { ...resolvedMeta }
							}
						} catch (err) {
							phaseState.failed = true
							phaseState.error = err
							reportError(err, [], routeInfo, 'resolve', logger)
							if (buildParams.mode === 'closed') {
								return { event: null, failedError: err }
							}
						}
					}
				}
				if (recorderTargets.length > 0) targets.push(...recorderTargets)
				if (recorderMetadata) {
					mergedMeta = { ...mergedMeta, ...recorderMetadata }
				}
			}

			// 4. Redact metadata, changes, and opt-in input
			const safeMeta = redactMetadata(mergedMeta, phaseState)
			if (phaseState.failed && buildParams.mode === 'closed') {
				return { event: null, failedError: phaseState.error }
			}
			const rawChanges = buildParams.adHoc
				? buildParams.adHoc.changes
				: recorderChanges
			const safeChanges = redactChanges(rawChanges, phaseState)
			if (phaseState.failed && buildParams.mode === 'closed') {
				return { event: null, failedError: phaseState.error }
			}

			let capturedInput: unknown
			const hasCapturedInput =
				!buildParams.adHoc &&
				routeAudit.mode === 'enabled' &&
				routeAudit.captureInput &&
				middlewarePassed
			if (hasCapturedInput) {
				capturedInput = redactInput(input, phaseState)
				if (phaseState.failed && buildParams.mode === 'closed') {
					return { event: null, failedError: phaseState.error }
				}
			}

			const parentEventId = buildParams.parentOverride ?? parent?.parentEventId
			const rootEventId = buildParams.rootOverride ?? parent?.rootEventId
			const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
			const finalReason = buildParams.adHoc
				? buildParams.adHoc.reason
				: (buildParams.reason ?? recorderReason)

			const event: AuditEvent<Record<string, unknown>> = {
				schemaVersion: 1,
				eventId: buildParams.id,
				timestamp: new Date().toISOString(),
				action: buildParams.action,
				outcome: buildParams.outcome,
				...(buildParams.reasonCode !== undefined
					? { reasonCode: buildParams.reasonCode }
					: {}),
				...(finalReason !== undefined ? { reason: finalReason } : {}),
				actor,
				...(tenantId !== undefined ? { tenantId } : {}),
				targets,
				...(safeChanges !== undefined ? { changes: safeChanges } : {}),
				...(hasCapturedInput ? { input: capturedInput } : {}),
				channel,
				...(requestInfo !== undefined ? { request: requestInfo } : {}),
				correlation: {
					correlationId,
					...(requestId !== undefined ? { requestId } : {}),
					...(trace ? { traceId: trace.traceId, spanId: trace.spanId } : {}),
					...(rootEventId !== undefined ? { rootEventId } : {}),
					...(parentEventId !== undefined ? { parentEventId } : {}),
					depth
				},
				route: {
					name: routeName,
					procedure: procedureKey,
					stream,
					tags: [...tags],
					...(buildParams.streamPhase !== undefined
						? { streamPhase: buildParams.streamPhase }
						: {})
				},
				durationMs,
				handlerStarted: handlerEntered,
				...(safeMeta !== undefined ? { metadata: safeMeta } : {})
			}

			// 5. beforeEmit hook
			if (config.beforeEmit) {
				try {
					const transformed = config.beforeEmit(event)
					const finalEvent = isPromiseLike(transformed)
						? await transformed
						: transformed
					return { event: finalEvent }
				} catch (err) {
					reportError(err, [event], routeInfo, 'beforeEmit', logger)
					if (buildParams.mode === 'closed') {
						return { event: null, failedError: err }
					}
					return { event: null }
				}
			}

			return { event }
		}

		const dispatchEvents = async (
			events: readonly AuditEvent<Record<string, unknown>>[],
			options: {
				sink: AuditSinkFn<Record<string, unknown>>
				phase: AuditErrorPhase
				mode: AuditFailureMode
				alwaysThrow?: boolean
			}
		): Promise<void> => {
			if (events.length === 0) return
			if (terminated && !admitted) {
				const err = new ORPCError('SERVICE_UNAVAILABLE', {
					message: 'Audit runtime has shut down'
				})
				reportError(err, events, routeInfo, 'shutdown', getState().logger)
				if (options.alwaysThrow || options.mode === 'closed') throw err
				return
			}
			const writeTask = Promise.resolve().then(() => options.sink(events))
			try {
				await trackPromise(writeTask)
			} catch (err) {
				reportError(err, events, routeInfo, options.phase, getState().logger)
				if (options.alwaysThrow || options.mode === 'closed') {
					throw err
				}
			}
		}

		const routeAction =
			routeAudit.mode === 'enabled' ? routeAudit.action : routeName

		const buildAndDispatch = async (
			buildParams: Parameters<typeof buildEvent>[0],
			dispatch: {
				sink?: AuditSinkFn<Record<string, unknown>>
				phase?: AuditErrorPhase
				alwaysThrow?: boolean
			} = {}
		): Promise<AuditEvent<Record<string, unknown>> | undefined> => {
			const built = await buildEvent(buildParams)
			if (built.failedError !== undefined) throw built.failedError
			if (!built.event) return undefined
			await dispatchEvents([built.event], {
				sink: dispatch.sink ?? writeToSink,
				phase: dispatch.phase ?? 'sink',
				mode: buildParams.mode,
				...(dispatch.alwaysThrow ? { alwaysThrow: true } : {})
			})
			return built.event
		}

		const classifyErrorForAudit = (
			error: unknown,
			forceDenied = false
		): {
			shouldEmit: boolean
			denied: boolean
			reasonCode: string | undefined
		} => {
			let denied = forceDenied
			if (!denied) {
				try {
					denied = denialClassifier(error)
				} catch {
					denied = isDeniedAuditError(error)
				}
			}
			const reasonCode = errorCodeOf(error)
			if (enabled) return { shouldEmit: true, denied, reasonCode }
			const shouldEmit =
				denied &&
				shouldAuditDenial(routeAudit, {
					name: routeName,
					procedure: procedureKey,
					error,
					errorCode: reasonCode,
					handlerStarted: getState().handlerEntered
				})
			return { shouldEmit, denied, reasonCode }
		}

		const emitAdHoc = async (
			adHoc: AuditAdHocEvent<Record<string, unknown>>
		): Promise<void> => {
			await buildAndDispatch({
				id: globalThis.crypto.randomUUID(),
				action: adHoc.action,
				outcome: adHoc.outcome ?? 'success',
				reasonCode: adHoc.reasonCode,
				reason: adHoc.reason,
				adHoc,
				mode: failureMode
			})
		}

		const flushPrimary = async (
			customSink?: AuditSinkFn<Record<string, unknown>>
		): Promise<AuditEvent<Record<string, unknown>> | undefined> => {
			if (!enabled) {
				getState().logger.warn(
					'orpc-fn: audit.flush() called on a route that is not audited',
					{ operation: routeName }
				)
				return undefined
			}
			const isCustom = customSink !== undefined
			const flushMode: AuditFailureMode = isCustom ? 'closed' : failureMode
			const event = await buildAndDispatch(
				{
					id: eventId,
					action: routeAction,
					outcome: 'success',
					mode: flushMode
				},
				{
					...(customSink ? { sink: customSink } : {}),
					phase: 'flush',
					alwaysThrow: isCustom
				}
			)
			flushedSuccess = true
			return event
		}

		const warnDisabled = (method: string) => {
			getState().logger.warn(
				`orpc-fn: audit.${method}() called on a route that is not audited`,
				{ operation: routeName }
			)
		}

		const recorder: AuditRecorder<Record<string, unknown>> = {
			get enabled() {
				return enabled
			},
			eventId,
			get correlationId() {
				return resolveBaseCorrelationId()
			},
			target(target) {
				if (!enabled) {
					warnDisabled('target')
					return
				}
				recorderTargets.push(...normalizeTargets(target))
			},
			changes(changes) {
				if (!enabled) {
					warnDisabled('changes')
					return
				}
				recorderChanges = changes
			},
			reason(reason) {
				if (!enabled) {
					warnDisabled('reason')
					return
				}
				recorderReason = reason
			},
			metadata(fields) {
				if (!enabled) {
					warnDisabled('metadata')
					return
				}
				recorderMetadata = { ...recorderMetadata, ...fields }
			},
			emit: emitAdHoc,
			flush: flushPrimary
		}

		const detachedRecorder: AuditRecorder<Record<string, unknown>> = {
			enabled: false,
			eventId,
			get correlationId() {
				return resolveBaseCorrelationId()
			},
			target() {},
			changes() {},
			reason() {},
			metadata() {},
			emit: emitAdHoc,
			async flush() {
				return undefined
			}
		}

		const settle = async ({
			success,
			error
		}: {
			success: boolean
			error?: unknown
		}): Promise<void> => {
			if (rejectedAtAdmission) return
			if (success) {
				if (!enabled || flushedSuccess) return
				await buildAndDispatch({
					id: eventId,
					action: routeAction,
					outcome: 'success',
					mode: failureMode
				})
				return
			}

			const { shouldEmit, denied, reasonCode } = classifyErrorForAudit(error)
			if (!shouldEmit) return

			// If a `'success'` flush already persisted under `eventId`, allocate a fresh
			// `eventId` for the post-flush failure so deduplicating sinks keep both records.
			await buildAndDispatch({
				id: flushedSuccess ? globalThis.crypto.randomUUID() : eventId,
				action: routeAction,
				outcome: denied ? 'denied' : 'failed',
				reasonCode,
				mode: failureMode
			})
		}

		const suppressStreamOpen = (): void => {
			streamOpenSuppressed = true
		}

		const markStreamOpened = async (): Promise<void> => {
			if (streamOpened || streamOpenSuppressed) return
			streamOpened = true
			if (!enabled || flushedSuccess) return
			try {
				await buildAndDispatch({
					id: eventId,
					action: routeAction,
					outcome: 'success',
					streamPhase: 'open',
					mode: failureMode
				})
			} catch (err) {
				streamOpenFailed = true
				throw err
			}
		}

		const settleStream = async (
			error?: unknown,
			revoked = false
		): Promise<void> => {
			if (streamSettled || rejectedAtAdmission || streamOpenFailed) return
			streamSettled = true
			if (error === undefined) return

			const { shouldEmit, denied, reasonCode } = classifyErrorForAudit(
				error,
				revoked
			)
			if (!shouldEmit) return

			if (!streamOpened) {
				// Pre-open failure or `authFn` denial on first `.next()`.
				await buildAndDispatch({
					id: flushedSuccess ? globalThis.crypto.randomUUID() : eventId,
					action: routeAction,
					outcome: denied ? 'denied' : 'failed',
					reasonCode,
					mode: failureMode
				})
				return
			}

			// Mid-stream revocation or error: allocate a fresh event ID linked to the open event.
			await buildAndDispatch({
				id: globalThis.crypto.randomUUID(),
				action: routeAction,
				outcome: denied ? 'denied' : 'failed',
				reasonCode,
				streamPhase: denied || revoked ? 'revoked' : 'error',
				parentOverride: enabled ? eventId : parent?.parentEventId,
				rootOverride: enabled
					? (parent?.rootEventId ?? eventId)
					: parent?.rootEventId,
				mode: 'open'
			})
		}

		return {
			eventId,
			get correlationId() {
				return resolveBaseCorrelationId()
			},
			channel,
			depth,
			childChain,
			enabled,
			recorder,
			detachedRecorder,
			finish,
			checkAdmission,
			settle,
			markStreamOpened,
			suppressStreamOpen,
			settleStream
		}
	}

	const shutdown = (beforeDrain: () => Promise<void>): Promise<void> => {
		if (shutdownPromise) return shutdownPromise
		terminated = true
		shutdownPromise = (async () => {
			await beforeDrain()
			// Drain all already-admitted in-flight invocations and any writes they spawned.
			while (activeOperations.size > 0) {
				await Promise.allSettled([...activeOperations])
			}
			const shutdownRoute = { name: 'shutdown', procedure: 'internal' }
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

	return {
		beginInvocation,
		shutdown
	}
}
