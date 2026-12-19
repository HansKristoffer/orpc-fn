import { beforeEach, describe, expect, mock, test } from 'bun:test'
import * as otel from '@opentelemetry/api'
import { call, DecoratedProcedure, ORPCError, os } from '@orpc/server'
import { getOpenAPIMeta, openapi } from '@orpc/openapi'
import { z } from 'zod'
import {
	completed,
	fn,
	type PublicContext,
	quiet,
	readMeta,
	user
} from '../tests/fixture.js'
import {
	createFn,
	type FnOutcome,
	isAbortError,
	isExpectedClientError,
	readFnMeta
} from './index.js'
import { memoryTransport } from './live/memory.js'
import { hasTag, listTools } from './mcp.js'

beforeEach(() => {
	completed.length = 0
})

describe('procedure selection', () => {
	const whoAmI = fn({
		name: 'test.whoAmI',
		handler: ({ context }) => context.user.email
	})

	test('defaults to the `default` builder and runs its middleware', async () => {
		await expect(call(whoAmI, undefined, { context: {} })).rejects.toThrow(
			ORPCError
		)
		await expect(
			call(whoAmI, undefined, { context: { user: user() } })
		).resolves.toBe('user@example.com')
	})

	test('procedure: picks a named builder', async () => {
		const open = fn({
			name: 'test.open',
			procedure: 'public',
			handler: ({ context }) => context.user?.id ?? 'anonymous'
		})
		await expect(call(open, undefined, { context: {} })).resolves.toBe(
			'anonymous'
		)
	})

	test('an unknown procedure key throws when the route is defined', () => {
		expect(() =>
			fn({
				name: 'test.unknown',
				// @ts-expect-error not a configured procedure
				procedure: 'nope',
				handler: () => 1
			})
		).toThrow('unknown procedure "nope"')
	})
})

describe('guards', () => {
	const handler = mock(async () => ({ ok: true }))
	const gated = fn({
		name: 'test.permission.gated',
		method: 'GET',
		permission: { admin: ['main'] },
		handler
	})

	test('runs the handler when the caller has the permission', async () => {
		const canPermission = mock(() => {})
		const context = { user: user({ canPermission }) }
		await expect(call(gated, undefined, { context })).resolves.toEqual({
			ok: true
		})
		expect(canPermission).toHaveBeenCalledWith({ admin: ['main'] })
	})

	test('rejects before the handler when the check throws', async () => {
		handler.mockClear()
		const context = {
			user: user({
				canPermission: mock(() => {
					throw new Error('FORBIDDEN')
				})
			})
		}
		await expect(call(gated, undefined, { context })).rejects.toThrow(
			'FORBIDDEN'
		)
		expect(handler).not.toHaveBeenCalled()
	})

	test('a guard only runs on routes that set its option', async () => {
		const plain = fn({ name: 'test.plain', handler: () => 'ok' })
		await expect(
			call(plain, undefined, { context: { user: user() } })
		).resolves.toBe('ok')
	})

	test('guard options are typed', () => {
		fn({
			name: 'test.permission.typed',
			// @ts-expect-error permission takes a requirement record
			permission: 'admin',
			handler: () => null
		})
	})
})

describe('handler params', () => {
	test('extras, logger, signal, call and context reach the handler', async () => {
		const callee = fn({
			name: 'test.callee',
			input: z.object({ n: z.number() }),
			handler: ({ input, context }) => ({
				doubled: input.n * 2,
				by: context.user.id
			})
		})
		const caller = fn({
			name: 'test.caller',
			handler: async ({ call, db, t, logger, signal }) => {
				logger.debug('calling')
				const result = await call(callee, { n: 21 })
				return {
					...result,
					sql: db.query('select 1'),
					greeting: t?.('hello'),
					hasSignal: signal instanceof AbortSignal
				}
			}
		})
		const abort = new AbortController()
		await expect(
			call(caller, undefined, {
				context: { user: user({ locale: 'da' }) },
				signal: abort.signal
			})
		).resolves.toEqual({
			doubled: 42,
			by: 'user-1',
			sql: 'select 1',
			greeting: 'da:hello',
			hasSignal: true
		})
	})

	test('a nested call stops when the signal is already aborted', async () => {
		const callee = fn({ name: 'test.never', handler: () => 'ran' })
		const caller = fn({
			name: 'test.abortingCaller',
			handler: ({ call }) => call(callee, undefined)
		})
		const abort = new AbortController()
		abort.abort()
		await expect(
			call(caller, undefined, {
				context: { user: user() },
				signal: abort.signal
			})
		).rejects.toThrow()
	})

	test('application context timing is not mutated', async () => {
		const timed = fn({ name: 'test.timed', handler: () => 'ok' })
		const context: PublicContext = { user: user(), timing: { queue_ms: 1 } }
		await call(timed, undefined, { context })
		expect(context.timing).toEqual({ queue_ms: 1 })
	})
})

