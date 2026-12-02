import type {
	BuilderLike,
	CurrentContextOf,
	InitialContextOf,
	MaybePromise
} from '../types.js'

export type AuditActorType =
	| 'user'
	| 'service'
	| 'api_key'
	| 'system'
	| 'anonymous'
	| (string & {})

export type AuditImpersonator = {
	id: string
	type?: AuditActorType
	displayName?: string
	/** Support ticket, break-glass approval, or justification reference. */
	reason?: string
}

export type AuditActor = {
	id: string
	type: AuditActorType
	displayName?: string
	roles?: readonly string[]
	/** Real principal when acting on behalf of `actor` (support/admin impersonation). */
	impersonator?: AuditImpersonator
}

export type AuditTarget = {
	type: string
	id: string
	name?: string
	tenantId?: string
}

export type AuditOutcome = 'success' | 'denied' | 'failed'

export type AuditFailureMode = 'open' | 'closed'

export type AuditErrorPhase =
	| 'resolve'
	| 'redact'
	| 'beforeEmit'
	| 'sink'
	| 'flush'
	| 'shutdown'

export type AuditChannel =
	| 'rpc'
	| 'openapi'
	| 'mcp'
	| 'mastra'
	| 'cli'
	| 'internal'
	| (string & {})

export type AuditFieldChange = {
	/** RFC 6901 JSON Pointer path (e.g. '/role', '/settings/mfa'). */
	path: string
	op: 'add' | 'remove' | 'replace'
	before?: unknown
	after?: unknown
}

export type AuditChanges = {
	before?: Record<string, unknown>
	after?: Record<string, unknown>
	diff?: readonly AuditFieldChange[]
}

export type AuditRequestInfo = {
	ip?: string
	userAgent?: string
	/** Keyed hash of a session or token ID; never raw tokens or cookies. */
	sessionHash?: string
	method?: string
	path?: string
}

export type AuditCorrelation = {
	/** Shared correlation ID across an inbound request (including batches) and nested `call()` tree. */
	correlationId: string
	/** Inbound request ID if provided/resolved (e.g. `x-request-id`). */
	requestId?: string
	/** Active valid OpenTelemetry trace ID (omits all-zero noop IDs). */
	traceId?: string
	/** Active valid OpenTelemetry span ID (omits all-zero noop IDs). */
	spanId?: string
	/** Outermost audited ancestor's event ID in a nested call chain. */
	rootEventId?: string
	/** Nearest audited ancestor's event ID (or the open event ID for stream revocation/error events). */
	parentEventId?: string
	/** 0 for top-level entry calls, 1+ for nested `call()`. */
	depth: number
}

export type AuditStreamPhase = 'open' | 'revoked' | 'error'

export type AuditEvent<
	TMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	schemaVersion: 1
	eventId: string
	/** UTC ISO-8601 timestamp (`new Date().toISOString()`). */
	timestamp: string
	/** Explicit route `audit.action` or route `name`. */
	action: string
	outcome: AuditOutcome
	/** Machine-readable error/denial code (e.g. 'FORBIDDEN', 'UNAUTHORIZED', 'BAD_REQUEST'). */
	reasonCode?: string
	/** Optional human/business justification. */
	reason?: string
	actor: AuditActor
	tenantId?: string
	targets: readonly AuditTarget[]
	changes?: AuditChanges
	/** Present only when `captureInput: true` is opted in (after redaction). */
	input?: unknown
	channel: AuditChannel
	request?: AuditRequestInfo
	correlation: AuditCorrelation
	route: {
		name: string
		procedure: string
		stream: boolean
		tags: readonly string[]
		streamPhase?: AuditStreamPhase
	}
	durationMs: number
	/** True only when the route's handler function actually began executing (false on auth, validation, or guard denials). */
	handlerStarted: boolean
	metadata?: Partial<TMeta>
}

export type AuditSinkFn<
	TMeta extends Record<string, unknown> = Record<string, unknown>
> = (events: readonly AuditEvent<TMeta>[]) => MaybePromise<void>

