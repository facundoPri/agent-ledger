import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Slice, ThreadId } from '../src/domain.ts'
import { IDLE_AFTER_MS, timeSplit } from '../src/engine/slices.ts'

const MIN = 60_000
const main = 'm' as ThreadId
const sub = 's' as ThreadId
const wake = { thread: main, at: 0, source: 'human', detail: 'user:human', end: null } as const

const work = (thread: ThreadId, state: 'model' | 'tool', start: number, end: number): Slice => ({ thread, state, start: start * MIN, end: end * MIN, wake: null })
const wait = (thread: ThreadId, start: number, end: number): Slice => ({ thread, state: 'wait_input', start: start * MIN, end: end * MIN, wake: { ...wake, thread } })
const split = (slices: Slice[], mains: ThreadId[] = [main]) => {
	const t = timeSplit(slices, new Set(mains))
	return { active: t.activeMs / MIN, model: t.modelMs / MIN, tool: t.toolMs / MIN, wait: t.waitMs / MIN, idle: t.idleMs / MIN }
}

test('touching and nested work counts once, and a tool wins over the model', () => {
	assert.deepEqual(split([work(main, 'model', 0, 2), work(main, 'tool', 2, 5), work(sub, 'model', 3, 4), work(sub, 'tool', 4, 6)]), { active: 6, model: 2, tool: 4, wait: 0, idle: 0 })
})

test('a wait is idle only by what is left after other threads worked through it', () => {
	assert.equal(IDLE_AFTER_MS, 30 * MIN)
	// 35 minutes of main wait, 30 of them with a subagent working: 5 minutes of waiting, not idle.
	assert.deepEqual(split([work(main, 'model', 0, 1), wait(main, 1, 36), work(sub, 'model', 2, 32)]), { active: 31, model: 31, tool: 0, wait: 5, idle: 0 })
	assert.deepEqual(split([wait(main, 0, 30)]), { active: 0, model: 0, tool: 0, wait: 30, idle: 0 }, 'exactly 30 minutes is waiting')
	assert.deepEqual(split([wait(main, 0, 31)]), { active: 0, model: 0, tool: 0, wait: 0, idle: 31 })
})

test('waits of two main threads count once; a short wait inside a long one is idle', () => {
	const other = 'o' as ThreadId
	assert.deepEqual(split([wait(main, 0, 60), wait(other, 10, 15), wait(other, 70, 75)], [main, other]), { active: 0, model: 0, tool: 0, wait: 5, idle: 60 })
})

test('subagent waits are not waits on you', () => {
	assert.deepEqual(split([wait(sub, 0, 10)]), { active: 0, model: 0, tool: 0, wait: 0, idle: 0 })
})