describe('meta', () => {
	test('typed meta options are stored on the procedure', () => {
		const tool = fn({
			name: 'test.tool',
			summary: 'A tool',
			tags: ['external'],
			meta: { readOnly: true },
			handler: () => null
		})
		const meta = readMeta(tool)
		expect(meta.name).toBe('test.tool')
		expect(meta.procedure).toBe('protected')
		expect(meta.meta).toEqual({ readOnly: true })
		expect(meta.description).toBe('A tool')
		expect(meta.tags).toEqual(['external'])
	})

	test('route options are oRPC OpenAPI meta, merged with the builder', () => {
		const admin = createFn({
			procedures: {
				admin: os.meta(openapi({ tags: ['admin'], prefix: '/admin' }))
			},
			default: 'admin'
		})
		const route = admin.fn({
			name: 'admin.list',
			method: 'GET',
			path: '/items',
			summary: 'List items',
			tags: ['external'],
			handler: () => []
		})
		// What @orpc/openapi itself reads: generator, handlers and the docs.
		expect(getOpenAPIMeta(route)).toMatchObject({
			operationId: 'admin.list',
			method: 'GET',
			path: '/items',
			prefix: '/admin',
			summary: 'List items',
			tags: ['admin', 'external']
		})
		expect(admin.readMeta(route)).toMatchObject({
			method: 'GET',
			path: '/items',
			tags: ['admin', 'external']
		})
		expect(hasTag('admin')(route, ['list'])).toBe(true)
	})

	test('tool adapters refuse stacked input schemas they cannot describe', () => {
		const stacked = os
			.input(z.object({ a: z.string() }))
			.input(z.object({ b: z.string() }))
			.handler(() => null)
		expect(readFnMeta(stacked).inputSchema).toBeUndefined()
		expect(() => listTools({ stacked })).toThrow('stacks 2 schemas')
	})

	test('meta options and tags are typed', () => {
		fn({
			name: 'test.badMeta',
			// @ts-expect-error readOnly is a boolean
			meta: { readOnly: 'yes' },
			handler: () => null
		})
		expect(() =>
			fn({
				name: 'test.badTag',
				// @ts-expect-error tags come from createFn({ tags })
				tags: ['nope'],
				handler: () => null
			})
		).toThrow('unknown route tag')
	})

	test('meta survives procedures rebuilt by os.router()', () => {
		const tool = fn({
			name: 'test.rebuilt',
			meta: { readOnly: true },
			handler: () => 1
		})
		const rebuilt = os.meta(openapi({ prefix: '/v1' })).router({ tool }).tool
		expect(rebuilt).not.toBe(tool)
		expect(readFnMeta(rebuilt).name).toBe('test.rebuilt')
		expect(readFnMeta(rebuilt).meta).toEqual({ readOnly: true })
	})

	test('fn routes are DecoratedProcedures with working .meta(), .errors() and .use()', async () => {
		const route = fn({
			name: 'test.decorated',
			procedure: 'public',
			handler: () => 'ok'
		})
		expect(route).toBeInstanceOf(DecoratedProcedure)
		const withMeta = route.meta(openapi({ tags: ['extra'] }))
		expect(getOpenAPIMeta(withMeta)?.tags).toEqual(['extra'])
		expect(readFnMeta(withMeta).name).toBe('test.decorated')

		let mwRan = false
		const withMw = withMeta.errors({ EXTRA: {} }).use(async ({ next }) => {
			mwRan = true
			return next()
		})
		expect(await call(withMw, undefined, { context: {} })).toBe('ok')
		expect(mwRan).toBe(true)
	})

	test('procedures not made by fn() have no name', () => {
		const plain = os.handler(() => 1)
		expect(readFnMeta(plain).name).toBeUndefined()
		expect(readFnMeta(plain).description).toBe('')
	})

	test('factory readMeta preserves factory meta and procedure keys for erased procedures', () => {
		const route = fn({
			name: 'test.erased',
			procedure: 'public',
			meta: { readOnly: true },
			handler: () => 1
		})
		// Concrete route keeps exact procedure key ('public' | undefined).
		const concrete = readMeta(route)
		const exactKey: 'public' | undefined = concrete.procedure
		const exactMeta: boolean | undefined = concrete.meta.readOnly
		expect(exactKey).toBe('public')
		expect(exactMeta).toBe(true)

		// Erased AnyProcedure falls back to factory's meta & procedure key union.
		const erased = route as import('@orpc/server').AnyProcedure
		const fromErased = readMeta(erased)
		const keyUnion: 'public' | 'protected' | 'support' | undefined =
			fromErased.procedure
		const flag: boolean | undefined = fromErased.meta.readOnly
		// @ts-expect-error erased procedure key is narrowed to the factory's procedure keys
		const wrongKey: 'admin' | undefined = fromErased.procedure
		// @ts-expect-error erased meta follows the factory's meta contract
		const wrongMeta: string | undefined = fromErased.meta.readOnly
		void [wrongKey, wrongMeta]
		expect(keyUnion).toBe('public')
		expect(flag).toBe(true)
	})
})

