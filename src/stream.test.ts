import { describe, expect, test } from 'bun:test'
import { isAsyncIteratorObject, onStreamEnd } from './stream.js'

async function* numbers() {
	yield 1
	yield 2
}

describe('onStreamEnd', () => {
	test('return() before the first next() still finishes', async () => {
		const calls: unknown[][] = []
		const stream = onStreamEnd(numbers(), (...error) => calls.push(error))
		await stream.return?.(undefined)
		await stream.return?.(undefined)
		expect(calls).toEqual([[]])
	})

	test('isAsyncIteratorObject', () => {
		expect(isAsyncIteratorObject(numbers())).toBe(true)
		expect(isAsyncIteratorObject([1, 2])).toBe(false)
		expect(isAsyncIteratorObject(null)).toBe(false)
	})
})
