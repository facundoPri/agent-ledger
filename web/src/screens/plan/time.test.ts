// Ported from the v1 test/plan-panel.test.ts with plan-chart.js.
import { describe, expect, test } from 'vitest'
import { HOUR_MS, clock, duration, localMidnight, timeTicks } from './time'

const DAY = 24 * HOUR_MS

describe('time axis', () => {
	test('x ticks sit on local hours and local midnight, and never crowd', () => {
		const at = Date.UTC(2026, 10, 26, 13, 10)
		const kolkata = timeTicks(at - 2 * HOUR_MS, at + 3 * HOUR_MS, 286, 'Asia/Kolkata', 'hours')
		expect(kolkata.length).toBeGreaterThan(0)
		expect(kolkata.every((t) => /^\d\d:00$/.test(t.label))).toBe(true)
		expect(new Date(kolkata[0]!.at).getUTCMinutes()).toBe(30)
		const la = timeTicks(at - 4 * DAY, at + 3 * DAY, 286, 'America/Los_Angeles', 'days')
		expect(la.every((t) => new Date(t.at).getUTCHours() === 8)).toBe(true)
		expect(la[0]!.label).toBe('Mon')
		for (const plotWidth of [186, 274, 1054]) {
			expect(timeTicks(at - 2 * HOUR_MS, at + 3 * HOUR_MS, plotWidth, 'UTC', 'hours').length).toBeLessThanOrEqual(Math.floor(plotWidth / 44) + 1)
			expect(timeTicks(at - 4 * DAY, at + 3 * DAY, plotWidth, 'UTC', 'days').length).toBeLessThanOrEqual(Math.floor(plotWidth / 40) + 1)
		}
	})

	test('DST: a skipped hour is not labeled twice, and a day whose midnight DST skips starts at the transition', () => {
		const ny = timeTicks(Date.UTC(2026, 2, 8, 4), Date.UTC(2026, 2, 8, 9), 600, 'America/New_York', 'hours')
		expect(ny.map((t) => t.label)).toEqual(['23:00', '00:00', '01:00', '03:00', '04:00', '05:00'])
		expect(new Set(ny.map((t) => t.at)).size).toBe(ny.length)
		const nyWide = timeTicks(Date.UTC(2026, 2, 8, 4), Date.UTC(2026, 2, 8, 12), 200, 'America/New_York', 'hours')
		expect(new Set(nyWide.map((t) => t.label)).size).toBe(nyWide.length)
		expect(localMidnight(2026, 9, 6, 'America/Santiago')).toBe(Date.UTC(2026, 8, 6, 4))
		expect(localMidnight(2026, 3, 8, 'America/Havana')).toBe(Date.UTC(2026, 2, 8, 5))
		expect(localMidnight(2026, 11, 26, 'America/Los_Angeles')).toBe(Date.UTC(2026, 10, 26, 8))
		const days = timeTicks(Date.UTC(2026, 8, 3, 12), Date.UTC(2026, 8, 9, 12), 600, 'America/Santiago', 'days')
		expect(new Set(days.map((t) => t.label)).size).toBe(days.length)
	})

	test('a 25-hour day ends at the next local midnight', () => {
		const tz = 'America/New_York'
		expect(localMidnight(2026, 11, 2, tz) - localMidnight(2026, 11, 1, tz)).toBe(25 * HOUR_MS)
	})

	test('clock names the day only when it is not today; duration rounds to minutes', () => {
		const now = Date.UTC(2026, 10, 26, 15)
		expect(clock(now + 2 * HOUR_MS, now, 'UTC')).toBe('17:00')
		expect(clock(now + 3 * DAY, now, 'UTC')).toBe('Sun 15:00')
		expect(duration(5 * 60_000)).toBe('5m')
		expect(duration(6 * HOUR_MS + 5 * 60_000)).toBe('6h 05m')
		expect(duration(3 * DAY + 4 * HOUR_MS)).toBe('3d 4h')
	})
})