describe('fn.completed', () => {
	test('onCompleted sees every call, success or not', async () => {
		const ok = fn({ name: 'test.ok', handler: () => 1 })
		const boom = fn({
			name: 'test.boom',
			handler: () => {
				throw new Error('boom')
			}
		})
		await call(ok, undefined, { context: { user: user() } })
		await expect(
			call(boom, undefined, { context: { user: user() } })
		).rejects.toThrow('boom')
		expect(completed).toEqual([
			{ name: 'test.ok', success: true },
			{ name: 'test.boom', success: false }
		])
	})

	test('expected errors log at warn, defects at error', async () => {
		const lines: Array<[string, Record<string, unknown> | undefined]> = []
		const log =
			(level: string) =>
			(message: string, attributes?: Record<string, unknown>) =>
				lines.push([`${level}:${message}`, attributes])
		const { fn } = createFn({
			procedures: { public: os.$context<PublicContext>() },
			default: 'public',
			logger: () => ({
				debug: log('debug'),
				info: log('info'),
				warn: log('warn'),
				error: log('error')
			}),
			onCompleted: ({ context }) => ({
				pool_waiting: 0,
				auth_ms: context.timing?.auth_ms
			})
		})
		const notFound = fn({
			name: 'test.notFound',
			handler: () => {
				throw new ORPCError('NOT_FOUND')
			}
		})
		const crash = fn({
			name: 'test.crash',
			handler: () => {
				throw new Error('db down')
			}
		})
		const fine = fn({ name: 'test.fine', handler: () => 1 })
		await call(fine, undefined, { context: { timing: { auth_ms: 2 } } })
		await call(notFound, undefined, { context: {} }).catch(() => {})
		await call(crash, undefined, { context: {} }).catch(() => {})
		expect(lines.map(([line]) => line)).toEqual([
			'info:fn.completed',
			'warn:fn.completed',
			'error:fn.completed'
		])
		expect(lines[0]?.[1]).toMatchObject({
			operation: 'test.fine',
			status: 'success',
			auth_ms: 2,
			pool_waiting: 0
		})
		expect(lines[2]?.[1]).toMatchObject({
			status: 'failed',
			error_type: 'Error',
			error_message: 'db down'
		})
	})

	test('singleton class loggers keep their this binding and reuse one proxy wrapper', async () => {
		class ClassLogger {
			readonly entries: string[] = []
			debug(msg: string) {
				this.entries.push(`debug:${msg}`)
			}
			info(msg: string) {
				this.entries.push(`info:${msg}`)
			}
			warn(msg: string) {
				this.entries.push(`warn:${msg}`)
			}
			error(msg: string) {
				this.entries.push(`error:${msg}`)
			}
		}
		const singleton = new ClassLogger()
		const seen: unknown[] = []
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => singleton
		})
		const ping = fn({
			name: 'ping',
			handler: ({ logger }) => {
				seen.push(logger)
				logger.info('hi')
				return 'ok'
			}
		})
		await call(ping, undefined, { context: {} })
		await call(ping, undefined, { context: {} })
		expect(seen[0]).toBe(seen[1])
		expect(singleton.entries).toEqual([
			'info:hi',
			'info:fn.completed',
			'info:hi',
			'info:fn.completed'
		])
	})

	test('mixed sync and async guards, dynamic resolvers and extras run in order', async () => {
		const order: string[] = []
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			guards: {
				syncGuard: (v: string) => {
					order.push(`sync:${v}`)
					return true
				},
				asyncGuard: async (v: string) => {
					await Promise.resolve()
					order.push(`async:${v}`)
					return v !== 'deny'
				}
			},
			extras: async () => {
				await Promise.resolve()
				order.push('sharedExtra')
				return { shared: 1 }
			},
			extrasByProcedure: {
				public: () => {
					order.push('scopedExtra')
					return { scoped: 2 }
				}
			}
		})
		const route = fn({
			name: 'mixed.pipeline',
			syncGuard: 'a',
			guardResolvers: {
				asyncGuard: async ({ input }) => {
					await Promise.resolve()
					order.push('resolver')
					return input.flag
				}
			},
			input: z.object({ flag: z.string() }),
			handler: ({ shared, scoped }) => {
				order.push('handler')
				return shared + scoped
			}
		})
		await expect(call(route, { flag: 'ok' }, { context: {} })).resolves.toBe(3)
		expect(order).toEqual([
			'sync:a',
			'resolver',
			'async:ok',
			'sharedExtra',
			'scopedExtra',
			'handler'
		])
		await expect(
			call(route, { flag: 'deny' }, { context: {} })
		).rejects.toThrow('Guard "asyncGuard" denied this call')
	})
})

