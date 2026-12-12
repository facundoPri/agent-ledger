/**
 * Link each bundled skill in `.agents/skills/` from `.claude/skills/`, where Claude Code looks for project skills.
 *
 *   node scripts/link-claude-skills.ts   (run by `npm ci` through `prepare`)
 *
 * The links are not committed: Orca refuses to install a plugin from a Git tree that holds symlinks.
 * Links that already point at the right skill are kept, links to a skill that is gone are removed,
 * and anything in `.claude/skills/` that is not a link (a skill of your own) is left alone.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function linkClaudeSkills(root: string): { linked: string[]; removed: string[] } {
	const source = join(root, '.agents', 'skills')
	const target = join(root, '.claude', 'skills')
	const linked: string[] = []
	const removed: string[] = []
	if (!existsSync(source)) return { linked, removed }
	mkdirSync(target, { recursive: true })
	const skills = readdirSync(source, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
	for (const name of readdirSync(target)) {
		const path = join(target, name)
		if (lstatSync(path).isSymbolicLink() && !existsSync(path)) {
			rmSync(path)
			removed.push(name)
		}
	}
	for (const name of skills) {
		const path = join(target, name)
		// A relative link on POSIX, matching the links that used to be committed; a junction on Windows,
		// which needs no developer mode but takes an absolute path.
		const wanted = process.platform === 'win32' ? join(source, name) : join('..', '..', '.agents', 'skills', name)
		const stat = lstatSync(path, { throwIfNoEntry: false })
		if (stat !== undefined && !stat.isSymbolicLink()) continue
		if (stat !== undefined) {
			if (resolve(target, readlinkSync(path)) === resolve(source, name)) continue
			rmSync(path)
		}
		symlinkSync(wanted, path, process.platform === 'win32' ? 'junction' : 'dir')
		linked.push(name)
	}
	return { linked, removed }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { linked, removed } = linkClaudeSkills(ROOT)
	if (linked.length > 0 || removed.length > 0) console.log(`.claude/skills: linked ${linked.length}, removed ${removed.length} stale`)
}
