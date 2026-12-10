import type { WorkRef } from '../domain.ts'

const BRANCH_TICKET_PATTERN = /\b([a-z]{2,6})-(\d+)\b/i
const LINEAR_ISSUE_PATTERN = /^([a-z]{2,10})-(\d+)$/i
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PR_URL_PATTERN = /\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/i
const PR_REF_SLUG_PATTERN = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/
const PR_NUMBER_ONLY_PATTERN = /^#?(\d+)$/
const SAFE_ITEM_UID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const TRAILER_LINE_PATTERN =
	/^(?:ticket|issue|linear|fixes|closes|resolves|refs|ref|part-of|related|story|task)\s*:\s*(.+)$/i
const GLOBAL_TICKET_PATTERN = /\b([a-z]{2,6})-(\d+)\b/gi
const UPPER_TICKET_PATTERN = /\b([A-Z]{2,6})-(\d+)\b/g

const TECHNICAL_KEY_PREFIXES: ReadonlySet<string> = new Set([
	'UTF',
	'ISO',
	'SHA',
	'RFC',
	'HTTP',
	'HTTPS',
	'TLS',
	'SSL',
	'AES',
	'RSA',
	'MD',
	'ASCII',
	'BASE',
	'TCP',
	'UDP',
	'IP',
	'DNS',
	'ES',
	'ECMA',
	'PR',
	'MR',
	'ID',
	'UUID',
	'JSON',
	'YAML',
	'TOML',
	'SQL',
	'CLI',
	'API',
	'SDK',
	'CPU',
	'GPU',
	'RAM',
	'SSD',
	'USB',
	'POSIX',
	'CVE',
	'CWE',
	'NODE',
	'NPM',
	'EXIT',
	'ERR',
	'HTTP2',
])

export function extractTicketKeyFromBranch(branch: string | null | undefined): WorkRef | null {
	if (!branch) return null
	const match = BRANCH_TICKET_PATTERN.exec(branch)
	if (!match) return null
	return `ticket:${match[1]!.toUpperCase()}-${match[2]!}`
}

export function normalizeLinearIssueRef(raw: string | null | undefined): WorkRef | null {
	if (!raw) return null
	const trimmed = raw.trim()
	const match = LINEAR_ISSUE_PATTERN.exec(trimmed)
	if (!match) return null
	return `ticket:${match[1]!.toUpperCase()}-${match[2]!}`
}

export function normalizeRepoSlug(raw: string | null | undefined): string | null {
	if (!raw) return null
	const trimmed = raw.trim().replace(/\.git$/i, '')
	if (REPO_SLUG_PATTERN.test(trimmed)) {
		return trimmed
	}
	const parts = trimmed.split('/').filter((p) => p.length > 0)
	if (parts.length >= 2) {
		const candidate = `${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`
		if (REPO_SLUG_PATTERN.test(candidate)) {
			return candidate
		}
	}
	return null
}

export function normalizePrRef(prNumber: number, repoSlug?: string | null): WorkRef | null {
	if (!Number.isInteger(prNumber) || prNumber <= 0) return null
	const slug = normalizeRepoSlug(repoSlug)
	return slug ? `pr:${slug}#${prNumber}` : `pr:#${prNumber}`
}

export function parsePrUrlRef(url: string | null | undefined): WorkRef | null {
	if (!url) return null
	const match = PR_URL_PATTERN.exec(url.trim())
	if (!match) return null
	const prNumber = Number.parseInt(match[2]!, 10)
	return normalizePrRef(prNumber, match[1]!)
}

export function normalizePrRefString(
	raw: string | number | null | undefined,
	repoSlug?: string | null,
): WorkRef | null {
	if (typeof raw === 'number') {
		return normalizePrRef(raw, repoSlug)
	}
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim()
	if (trimmed.length === 0) return null
	const slugMatch = PR_REF_SLUG_PATTERN.exec(trimmed)
	if (slugMatch) {
		const prNumber = Number.parseInt(slugMatch[2]!, 10)
		return normalizePrRef(prNumber, slugMatch[1]!)
	}
	const fromUrl = parsePrUrlRef(trimmed)
	if (fromUrl) return fromUrl
	const numMatch = PR_NUMBER_ONLY_PATTERN.exec(trimmed)
	if (numMatch) {
		const prNumber = Number.parseInt(numMatch[1]!, 10)
		return normalizePrRef(prNumber, repoSlug)
	}
	return null
}

export function normalizeItemRef(rawUid: string | null | undefined): WorkRef | null {
	if (!rawUid) return null
	const trimmed = rawUid.trim()
	if (!SAFE_ITEM_UID_PATTERN.test(trimmed)) return null
	return `item:${trimmed}`
}

export function normalizeOriginRef(originRef: string | null | undefined): WorkRef | null {
	if (!originRef) return null
	const trimmed = originRef.trim()
	if (trimmed.startsWith('bot-item:')) {
		return normalizeItemRef(trimmed.slice('bot-item:'.length))
	}
	if (trimmed.startsWith('item:')) {
		return normalizeItemRef(trimmed.slice('item:'.length))
	}
	if (trimmed.startsWith('ticket:')) {
		return normalizeLinearIssueRef(trimmed.slice('ticket:'.length))
	}
	if (trimmed.startsWith('pr:')) {
		return normalizePrRefString(trimmed.slice('pr:'.length))
	}
	return null
}

export function extractTicketRefsFromCommitMessage(message: string): readonly WorkRef[] {
	const found: WorkRef[] = []
	const seen = new Set<WorkRef>()

	const addCandidate = (prefix: string, num: string, allowTechnical: boolean) => {
		const upper = prefix.toUpperCase()
		if (!allowTechnical && TECHNICAL_KEY_PREFIXES.has(upper)) return
		const ref: WorkRef = `ticket:${upper}-${num}`
		if (!seen.has(ref)) {
			seen.add(ref)
			found.push(ref)
		}
	}

	const lines = message.split(/\r?\n/)
	for (const line of lines) {
		const trailerMatch = TRAILER_LINE_PATTERN.exec(line.trim())
		if (!trailerMatch) continue
		const rhs = trailerMatch[1]!
		GLOBAL_TICKET_PATTERN.lastIndex = 0
		for (const match of rhs.matchAll(GLOBAL_TICKET_PATTERN)) {
			addCandidate(match[1]!, match[2]!, true)
		}
	}

	UPPER_TICKET_PATTERN.lastIndex = 0
	for (const match of message.matchAll(UPPER_TICKET_PATTERN)) {
		addCandidate(match[1]!, match[2]!, false)
	}

	return found
}