describe('OpenTelemetry', () => {
	test('without otel, span is undefined and nothing crashes', async () => {
		const traced = fn({ name: 'test.noOtel', handler: ({ span }) => span })
		await expect(
			call(traced, undefined, { context: { user: user() } })
		).resolves.toBeUndefined()
	})

	test('with otel, every fn and nested call gets a span', async () => {
		const ended: string[] = []
		const attributes: Record<string, unknown> = {}
		const makeSpan = (name: string) => ({
			setAttribute: (key: string, value: unknown) => {
				attributes[`${name}|${key}`] = value
			},
			setStatus: () => {},
			recordException: () => {},
			end: () => ended.push(name)
		})
		const fakeOtel = {
			...otel,
			trace: {
				getTracer: () => ({
					startActiveSpan: (
						name: string,
						_options: unknown,
						run: (span: ReturnType<typeof makeSpan>) => unknown
					) => run(makeSpan(name)),
					startSpan: (name: string) => makeSpan(name)
				})
			}
		}
		const { fn } = createFn({
			procedures: { public: os.$context<PublicContext>() },
			default: 'public',
			otel: fakeOtel as unknown as typeof otel,
			spanAttributes: ({ context }) => ({ 'user.id': context.user?.id })
		})
		const inner = fn({ name: 'inner', handler: () => 1 })
		const outer = fn({
			name: 'outer',
			handler: ({ call, span }) => {
				span?.setAttribute('custom', true)
				return call(inner, undefined)
			}
		})
		await call(outer, undefined, { context: { user: user() } })
		expect(ended).toEqual(['inner', 'call: inner', 'outer'])
		expect(attributes['outer|fn.operation']).toBe('outer')
		expect(attributes['outer|user.id']).toBe('user-1')
		expect(attributes['outer|custom']).toBe(true)
		expect(attributes['call: inner|rpc.method']).toBe('inner')
	})
})

describe('createFn without a default procedure', () => {
	const { fn, createPubSub, fnLive } = createFn({
		procedures: {
			public: os.$context<PublicContext>(),
			protected: os
				.$context<PublicContext>()
				.use(({ context, next }) =>
					next({ context: { user: context.user ?? user() } })
				)
		},
		logger: () => ({ debug() {}, info() {}, warn() {}, error() {} })
	})

	test('every route must name its procedure', () => {
		// @ts-expect-error `procedure` is required without a default
		expect(() => fn({ name: 'test.noProcedure', handler: () => 1 })).toThrow(
			'"test.noProcedure" needs a procedure; createFn has no default'
		)
		expect(() =>
			// @ts-expect-error also for pub/sub
			createPubSub({
				authFn: true,
				name: 'test.noProcedurePubSub',
				channel: 'x',
				inputSchema: z.object({}),
				eventSchema: z.object({})
			})
		).toThrow('needs a procedure')
		expect(() =>
			// @ts-expect-error also for live queries
			fnLive({
				name: 'test.noProcedureLive',
				input: z.object({}),
				handler: () => 1,
				live: { channel: 'x', eventSchema: z.object({}) }
			})
		).toThrow('needs a procedure')
	})

	test('the named procedure types the context', async () => {
		const me = fn({
			name: 'test.me',
			procedure: 'protected',
			handler: ({ context }) => context.user.id
		})
		expect(await call(me, undefined, { context: {} })).toBe('user-1')
	})
})

describe('streaming routes', () => {
	const events: Array<{ name: string; success: boolean; durationMs: number }> =
		[]
	const ended: string[] = []
	const makeSpan = (name: string) => ({
		setAttribute: () => {},
		setStatus: () => {},
		recordException: () => {},
		end: () => ended.push(name)
	})
	const { fn } = createFn({
		procedures: { public: os.$context<PublicContext>() },
		default: 'public',
		logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
		otel: {
			...otel,
			trace: {
				getTracer: () => ({
					startActiveSpan: (
						name: string,
						_options: unknown,
						run: (span: ReturnType<typeof makeSpan>) => unknown
					) => run(makeSpan(name)),
					startSpan: (name: string) => makeSpan(name)
				})
			}
		} as unknown as typeof otel,
		onCompleted: ({ name, success, durationMs }) => {
			events.push({ name, success, durationMs })
		}
	})
	const ticks = fn({
		name: 'test.ticks',
		stream: true,
		handler: async function* () {
			yield 1
			await Bun.sleep(30)
			yield 2
		}
	})
	const broken = fn({
		name: 'test.broken',
		stream: true,
		handler: async function* () {
			yield 1
			throw new Error('mid-stream')
		}
	})

	beforeEach(() => {
		events.length = 0
		ended.length = 0
	})

	test('the span and fn.completed cover the whole stream', async () => {
		const stream = await call(ticks, undefined, { context: {} })
		expect(events).toEqual([])
		expect(ended).toEqual([])
		const values: unknown[] = []
		for await (const value of stream) values.push(value)
		expect(values).toEqual([1, 2])
		expect(events).toMatchObject([{ name: 'test.ticks', success: true }])
		expect(events[0]?.durationMs).toBeGreaterThanOrEqual(25)
		expect(ended).toEqual(['test.ticks'])
	})

	test('an error mid-stream is logged as a failure', async () => {
		const stream = await call(broken, undefined, { context: {} })
		expect((await stream.next()).value).toBe(1)
		await expect(stream.next()).rejects.toThrow('mid-stream')
		expect(events).toMatchObject([{ name: 'test.broken', success: false }])
		expect(ended).toEqual(['test.broken'])
	})

	test('a consumer stopping early completes the stream', async () => {
		const stream = await call(ticks, undefined, { context: {} })
		expect((await stream.next()).value).toBe(1)
		await stream.return(undefined)
		expect(events).toMatchObject([{ name: 'test.ticks', success: true }])
		expect(ended).toEqual(['test.ticks'])
	})
})

