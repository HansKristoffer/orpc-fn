import { describe, expect, test } from 'bun:test'
import { TimeoutError } from '@orpc/client'
import { ORPCError } from '@orpc/server'
import {
	errorStatusOf,
	isAbortError,
	isExpectedClientError
} from './expected-client-error.js'

describe('isExpectedClientError', () => {
	test('treats a 4xx ORPCError as an expected client error', () => {
		const notFound = new ORPCError('NOT_FOUND', {
			message: 'Support session not found'
		})
		expect(isExpectedClientError(notFound)).toBe(true)
	})

	test('treats a 5xx ORPCError as a server fault', () => {
		const serverError = new ORPCError('INTERNAL_SERVER_ERROR', {
			message: 'boom'
		})
		expect(isExpectedClientError(serverError)).toBe(false)
	})

	test('treats a client disconnect abort as an expected client error', () => {
		const disconnect = new DOMException(
			'The connection was closed.',
			'AbortError'
		)
		expect(isExpectedClientError(disconnect)).toBe(true)
	})

	test('treats a plain Error as a server fault', () => {
		expect(isExpectedClientError(new Error('db down'))).toBe(false)
	})

	test('treats a non-error value as a server fault', () => {
		expect(isExpectedClientError(undefined)).toBe(false)
		expect(isExpectedClientError('nope')).toBe(false)
	})

	test('ignores prototype property names', () => {
		expect(isExpectedClientError(new ORPCError('toString'))).toBe(true)
		expect(isExpectedClientError(new ORPCError('constructor'))).toBe(true)
	})
})

describe('errorStatusOf', () => {
	test("is the status a handler answers with: the app's map, oRPC's, else 400", () => {
		expect(errorStatusOf(new ORPCError('NOT_FOUND'))).toBe(404)
		expect(errorStatusOf(new ORPCError('RATE_LIMITED'))).toBe(400)
		expect(
			errorStatusOf(new ORPCError('RATE_LIMITED'), { RATE_LIMITED: 429 })
		).toBe(429)
		expect(errorStatusOf(new ORPCError('NOT_FOUND'), { NOT_FOUND: 410 })).toBe(
			410
		)
	})

	test('any other thrown value answers 500', () => {
		expect(errorStatusOf(new Error('db down'))).toBe(500)
		expect(errorStatusOf(undefined)).toBe(500)
	})
})

describe('isAbortError', () => {
	test('accepts DOMException AbortError and objects named AbortError', () => {
		expect(
			isAbortError(new DOMException('The connection was closed.', 'AbortError'))
		).toBe(true)
		const named = new Error('stopped')
		named.name = 'AbortError'
		expect(isAbortError(named)).toBe(true)
	})

	test('matches custom object and primitive signal reasons when aborted', () => {
		const objectReason = new Error('client navigated away')
		const acObject = new AbortController()
		expect(isAbortError(objectReason, acObject.signal)).toBe(false)
		acObject.abort(objectReason)
		expect(isAbortError(objectReason, acObject.signal)).toBe(true)
		expect(isAbortError(new Error('db down'), acObject.signal)).toBe(false)

		const acPrimitive = new AbortController()
		acPrimitive.abort('client_left')
		expect(isAbortError('client_left', acPrimitive.signal)).toBe(true)
		expect(isAbortError('other', acPrimitive.signal)).toBe(false)
	})

	test('excludes TimeoutError and ORPCError even when passed as signal.reason', () => {
		const domTimeout = new DOMException('timed out', 'TimeoutError')
		const acDom = new AbortController()
		acDom.abort(domTimeout)
		expect(isAbortError(domTimeout, acDom.signal)).toBe(false)

		const orpcTimeout = new TimeoutError('Request timed out after 50ms')
		const acOrpcTimeout = new AbortController()
		acOrpcTimeout.abort(orpcTimeout)
		expect(isAbortError(orpcTimeout, acOrpcTimeout.signal)).toBe(false)

		const rpcErr = new ORPCError('SERVICE_UNAVAILABLE')
		const acRpc = new AbortController()
		acRpc.abort(rpcErr)
		expect(isAbortError(rpcErr, acRpc.signal)).toBe(false)
	})

	test('never throws for hostile error objects', () => {
		const hostile = {
			get name(): string {
				throw new Error('broken getter')
			}
		}
		expect(isAbortError(hostile)).toBe(false)
	})
})
