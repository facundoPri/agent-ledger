import { describe, expect, test } from 'vitest'
import { DEFAULT_FILTERS, hourInRange, parseFilters, rangeLabel, RANGE_PRESETS, resolveRange, spanInRange, type IsoDay, type RangePreset } from './filters'

const today = '2026-11-27' as IsoDay

describe('range presets', () => {
	const expected: Record<RangePreset, [string | null, string]> = {
		// With no open window (no plan answer, or a closed one), a saved window preset falls back to days.
		'five-hour-window': ['2026-11-27', '2026-11-27'],
		'weekly-window': ['2026-11-21', '2026-11-27'],
		today: ['2026-11-27', '2026-11-27'],
		'this-month': ['2026-11-01', '2026-11-27'],
		'last-month': ['2026-10-01', '2026-10-31'],
		'last-2-months': ['2026-10-01', '2026-11-27'],
		'previous-2-months': ['2026-09-01', '2026-10-31'],
		'7d': ['2026-11-21', '2026-11-27'],
		'30d': ['2026-10-29', '2026-11-27'],
		'90d': ['2026-08-30', '2026-11-27'],
		all: [null, '2026-11-27'],
	}

	test('the two window presets, then the nine day presets from Today, and This month the default', () => {
		expect(RANGE_PRESETS.map((p) => p.id)).toEqual(Object.keys(expected))
		expect(DEFAULT_FILTERS.range).toEqual({ kind: 'preset', preset: 'this-month' })
	})

	test.each(Object.entries(expected))('%s resolves to its days', (preset, [from, to]) => {
		expect(resolveRange({ kind: 'preset', preset: preset as RangePreset }, today)).toEqual({ from, to })
	})

	test('month presets cross a year boundary', () => {
		expect(resolveRange({ kind: 'preset', preset: 'previous-2-months' }, '2026-01-15' as IsoDay)).toEqual({ from: '2025-11-01', to: '2025-12-31' })
	})

	test('exact dates given backwards are put in order', () => {
		expect(resolveRange({ kind: 'exact', from: '2026-11-10' as IsoDay, to: '2026-11-02' as IsoDay }, today)).toEqual({ from: '2026-11-02', to: '2026-11-10' })
	})
})

describe('range labels', () => {
	test.each([
		[{ from: '2026-11-01', to: '2026-11-27' }, 'Nov 1 – 27'],
		[{ from: '2026-10-01', to: '2026-11-27' }, 'Oct 1 – Nov 27'],
		[{ from: '2025-12-20', to: '2026-01-05' }, 'Dec 20, 2025 – Jan 5'],
		[{ from: '2025-03-01', to: '2025-04-30' }, 'Mar 1 – Apr 30, 2025'],
		[{ from: '2026-11-27', to: '2026-11-27' }, 'Nov 27'],
		[{ from: null, to: '2026-11-27' }, 'All time'],
	])('%o reads %s', (range, label) => {
		expect(rangeLabel(range as never, today)).toBe(label)
	})
})

describe('saved filters', () => {
	test('garbage and old shapes fall back to the defaults', () => {
		expect(parseFilters(null)).toEqual(DEFAULT_FILTERS)
		expect(parseFilters({ screen: 'waste', range: '30d', workspaceId: 'x' })).toEqual(DEFAULT_FILTERS)
		expect(parseFilters({ range: { kind: 'exact', from: '2026-02-30', to: '2026-03-01' } }).range).toEqual(DEFAULT_FILTERS.range)
		expect(parseFilters({ harnesses: [] }).harnesses).toBeNull()
		expect(parseFilters({ range: { kind: 'exact', from: '0202-11-01', to: '2026-11-03' } }).range).toEqual(DEFAULT_FILTERS.range)
	})

	test('valid values are kept', () => {
		const saved = { range: { kind: 'exact', from: '2026-11-02', to: '2026-11-09' }, repo: { kind: 'repo', id: 'notes-app' }, harnesses: ['codex', 'codex'], unit: 'tokens' }
		expect(parseFilters(saved)).toEqual({ ...saved, harnesses: ['codex'] })
	})
})

describe('window presets', () => {
	const H = 3_600_000
	const fromMs = new Date(2026, 10, 25, 7, 0).getTime()
	const span = { fromMs, toMs: fromMs + 7 * 24 * H }
	const windows = { 'five-hour-window': null, 'weekly-window': span }

	test('an open window resolves to its instants inside the days it touches, labelled by its preset', () => {
		const range = resolveRange({ kind: 'preset', preset: 'weekly-window' }, today, windows)
		expect(range).toEqual({ from: '2026-11-25', to: today, window: { ...span, label: 'Weekly window' } })
		expect(rangeLabel(range, today)).toBe('Weekly window')
	})

	test('hours and spans count only inside the window; without one, by day', () => {
		const range = resolveRange({ kind: 'preset', preset: 'weekly-window' }, today, windows)
		expect(hourInRange(fromMs - H, range)).toBe(false)
		expect(hourInRange(fromMs - H / 2, range)).toBe(true)
		expect(hourInRange(fromMs + H, range)).toBe(true)
		expect(spanInRange(fromMs - 2 * H, fromMs - H, range)).toBe(false)
		expect(spanInRange(fromMs - 2 * H, fromMs + H, range)).toBe(true)
		const days = resolveRange({ kind: 'preset', preset: '7d' }, today)
		expect(hourInRange(fromMs - H, days)).toBe(true)
		expect(spanInRange(fromMs - 2 * H, fromMs - H, days)).toBe(true)
	})
})
