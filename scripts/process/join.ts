/**
 * Joins the five collector files into one in-memory model clipped to `[since, until)`.
 * Run through `report-flow.ts`; nothing here writes.
 *
 * Link chain: session → dispatch (`dispatchIds`, `taskIds`, or `sessionMap`) → item (item links) →
 * PR (item links, plus PR head branch = session or worktree branch). A `codex exec` run carries no
 * Orca id, so it joins the Claude or Gemini session whose shell call was running when it started.
 */
import { readProcessFile } from './shared.ts'
import type {
	DispatchFact,
	EpochMs,
	GithubFile,
	ItemFact,
	OrcaFile,
	OrcaMessage,
	OrcaWorktree,
	PrFact,
	Provider,
	SessionFact,
	SessionsFile,
	ToolCall,
} from './types.ts'

export const KNOWN_PROJECTS = ['account-entry-manager', 'agent-ledger', 'link-log'] as const

export interface Window {
	since: EpochMs
	until: EpochMs
}

export interface Launch {
	session: ProcessSession
	call: ToolCall
	/** How the launcher was chosen, strongest first. */
	via: 'codex_call' | 'same_worktree' | 'same_project'
}

export interface ProcessSession {
	key: string
	provider: Provider
	fact: SessionFact
	project: string
	role: 'bot_chat' | 'worker' | 'plain'
	worktree: string | null
	branch: string | null
	/** Orca session ids that name this session: its own, plus `sessionMap` rows. */
	orcaSessionIds: string[]
	dispatches: DispatchFact[]
	items: ItemFact[]
	prs: PrFact[]
	/** Codex exec runs: the session whose shell call started this run. */
	launcher: Launch | null
	launched: ProcessSession[]
	/** Codex child sessions: the Codex session that spawned this one. */
	codexParent: ProcessSession | null
	/** Clipped to the window. */
	start: EpochMs
	end: EpochMs
}

export interface ProcessData {
	window: Window
	sessions: ProcessSession[]
	items: ItemFact[]
	dispatches: DispatchFact[]
	messages: OrcaMessage[]
	prs: PrFact[]
	worktrees: OrcaWorktree[]
	/** Coordinator Orca session id → its bot chat session. */
	coordinators: Map<string, ProcessSession>
	collectedAt: Record<'claude' | 'codex' | 'gemini' | 'orca' | 'github', EpochMs | null>
	/** Each file's collection start: a window that starts earlier holds no data before it. */
	collectedSince: Record<'claude' | 'codex' | 'gemini' | 'orca' | 'github', EpochMs | null>
	orca: OrcaFile
}

export function repoName(repo: string): string {
	return repo.split('/').at(-1) ?? repo
}

export function prKey(repo: string, number: number): string {
	return `${repoName(repo)}#${number}`
}