export type AuditSinkObject<
	TMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	write: AuditSinkFn<TMeta>
	flush?: () => MaybePromise<void>
	close?: () => MaybePromise<void>
}

export type AuditSink<
	TMeta extends Record<string, unknown> = Record<string, unknown>
> = AuditSinkFn<TMeta> | AuditSinkObject<TMeta>

export type AuditDenialPredicate = (params: {
	name: string
	procedure: string
	error: unknown
	errorCode: string | undefined
	handlerStarted: boolean
}) => boolean

export type AuditRawRequest = {
	headers?: Headers
	method?: string
	path?: string
	/** Socket peer address (populated on Node; undefined on Fetch/non-HTTP). */
	remoteAddress?: string
}

export type AuditConfig<
	TProcedures extends Record<string, BuilderLike>,
	TMeta extends object,
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	/** Destination for finalized audit events. Awaited before settling. */
	sink: AuditSink<TAuditMeta>
	/**
	 * Mandatory gap-alerting hook (ISO 27001 A.8.16): called whenever any audit
	 * stage fails. Exceptions thrown by `onError` itself are caught and logged.
	 */
	onError: (
		error: unknown,
		context: {
			events: readonly AuditEvent<TAuditMeta>[]
			route: { name: string; procedure: string }
			phase: AuditErrorPhase
		}
	) => void
	/**
	 * Resolve actor (and optional impersonator/tenant) from context.
	 * `contextReady` is `true` once builder middleware passed (narrowed `CurrentContextOf`,
	 * including during guard denials and handler execution) and `false` when builder
	 * middleware or input validation threw before the handler shell (`InitialContextOf`).
	 * Return undefined to emit `{ id: 'anonymous', type: 'anonymous' }`.
	 */
	resolveActor: (
		params: {
			[K in keyof TProcedures & string]: {
				procedure: K
				name: string
				meta: Partial<TMeta>
				/** True only when the handler body itself began executing (false on guard/auth/input denials). */
				handlerStarted: boolean
			} & (
				| { contextReady: true; context: CurrentContextOf<TProcedures[K]> }
				| { contextReady: false; context: InitialContextOf<TProcedures[K]> }
			)
		}[keyof TProcedures & string]
	) => MaybePromise<
		{ actor: AuditActor; tenantId?: string } | AuditActor | undefined
	>
	/** Extract IP, userAgent, hashed session, correlation/requestId from request metadata. */
	resolveRequest?: (params: {
		context: unknown
		request: AuditRawRequest | undefined
		channel: AuditChannel
	}) => MaybePromise<
		| (AuditRequestInfo & { correlationId?: string; requestId?: string })
		| undefined
	>
	/** Typed contract for `event.metadata`: `metadata: defineMeta<AppAuditMeta>()`. */
	metadata?: TAuditMeta
	/** Default failure behavior when auditing fails. Default: `'open'`. */
	onFailure?: AuditFailureMode
	/**
	 * Audit auth/permission denials on routes without `audit: true` (SOC 2 CC6).
	 * Default: `true`. Pass `false` or a predicate to filter noisy routes.
	 */
	auditDenials?: boolean | AuditDenialPredicate
	/** Classify which errors count as `outcome: 'denied'`. Default: `isDeniedAuditError`. */
	isDeniedError?: (error: unknown) => boolean
	/**
	 * Redactor applied to opt-in `input`, `changes`, and `metadata` before emit.
	 * Default: built-in `DEFAULT_REDACTED_KEYS` redactor. Pass `false` to disable.
	 * For top-level `metadata` and `changes.before`/`after` records, redaction runs
	 * per key and validates the result remains a plain record (reporting `phase: 'redact'`
	 * otherwise).
	 */
	redact?: ((value: unknown) => unknown) | false
	/** Last-mile transform or filter before sink write; return `null` to drop an event. */
	beforeEmit?: (
		event: AuditEvent<TAuditMeta>
	) => MaybePromise<AuditEvent<TAuditMeta> | null>
	/** Default nested `call()` policy. Default: `'emit'`. */
	nested?: 'emit' | 'skip'
}

