import {
	Badge,
	Button,
	Callout,
	Heading,
	KeyValue,
	Row,
	Spinner,
	Stack,
	Text,
	atom,
	plugin,
	read,
	set,
	type KeyValueItem,
	type PanelContext,
} from 'orca'
import type { ProbeCheck, RuntimeProbe } from '../runtime.ts'
import type {} from './protocol.ts'

type PingState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'ready'; readonly probe: RuntimeProbe }
	| { readonly kind: 'error'; readonly code: string }

const pingState = atom<PingState>('ledger.ping.state', { kind: 'loading' })
let latestPingSeq = 0

function getErrorCode(error: unknown): string {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = (error as { code?: unknown }).code
		if (typeof code === 'string' && code.length > 0) {
			return code
		}
	}
	return 'action_failed'
}

async function fetchPing(signal?: AbortSignal): Promise<void> {
	const seq = ++latestPingSeq
	set(pingState, { kind: 'loading' })
	try {
		const result = await plugin.request('ledger.ping', undefined, signal ? { signal } : undefined)
		if (signal?.aborted || seq !== latestPingSeq) return
		set(pingState, { kind: 'ready', probe: result })
	} catch (error) {
		if (signal?.aborted || seq !== latestPingSeq) return
		set(pingState, { kind: 'error', code: getErrorCode(error) })
	}
}

function checkItem(label: string, check: ProbeCheck): KeyValueItem {
	return {
		label,
		value: check.status === 'ok' ? 'ok' : `error (${check.errorName})`,
		tone: check.status === 'ok' ? 'success' : 'danger',
		code: true,
	}
}

function probeItems(result: RuntimeProbe): KeyValueItem[] {
	return [
		{
			label: 'Node',
			value: `v${result.nodeVersion}`,
			tone: result.nodeSupported ? 'success' : 'danger',
			code: true,
		},
		checkItem('SQLite', result.checks.sqlite),
		checkItem('Zstd', result.checks.zstd),
		checkItem('Worker threads', result.checks.workerThreads),
		checkItem('Read-only write refusal', result.checks.readOnlyWriteRefusal),
	]
}

export function setup(ctx: PanelContext): void {
	void fetchPing(ctx.signal)
}

export default function LedgerPanel() {
	const state = read(pingState)

	if (state.kind === 'loading') {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Spinner label="Checking runtime" />
			</Stack>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Callout tone="danger" title="Runtime probe failed">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button variant="outline" icon="refresh" onPress={() => void fetchPing()}>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	return (
		<Stack gap="md">
			<Row justify="between" align="center">
				<Row gap="sm" align="center">
					<Heading level={2}>Agent Ledger</Heading>
					<Badge tone={state.probe.ok ? 'success' : 'danger'}>
						{state.probe.ok ? 'ok' : 'error'}
					</Badge>
				</Row>
				<Button variant="ghost" size="sm" icon="refresh" onPress={() => void fetchPing()}>
					Refresh
				</Button>
			</Row>
			<KeyValue label="Runtime probe" items={probeItems(state.probe)} />
		</Stack>
	)
}