function stripRef(branch: string | null): string | null {
	return branch === null ? null : branch.replace(/^refs\/heads\//, '')
}

export function overlaps(start: EpochMs, end: EpochMs, window: Window): boolean {
	return end >= window.since && start < window.until
}

/** Dispatches of a session: its recorded dispatch or task ids, or a `sessionMap` row for the dispatch's worker. */
export function linkSessionDispatches(fact: SessionFact, orca: OrcaFile): DispatchFact[] {
	const mapped = new Set(
		orca.sessionMap.filter((row) => row.providerSessionId === fact.sessionId).map((row) => row.orcaSessionId),
	)
	if (fact.orca.orcaSessionId !== null) mapped.add(fact.orca.orcaSessionId)
	return orca.dispatches.filter(
		(dispatch) =>
			fact.orca.dispatchIds.includes(dispatch.id) ||
			fact.orca.taskIds.includes(dispatch.taskId) ||
			(dispatch.workerOrcaSessionId !== null && mapped.has(dispatch.workerOrcaSessionId)),
	)
}

export function linkDispatchItems(dispatch: DispatchFact, items: readonly ItemFact[]): ItemFact[] {
	return items.filter((item) => item.dispatchIds.includes(dispatch.id))
}

export function linkItemPrs(item: ItemFact, prs: readonly PrFact[]): PrFact[] {
	const keys = new Set(item.prs.map((ref) => prKey(ref.repo, ref.number)))
	return prs.filter((pr) => keys.has(prKey(pr.repo, pr.number)))
}

export function linkBranchPrs(project: string, branch: string | null, prs: readonly PrFact[]): PrFact[] {
	if (branch === null || branch === 'main' || branch === 'master') return []
	return prs.filter((pr) => repoName(pr.repo) === project && pr.branch === branch)
}

/** A worktree's branch from Orca's worktree list, for sessions whose own record lacks one. */
export function worktreeBranch(project: string, worktree: string | null, worktrees: readonly OrcaWorktree[]): string | null {
	if (worktree === null) return null
	const row = worktrees.find((candidate) => candidate.repo === project && candidate.worktree === worktree)
	return stripRef(row?.branch ?? null)
}

const LAUNCH_START_BEFORE_MS = 5_000
const LAUNCH_END_AFTER_MS = 120_000

/**
 * The shell call that launched a `codex exec` run: a call running when the run started, or a
 * background call started up to 30 s before it. The shell program key is the first program of a
 * pipeline, so `git diff | codex exec` reads as `git`; a call whose key is `codex` wins, then the
 * same worktree, then the same project. Ties go to the latest start. A call with another key needs
 * timing evidence that it ran the run: it started at most 5 s before the run, or it is a foreground
 * call that ended within 2 min after the run ended. A concurrent `npm test` matches neither.
 */
export function linkCodexLauncher(run: SessionFact, candidates: readonly ProcessSession[]): Launch | null {
	const at = run.startedAt
	let best: { launch: Launch; rank: number } | null = null
	for (const session of candidates) {
		if (session.provider === 'codex') continue
		const sameWorktree = run.worktree !== null && session.worktree === run.worktree
		const sameProject = session.project === run.project || sameWorktree
		for (const call of session.fact.toolCalls) {
			if (call.tool !== 'Bash' && call.tool !== 'run_command') continue
			const running = call.start <= at + 2_000 && (call.end ?? Number.POSITIVE_INFINITY) >= at - 2_000
			const backgroundStart = call.background === true && call.start <= at + 2_000 && at - call.start <= 30_000
			if (!running && !backgroundStart) continue
			const isCodex = call.program === 'codex'
			if (!isCodex && !sameProject) continue
			const startsRun = call.start >= at - LAUNCH_START_BEFORE_MS && call.start <= at + 2_000
			const waitsForRun = call.background !== true && call.end !== null && call.end >= run.endedAt - 2_000 && call.end <= run.endedAt + LAUNCH_END_AFTER_MS
			if (!isCodex && !startsRun && !waitsForRun) continue
			const via: Launch['via'] = isCodex ? 'codex_call' : sameWorktree ? 'same_worktree' : 'same_project'
			const rank = (isCodex ? 4 : 0) + (sameWorktree ? 2 : 0) + (sameProject ? 1 : 0)
			if (best === null || rank > best.rank || (rank === best.rank && call.start > best.launch.call.start)) {
				best = { launch: { session, call, via }, rank }
			}
		}
	}
	return best?.launch ?? null
}

/** A worker launched in a bot's home folder works on its dispatch's repo, so the dispatch names its project. */
function normalizeProject(fact: SessionFact, dispatches: readonly DispatchFact[]): string {
	const repo = dispatches.find((dispatch) => dispatch.repo !== null && dispatch.repo !== undefined)?.repo
	if (fact.orca.role === 'worker' && fact.project.startsWith('bot:') && repo != null) return repo
	if (fact.project !== 'other') return fact.project
	if (repo != null) return repo
	const prefix = KNOWN_PROJECTS.find((name) => fact.worktree !== null && fact.worktree.startsWith(name))
	return prefix ?? 'other'
}

function clip(start: EpochMs, end: EpochMs, window: Window): { start: EpochMs; end: EpochMs } {
	return { start: Math.max(start, window.since), end: Math.min(end, window.until) }
}

export interface LoadOptions {
	since: EpochMs
	until?: EpochMs
}

export async function loadProcessData(options: LoadOptions): Promise<ProcessData> {
	const [claude, codex, gemini, orcaFile, github] = await Promise.all([
		readProcessFile<SessionsFile>('claude-sessions.json', ['sessions']),
		readProcessFile<SessionsFile>('codex-sessions.json', ['sessions']),
		readProcessFile<SessionsFile>('gemini-sessions.json', ['sessions']),
		readProcessFile<OrcaFile>('orca.json', ['items', 'dispatches', 'messages']),
		readProcessFile<GithubFile>('github.json', ['prs']),
	])
	if (orcaFile === null) throw new Error('orca.json is missing: run scripts/process/collect-orca.ts first')
	if (github === null) throw new Error('github.json is missing: run scripts/process/collect-github.ts first')
	const collected = [claude, codex, gemini, orcaFile, github].map((file) => file?.collectedAt ?? 0)
	const until = options.until ?? Math.min(...collected.filter((at) => at > 0))
	return joinProcessData({ since: options.since, until }, [claude, codex, gemini], orcaFile, github)
}

export function joinProcessData(
	window: Window,
	sessionFiles: readonly (SessionsFile | null)[],
	orca: OrcaFile,
	github: GithubFile,
): ProcessData {
	const worktrees = orca.worktrees ?? []
	const prs = github.prs
	const sessions: ProcessSession[] = []
	for (const file of sessionFiles) {
		for (const fact of file?.sessions ?? []) {
			if (!overlaps(fact.startedAt, fact.endedAt, window)) continue
			const dispatches = linkSessionDispatches(fact, orca)
			const project = normalizeProject(fact, dispatches)
			const items = unique(dispatches.flatMap((dispatch) => linkDispatchItems(dispatch, orca.items)))
			const branch = stripRef(fact.branch) ?? worktreeBranch(project, fact.worktree, worktrees)
			const orcaSessionIds = unique([
				...(fact.orca.orcaSessionId === null ? [] : [fact.orca.orcaSessionId]),
				...orca.sessionMap.filter((row) => row.providerSessionId === fact.sessionId).map((row) => row.orcaSessionId),
			])
			sessions.push({
				key: `${fact.provider}:${fact.sessionId}`,
				provider: fact.provider,
				fact,
				project,
				role: fact.orca.role,
				worktree: fact.worktree,
				branch,
				orcaSessionIds,
				dispatches,
				items,
				prs: linkBranchPrs(project, branch, prs),
				launcher: null,
				launched: [],
				codexParent: null,
				...clip(fact.startedAt, fact.endedAt, window),
			})
		}
	}

	assignItemPrs(sessions, prs)

	const byKey = new Map(sessions.map((session) => [session.key, session]))
	for (const session of sessions) {
		const codex = session.fact.codex
		if (codex === undefined) continue
		if (codex.parentSessionId !== null) session.codexParent = byKey.get(`codex:${codex.parentSessionId}`) ?? null
		if (!codex.oneShot) continue
		session.launcher = linkCodexLauncher(session.fact, sessions)
		if (session.launcher !== null) session.launcher.session.launched.push(session)
	}
	for (const session of sessions) inheritFromLauncher(session)

	const coordinators = new Map<string, ProcessSession>()
	for (const session of sessions) {
		if (session.role !== 'bot_chat') continue
		for (const id of session.orcaSessionIds) coordinators.set(id, session)
	}
	for (const dispatch of orca.dispatches) {
		const id = dispatch.coordinatorOrcaSessionId
		if (id === null || coordinators.has(id)) continue
		const inferred = inferCoordinator(dispatch, sessions)
		if (inferred !== null) coordinators.set(id, inferred)
	}

	return {
		window,
		sessions,
		items: orca.items.filter((item) => overlaps(item.createdAt, itemEndAt(item, window), window)),
		dispatches: orca.dispatches.filter((dispatch) => overlaps(dispatch.createdAt, dispatch.settledAt ?? window.until, window)),
		messages: orca.messages.filter((message) => message.at >= window.since && message.at < window.until),
		prs,
		worktrees,
		coordinators,
		collectedAt: {
			claude: sessionFiles[0]?.collectedAt ?? null,
			codex: sessionFiles[1]?.collectedAt ?? null,
			gemini: sessionFiles[2]?.collectedAt ?? null,
			orca: orca.collectedAt,
			github: github.collectedAt,
		},
		collectedSince: {
			claude: sessionFiles[0]?.since ?? null,
			codex: sessionFiles[1]?.since ?? null,
			gemini: sessionFiles[2]?.since ?? null,
			orca: orca.since,
			github: github.since,
		},
		orca,
	}
}

/**
 * An item can list many PRs (one item held ten agent-ledger PRs). A PR whose head branch belongs to
 * a non-Codex session's worktree goes to that session only; the item's other PRs go to every session
 * of the item. Codex runs are left out of ownership because they run in a worktree on behalf of
 * the worker that launched them.
 */
export function assignItemPrs(sessions: readonly ProcessSession[], prs: readonly PrFact[]): void {
	const owned = new Set(sessions.filter((session) => session.provider !== 'codex').flatMap((session) => session.prs))
	for (const session of sessions) {
		const fromItems = session.items.flatMap((item) => linkItemPrs(item, prs)).filter((pr) => !owned.has(pr))
		session.prs = unique([...session.prs, ...fromItems])
	}
}

/** A Codex run inherits its launcher's project, dispatches, items, and PRs; a child inherits from its Codex parent. */
function inheritFromLauncher(session: ProcessSession): void {
	const source = session.launcher?.session ?? rootOf(session)?.launcher?.session ?? null
	if (source === null) return
	if (session.project === 'other') session.project = source.project
	session.dispatches = unique([...session.dispatches, ...source.dispatches])
	session.items = unique([...session.items, ...source.items])
	session.prs = unique([...session.prs, ...source.prs])
}

const AGENT_PROVIDER: Readonly<Record<string, Provider>> = { claude: 'claude', codex: 'codex', antigravity: 'gemini' }

/**
 * Gemini bot chats have no `sessionMap` row, so a coordinator id with no mapped session is joined
 * to the one bot chat of the dispatch's provider that was open when the dispatch was created.
 */
export function inferCoordinator(dispatch: DispatchFact, sessions: readonly ProcessSession[]): ProcessSession | null {
	const provider = dispatch.agent === null ? undefined : AGENT_PROVIDER[dispatch.agent]
	if (provider === undefined) return null
	const open = sessions.filter(
		(session) =>
			session.role === 'bot_chat' &&
			session.provider === provider &&
			session.fact.startedAt <= dispatch.createdAt &&
			session.fact.endedAt >= dispatch.createdAt,
	)
	return open.length === 1 ? open[0] : null
}

function rootOf(session: ProcessSession): ProcessSession | null {
	let current = session.codexParent
	while (current?.codexParent != null) current = current.codexParent
	return current
}

export function lastEventAt(item: ItemFact): EpochMs {
	return item.events.reduce((latest, event) => Math.max(latest, event.at), item.createdAt)
}

/** Status of an item just before `at`, from its status moves. */
export function itemStatusBefore(item: ItemFact, at: EpochMs): string {
	let status = 'planned'
	let movedAt = Number.NEGATIVE_INFINITY
	for (const event of item.events) {
		if ((event.kind !== 'status' && event.kind !== 'owner_status') || event.to === undefined || event.at >= at || event.at < movedAt) continue
		status = event.to
		movedAt = event.at
	}
	return status
}

/** An item still in Needs you or Waiting at the window start stays open into the window, even when its last event is older. */
export function itemEndAt(item: ItemFact, window: Window): EpochMs {
	const status = itemStatusBefore(item, window.since)
	return status === 'needs_you' || status === 'waiting' ? Math.max(lastEventAt(item), window.until) : lastEventAt(item)
}

function unique<T>(values: readonly T[]): T[] {
	return [...new Set(values)]
}