describe('stream steps run inside their span', async () => {
	const { AsyncLocalStorage } = await import('node:async_hooks')
	type FakeSpan = { name: string; parent: string | undefined }
	const storage = new AsyncLocalStorage<FakeSpan>()
	const spans: FakeSpan[] = []
	const tracingOtel = {
		...otel,
		context: {
			active: () => storage.getStore(),
			with: <T>(context: FakeSpan, fn: () => T) => storage.run(context, fn)
		},
		trace: {
			getTracer: () => ({
				startActiveSpan: (
					name: string,
					_options: unknown,
					run: (span: unknown) => unknown
				) => {
					const span = { name, parent: storage.getStore()?.name }
					spans.push(span)
					return storage.run(span, () =>
						run({
							setAttribute() {},
							setStatus() {},
							recordException() {},
							end() {}
						})
					)
				},
				startSpan: () => ({})
			})
		}
	} as unknown as typeof otel

	test('a nested call inside a stream is a child of the stream span', async () => {
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
			otel: tracingOtel
		})
		const inner = fn({ name: 'inner', handler: () => 1 })
		const outer = fn({
			name: 'outer',
			stream: true,
			handler: async function* ({ call }) {
				yield 0
				await Bun.sleep(1)
				yield await call(inner, undefined)
			}
		})
		const stream = await call(outer, undefined)
		const values: unknown[] = []
		for await (const value of stream) values.push(value)
		expect(values).toEqual([0, 1])
		expect(
			spans.map(({ name, parent }) => `${parent ?? '-'} > ${name}`)
		).toEqual(['- > outer', 'outer > call: inner', 'call: inner > inner'])
	})
})

