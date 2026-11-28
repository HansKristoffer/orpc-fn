export type LogAttributes = Record<string, unknown>

/** The logger handlers receive. Any app logger with these four methods fits. */
export interface FnLogger {
	debug(message: string, attributes?: LogAttributes): void
	info(message: string, attributes?: LogAttributes): void
	warn(message: string, attributes?: LogAttributes): void
	error(message: string, attributes?: LogAttributes): void
}

const format = (scope: string, message: string, attributes?: LogAttributes) =>
	`[${scope}] ${message}${attributes ? ` ${JSON.stringify(attributes)}` : ''}`

const LOGGER_METHODS = new Set<PropertyKey>(['debug', 'info', 'warn', 'error'])
const protectedLoggers = new WeakMap<object, object>()

/**
 * Default logger: silent for `debug`/`info`, console for `warn`/`error`, so a
 * library default never floods stdout with one line per call. Inject your own
 * with `createFn({ logger })`.
 */
export function createDefaultLogger(scope: string): FnLogger {
	const logger: FnLogger = {
		debug() {},
		info() {},
		warn(message, attributes) {
			try {
				console.warn(format(scope, message, attributes))
			} catch {
				/* Telemetry must not replace a procedure outcome. */
			}
		},
		error(message, attributes) {
			try {
				console.error(format(scope, message, attributes))
			} catch {
				/* Telemetry must not replace a procedure outcome. */
			}
		}
	}
	protectedLoggers.set(logger, logger)
	return logger
}

/**
 * Protect `methods` on `target` so throwing telemetry never replaces a call's
 * outcome, while preserving extra properties/methods on `target`. Caches
 * `original -> proxy` in `cache` so singleton loggers pay zero per-call cost.
 */
export function protectTelemetry<T extends object>(
	target: T,
	methods: ReadonlySet<PropertyKey>,
	cache: WeakMap<object, object>
): T {
	const cached = cache.get(target)
	if (cached) return cached as T

	let bound: Map<PropertyKey, unknown> | undefined
	const proxy = new Proxy(target, {
		get(orig, key) {
			const value = Reflect.get(orig, key, orig)
			if (typeof value !== 'function') return value
			const existing = bound?.get(key)
			if (existing !== undefined) return existing
			const wrapped = methods.has(key)
				? (...args: unknown[]) => {
						try {
							return value.apply(orig, args)
						} catch {
							/* Telemetry must not replace a procedure outcome. */
						}
					}
				: value.bind(orig)
			bound ??= new Map()
			bound.set(key, wrapped)
			return wrapped
		}
	})
	cache.set(target, proxy)
	cache.set(proxy, proxy)
	return proxy
}

/** Protect telemetry calls while preserving application logger extensions. */
export function protectLogger<T extends FnLogger>(logger: T): T {
	return protectTelemetry(logger, LOGGER_METHODS, protectedLoggers)
}
