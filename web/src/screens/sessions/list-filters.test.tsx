import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { SessionsFilters } from './list-filters'

const none = { model: [], wt: [], pr: [], folder: [] }
const html = (filter: Parameters<typeof SessionsFilters>[0]['filter'], options: Parameters<typeof SessionsFilters>[0]['options'] = none) => renderToString(<SessionsFilters filter={filter} options={options} />).replace(/<!-- -->/g, '')

describe('sessions filters', () => {
	test('no filter shows the search and a closed Filters button, the pickers behind it, and no chips', () => {
		const out = html({})
		expect(out).toContain('aria-label="Top model"')
		expect(out).toContain('aria-expanded="false"')
		expect(out).toMatch(/id="sessions-pickers" hidden=""/)
		expect(out).toContain('type="search"')
		expect(out).not.toContain('Active filters')
	})

	test('each active filter is a chip that removes only itself, and Clear removes all', () => {
		const out = html({ wt: 'fix-1', folder: '~/notes' }, { ...none, wt: [{ value: 'fix-1', label: 'fix-1', count: 2 }] })
		expect(out).toContain('href="#sessions?folder=~%2Fnotes"')
		expect(out).toContain('href="#sessions?wt=fix-1"')
		expect(out).toContain('href="#sessions"')
		expect(out).toContain('Remove filter: Worktree fix-1')
	})

	test('the options carry their counts', () => {
		expect(html({}, { ...none, model: [{ value: 'claude-opus-5-5', label: 'opus-5-5', count: 12 }] })).toContain('opus-5-5 (12)')
	})
})