export type AuditTargetInput = AuditTarget | readonly AuditTarget[]

export type RouteAuditConfig<
	TInput = unknown,
	TContext = unknown,
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	enabled?: true
	/** Override canonical action name (default: route `name`). */
	action?: string
	/** Override factory `onFailure` for this route. */
	onFailure?: AuditFailureMode
	/** Override factory `nested` behavior (`'skip'` recommended for helpers called inside parent DB transactions). */
	nested?: 'emit' | 'skip'
	/** Opt-in input capture (never captured by default); passed through factory `redact` (default redactor if omitted). */
	captureInput?: boolean
	/** Declarative target or `{ input, context }` resolver (runs only after middleware & input validation pass). */
	target?:
		| AuditTargetInput
		| ((params: {
				input: TInput
				context: TContext
		  }) => MaybePromise<AuditTargetInput | undefined>)
	/** Declarative metadata or `{ input, context }` resolver (runs only after middleware & input validation pass). */
	metadata?:
		| Partial<TAuditMeta>
		| ((params: {
				input: TInput
				context: TContext
		  }) => MaybePromise<Partial<TAuditMeta> | undefined>)
}

export type RouteAuditDisabled = {
	enabled: false
	/** Compliance justification recorded in `readFnMeta` and `audit-manifest`. */
	reason?: string
	/** Set `false` to suppress `auditDenials` on this route (e.g. session-probe routes). */
	auditDenials?: boolean
}

export type RouteAuditOption<
	TInput = unknown,
	TContext = unknown,
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>
> =
	| boolean
	| RouteAuditConfig<TInput, TContext, TAuditMeta>
	| RouteAuditDisabled

export type AuditAdHocEvent<
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	action: string
	outcome?: AuditOutcome
	reasonCode?: string
	reason?: string
	targets?: AuditTargetInput
	changes?: AuditChanges
	tenantId?: string
	metadata?: Partial<TAuditMeta>
}

export type AuditRecorder<
	TAuditMeta extends Record<string, unknown> = Record<string, unknown>
> = {
	/** True when this route opted into auditing (false on unaudited routes and `fnLive` reruns). */
	readonly enabled: boolean
	/** Stable pre-allocated event ID for this invocation's primary outcome. */
	readonly eventId: string
	/** Active correlation ID for this invocation tree. */
	readonly correlationId: string
	/** Append one or more targets to the primary event. */
	target: (target: AuditTargetInput) => void
	/** Set before/after state or field diff on the primary event. */
	changes: (changes: AuditChanges) => void
	/** Set human/business justification on the primary event. */
	reason: (reason: string) => void
	/** Shallow-merge fields into `event.metadata`. */
	metadata: (fields: Partial<TAuditMeta>) => void
	/** Emit an ad-hoc correlated event (with its own fresh `eventId`) through the factory sink (works even when `enabled === false`). */
	emit: (event: AuditAdHocEvent<TAuditMeta>) => Promise<void>
	/**
	 * Finalize and persist the primary `'success'` event now; call as the final
	 * step inside an app DB transaction with a transaction-bound `txSink`.
	 * - Reuses the stable `eventId` across same-outcome DB transaction retries.
	 * - If a custom `txSink` rejects, ALWAYS calls `onError` (`phase: 'flush'`)
	 *   and rethrows even in `'open'` mode so the transaction rolls back.
	 * - Skips the default sink when the handler and output validation succeed.
	 * - If the handler or output validation throws afterward, the pipeline emits
	 *   a `'failed'`/`'denied'` event to the default sink with a fresh `eventId`.
	 */
	flush: (
		sink?: AuditSinkFn<TAuditMeta>
	) => Promise<AuditEvent<TAuditMeta> | undefined>
}

/** Serializable audit declaration stored in procedure meta and exposed to `routePolicy` and manifests. */
export type StoredAuditMeta =
	| {
			enabled: true
			action: string
			onFailure?: AuditFailureMode
			nested?: 'emit' | 'skip'
			captureInput?: boolean
	  }
	| {
			enabled: false
			reason?: string
			auditDenials?: boolean
	  }