describe('expected errors in logs and spans', () => {
	const capture = () => {
		const lines: Array<[string, Record<string, unknown> | undefined]> = []
		const log =
			(level: string) =>
			(_message: string, attributes?: Record<string, unknown>) =>
				lines.push([level, attributes])
		const logger = () => ({
			debug: log('debug'),
			info: log('info'),
			warn: log('warn'),
			error: log('error')
		})
		const spans: Array<{
			name: string
			status: { code: number; message?: string } | undefined
			exceptions: number
			attributes: Record<string, unknown>
		}> = []
		const makeSpan = (name: string) => {
			const span = {
				name,
				status: undefined as { code: number; message?: string } | undefined,
				exceptions: 0,
				attributes: {} as Record<string, unknown>
			}
			spans.push(span)
			return {
				setAttribute: (key: string, value: unknown) => {
					span.attributes[key] = value
				},
				setStatus: (status: { code: number; message?: string }) => {
					span.status = status
				},
				recordException: () => {
					span.exceptions++
				},
				end: () => {}
			}
		}
		const fakeOtel = {
			...otel,
			trace: {
				getTracer: () => ({
					startActiveSpan: (
						name: string,
						_options: unknown,
						run: (span: ReturnType<typeof makeSpan>) => unknown
					) => run(makeSpan(name)),
					startSpan: (name: string) => makeSpan(name)
				})
			}
		} as unknown as typeof otel
		return { lines, logger, spans, fakeOtel }
	}

	test('errorMessages none keeps failure classification without recording exception text', async () => {
		const { lines, logger, spans, fakeOtel } = capture()
		const secret = 'sensitive database detail'
		const defect = new Error(secret)
		const factory = createFn({
			procedures: { public: os },
			default: 'public',
			logger,
			otel: fakeOtel,
			errorMessages: 'none',
			onCompleted() {
				throw defect
			},
			spanAttributes() {
				throw defect
			},
			pubsub: {
				transport: {
					...memoryTransport(),
					publish: async () => {
						throw defect
					}
				}
			}
		})
		const child = factory.fn({
			name: 'doc.get',
			handler: () => {
				throw defect
			}
		})
		const parent = factory.fn({
			name: 'doc.read',
			handler: ({ call }) => call(child)
		})
		await expect(call(parent, undefined)).rejects.toBe(defect)
		const feed = factory.createPublisher({
			name: 'doc.feed',
			channel: 'docs',
			eventSchema: z.object({}),
			safePublish: true
		})
		await feed.publish({})
		expect(
			lines.some(
				([level, attrs]) => level === 'error' && attrs?.error_type === 'Error'
			)
		).toBe(true)
		expect(
			spans.some((span) => span.status?.code === otel.SpanStatusCode.ERROR)
		).toBe(true)
		expect(spans.every((span) => span.exceptions === 0)).toBe(true)
		expect(JSON.stringify({ lines, spans })).not.toContain(secret)
		await factory.shutdown()
	})
	test('an expected error logs its code, keeps its text out of the span, and errorMessages hides it from the log', async () => {
		const { lines, logger, spans, fakeOtel } = capture()
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger,
			otel: fakeOtel,
			errorMessages: 'unexpected'
		})
		const notFound = fn({
			name: 'doc.get',
			handler: () => {
				throw new ORPCError('NOT_FOUND', { message: 'No document /secret.md' })
			}
		})
		const crash = fn({
			name: 'doc.crash',
			handler: () => {
				throw new Error('db down')
			}
		})
		await call(notFound, undefined).catch(() => {})
		await call(crash, undefined).catch(() => {})
		expect(lines[0]).toEqual([
			'warn',
			expect.objectContaining({ error_code: 'NOT_FOUND' })
		])
		expect(JSON.stringify(lines[0])).not.toContain('secret')
		expect(lines[1]?.[1]).toMatchObject({ error_message: 'db down' })
		const [expected, unexpected] = spans
		expect(expected?.attributes['fn.error_code']).toBe('NOT_FOUND')
		expect(expected?.status).toBeUndefined()
		expect(expected?.exceptions).toBe(0)
		expect(unexpected?.status).toEqual({
			code: otel.SpanStatusCode.ERROR,
			message: 'db down'
		})
		expect(unexpected?.exceptions).toBe(1)
	})

	test('the default keeps the message of expected errors in the log', async () => {
		const { lines, logger } = capture()
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger
		})
		const refused = fn({
			name: 'doc.refused',
			handler: () => {
				throw new ORPCError('FORBIDDEN', { message: 'Not yours' })
			}
		})
		await call(refused, undefined).catch(() => {})
		expect(lines[0]?.[1]).toMatchObject({
			error_code: 'FORBIDDEN',
			error_message: 'Not yours'
		})
	})

	test('an error the factory classifies as expected is expected everywhere', async () => {
		class DomainError extends Error {}
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			isExpectedError: (error) => error instanceof DomainError
		})
		const error = new DomainError('archived')
		const route = fn({
			name: 'doc.archived',
			handler: () => {
				throw error
			}
		})
		await call(route, undefined).catch(() => {})
		expect(isExpectedClientError(error)).toBe(true)
		expect(isExpectedClientError(new DomainError('other'))).toBe(false)
	})

	test('an error that breaks classification still reaches the caller, with or without otel', async () => {
		const { lines, logger, fakeOtel } = capture()
		const hostile = {
			get name(): string {
				throw new Error('name getter broke')
			}
		}
		for (const otelApi of [undefined, fakeOtel]) {
			const { fn } = createFn({
				procedures: { public: os },
				default: 'public',
				logger,
				otel: otelApi
			})
			const route = fn({
				name: 'doc.hostile',
				handler: () => {
					throw hostile
				}
			})
			expect(await call(route, undefined).catch((error) => error)).toBe(hostile)
		}
		expect(lines.map(([level]) => level)).toEqual(['error', 'error'])
	})

	test('separates aborted cancellations from expected errors and defects across logs, spans and nested calls', async () => {
		const { lines, logger, spans, fakeOtel } = capture()
		const outcomes: Array<{
			name: string
			success: boolean
			outcome: FnOutcome
		}> = []
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger,
			otel: fakeOtel,
			errorMessages: 'unexpected',
			// Custom rule that only knows about DomainError — aborts still classify as 'aborted'.
			isExpectedError: (error) =>
				error instanceof ORPCError && error.code === 'NOT_FOUND',
			onCompleted: ({ name, success, outcome }) => {
				outcomes.push({ name, success, outcome })
			}
		})

		const child = fn({
			name: 'doc.child',
			handler: () => 'ok'
		})
		const parent = fn({
			name: 'doc.parent',
			handler: ({ call: nestedCall }) => nestedCall(child, undefined)
		})
		const ok = fn({ name: 'doc.ok', handler: () => 'ok' })
		const missing = fn({
			name: 'doc.missing',
			handler: () => {
				throw new ORPCError('NOT_FOUND', { message: 'hidden' })
			}
		})
		const timedOut = fn({
			name: 'doc.timeout',
			handler: ({ signal }) => {
				signal?.throwIfAborted()
				return 'ok'
			}
		})
		const crashedWhileAborted = fn({
			name: 'doc.crashAborted',
			handler: () => {
				throw new Error('db down')
			}
		})

		await call(ok, undefined)
		await call(missing, undefined).catch(() => {})

		// Custom object abort reason propagated through nested call().
		const objectReason = new Error('user navigated away')
		const acObj = new AbortController()
		acObj.abort(objectReason)
		expect(
			await call(parent, undefined, { signal: acObj.signal }).catch((e) => e)
		).toBe(objectReason)

		// Primitive abort reason.
		const acPrim = new AbortController()
		acPrim.abort('client_left')
		expect(
			await call(timedOut, undefined, { signal: acPrim.signal }).catch((e) => e)
		).toBe('client_left')

		// TimeoutError on an aborted signal stays a defect.
		const timeoutErr = new DOMException('timed out', 'TimeoutError')
		const acTimeout = new AbortController()
		acTimeout.abort(timeoutErr)
		expect(
			await call(timedOut, undefined, { signal: acTimeout.signal }).catch(
				(e) => e
			)
		).toBe(timeoutErr)

		// Unrelated crash thrown while signal is aborted stays a defect.
		const acCrash = new AbortController()
		acCrash.abort()
		expect(
			await call(crashedWhileAborted, undefined, {
				signal: acCrash.signal
			}).catch((e) => e)
		).toBeInstanceOf(Error)

		expect(outcomes).toEqual([
			{ name: 'doc.ok', success: true, outcome: 'success' },
			{ name: 'doc.missing', success: false, outcome: 'expected' },
			{ name: 'doc.parent', success: false, outcome: 'aborted' },
			{ name: 'doc.timeout', success: false, outcome: 'aborted' },
			{ name: 'doc.timeout', success: false, outcome: 'defect' },
			{ name: 'doc.crashAborted', success: false, outcome: 'defect' }
		])

		// Log levels and statuses: info/success, warn/failed, info/aborted (×2), error/failed (×2).
		expect(lines.map(([level, attrs]) => [level, attrs?.status])).toEqual([
			['info', 'success'],
			['warn', 'failed'],
			['info', 'aborted'],
			['info', 'aborted'],
			['error', 'failed'],
			['error', 'failed']
		])
		// errorMessages: 'unexpected' hides messages on expected errors AND aborts, keeps them on defects.
		expect(lines[2]?.[1]).not.toHaveProperty('error_message')
		expect(lines[3]?.[1]).not.toHaveProperty('error_message')
		expect(lines[4]?.[1]).toMatchObject({ error_message: 'timed out' })
		expect(lines[5]?.[1]).toMatchObject({ error_message: 'db down' })

		// Spans: both parent SERVER span and child `call: doc.child` INTERNAL span mark fn.aborted with unset status.
		const parentSpan = spans.find((s) => s.name === 'doc.parent')
		const childCallSpan = spans.find((s) => s.name === 'call: doc.child')
		expect(parentSpan?.status).toBeUndefined()
		expect(parentSpan?.exceptions).toBe(0)
		expect(parentSpan?.attributes['fn.aborted']).toBe(true)
		expect(childCallSpan?.status).toBeUndefined()
		expect(childCallSpan?.exceptions).toBe(0)
		expect(childCallSpan?.attributes['fn.aborted']).toBe(true)

		// Primitive abort span also stays unset with fn.aborted = true.
		const timeoutSpans = spans.filter((s) => s.name === 'doc.timeout')
		expect(timeoutSpans[0]?.status).toBeUndefined()
		expect(timeoutSpans[0]?.exceptions).toBe(0)
		expect(timeoutSpans[0]?.attributes['fn.aborted']).toBe(true)
		// TimeoutError span is a real ERROR defect.
		expect(timeoutSpans[1]?.status).toEqual({
			code: otel.SpanStatusCode.ERROR,
			message: 'timed out'
		})
		expect(timeoutSpans[1]?.exceptions).toBe(1)

		// Factory remembered the custom abort reason across boundaries.
		expect(isAbortError(objectReason)).toBe(true)
		expect(isExpectedClientError(objectReason)).toBe(true)
		expect(isAbortError(new Error('unrelated'))).toBe(false)
	})

	test('default logger stays silent on aborted calls and respects middleware-overridden signals', async () => {
		const warnSpy = mock(() => {})
		const errorSpy = mock(() => {})
		const originalWarn = console.warn
		const originalError = console.error
		console.warn = warnSpy
		console.error = errorSpy
		try {
			const innerController = new AbortController()
			const innerReason = new Error('inner cancelled')
			const derivedBuilder = os.use(({ next }) =>
				next({ signal: innerController.signal })
			)
			const outcomes: FnOutcome[] = []
			const { fn } = createFn({
				procedures: { derived: derivedBuilder },
				default: 'derived',
				onCompleted: ({ outcome }) => {
					outcomes.push(outcome)
				}
			})
			const route = fn({
				name: 'doc.derivedAbort',
				handler: ({ signal }) => {
					innerController.abort(innerReason)
					signal?.throwIfAborted()
					return 'ok'
				}
			})
			expect(await call(route, undefined).catch((e) => e)).toBe(innerReason)
			expect(outcomes).toEqual(['aborted'])
			expect(warnSpy).not.toHaveBeenCalled()
			expect(errorSpy).not.toHaveBeenCalled()
		} finally {
			console.warn = originalWarn
			console.error = originalError
		}
	})
})

describe('route policy and guard metadata', () => {
	test('readMeta returns the guard values and resolver-driven guards', () => {
		const { fn, readMeta } = createFn({
			procedures: { public: os, protected: os.$context<{ userId: string }>() },
			guards: {
				permission: (_value: 'read' | 'write' | 'authenticated') => {},
				flags: (_value: string[]) => {}
			}
		})
		const route = fn({
			name: 'deal.get',
			procedure: 'protected',
			permission: 'read',
			guardResolvers: { flags: () => ['deals'] },
			handler: () => 1
		})
		const meta = readMeta(route)
		expect(meta.guards).toEqual({ permission: 'read' })
		expect(meta.dynamicGuards).toEqual(['flags'])
		const permission: 'read' | 'write' | 'authenticated' | undefined =
			meta.guards.permission
		void permission
	})

	test('routePolicy sees every route kind at definition and may reject it', () => {
		const seen: string[] = []
		const { fn, fnLive, createPubSub } = createFn({
			procedures: { public: os, protected: os.$context<{ userId: string }>() },
			guards: { permission: (_value: string) => {} },
			pubsub: { transport: memoryTransport() },
			routePolicy: ({ name, procedure, guards, dynamicGuards }) => {
				seen.push(name)
				if (
					procedure === 'protected' &&
					!('permission' in guards) &&
					!dynamicGuards.includes('permission')
				)
					throw new Error(`${name}: declare permission`)
			}
		})
		expect(() =>
			fn({ name: 'open.route', procedure: 'protected', handler: () => 1 })
		).toThrow('open.route: declare permission')
		fn({
			name: 'ok.route',
			procedure: 'protected',
			permission: 'x',
			handler: () => 1
		})
		fnLive({
			name: 'live.route',
			procedure: 'protected',
			permission: 'x',
			input: z.object({}),
			handler: () => 1,
			live: { eventSchema: z.object({}), channel: 'c' }
		})
		createPubSub({
			name: 'bus.route',
			procedure: 'public',
			authFn: true,
			channel: 'c',
			inputSchema: z.object({}),
			eventSchema: z.object({})
		})
		expect(seen).toEqual([
			'open.route',
			'ok.route',
			'live.route',
			'live.route.live',
			'bus.route'
		])
	})
})

describe('createTestCall', () => {
	test('runs guards and schemas, and replaces extras through nested calls', async () => {
		const { fn, createTestCall } = createFn({
			procedures: { public: os.$context<{ admin: boolean }>() },
			default: 'public',
			logger: () => quiet,
			extras: () => ({ db: { name: 'real' } }),
			guards: {
				admin: (_value: true, { context }) =>
					(context as { admin: boolean }).admin
			}
		})
		const inner = fn({ name: 'inner', handler: ({ db }) => db.name })
		const outer = fn({
			name: 'outer',
			admin: true,
			input: z.object({ id: z.string() }),
			handler: ({ call }) => call(inner)
		})
		const fake = { db: { name: 'fake' } }
		await expect(
			createTestCall({ admin: true }, { extras: fake })(outer, { id: '1' })
		).resolves.toBe('fake')
		await expect(
			createTestCall({ admin: false }, { extras: fake })(outer, { id: '1' })
		).rejects.toThrow('denied')
		await expect(
			// @ts-expect-error the input schema still applies
			createTestCall({ admin: true }, { extras: fake })(outer, { id: 1 })
		).rejects.toThrow('Input validation failed')
	})
})

describe('startup and route validation', () => {
	test('createFn rejects unknown or non-function extrasByProcedure entries', () => {
		expect(() =>
			createFn({
				procedures: { public: os },
				default: 'public',
				extrasByProcedure: { unknown: () => ({}) } as never
			})
		).toThrow('unknown procedure')
		expect(() =>
			createFn({
				procedures: { public: os },
				default: 'public',
				extrasByProcedure: { public: 123 } as never
			})
		).toThrow('must be a function')
	})

	test('undefined entries in guardResolvers are skipped like static guards', async () => {
		let guardCalls = 0
		const { fn } = createFn({
			procedures: { public: os },
			default: 'public',
			logger: () => quiet,
			guards: {
				flag: (_v: string) => {
					guardCalls++
				}
			}
		})
		const route = fn({
			name: 'test.undefResolver',
			guardResolvers: { flag: undefined } as never,
			handler: () => 'ok'
		})
		expect(await call(route, undefined)).toBe('ok')
		expect(guardCalls).toBe(0)
	})

	test('renderStreamManifest rejects invalid JS identifier export names', async () => {
		const { renderStreamManifest } = await import('./router.js')
		expect(() =>
			renderStreamManifest([], { format: 'ts', name: '123bad' })
		).toThrow('valid JavaScript identifier')
		expect(() =>
			renderStreamManifest([], { format: 'ts', name: 'x = 1; evil()' })
		).toThrow('valid JavaScript identifier')
	})
})

test('requiredGuardValues refuses missing resolved decisions and leaves other guards optional', async () => {
	const config = {
		procedures: { staff: os },
		guards: {
			permission: (_value: string) => {},
			flag: (_value: string) => false
		},
		logger: () => quiet
	}
	const factory = createFn({ ...config, requiredGuardValues: ['permission'] })
	expect(() =>
		createFn({ ...config, requiredGuardValues: ['typo'] as never })
	).toThrow('configured guards')
	expect(() =>
		createFn({ ...config, requiredGuardValues: 'permission' as never })
	).toThrow('array')
	const base = {
		name: 'staff.check',
		procedure: 'staff',
		handler: () => true
	} as const
	expect(() => factory.fn({ ...base, permission: undefined as never })).toThrow(
		'requires a value'
	)
	expect(() =>
		factory.fn({ ...base, guardResolvers: { permission: undefined as never } })
	).toThrow('must be a function')
	for (const permission of [() => undefined, async () => undefined]) {
		const child = factory.fn({
			...base,
			guardResolvers: { permission: permission as never }
		})
		const parent = factory.fn({
			...base,
			name: 'staff.parent',
			handler: ({ call }) => call(child)
		})
		await expect(call(parent, undefined)).rejects.toMatchObject({
			code: 'FORBIDDEN'
		})
	}
	const ok = factory.fn({
		...base,
		guardResolvers: { permission: () => 'staff.read', flag: () => undefined }
	})
	expect(await call(ok, undefined)).toBe(true)
})
