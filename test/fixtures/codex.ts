import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

// P7: synthetic Codex rollouts. Every text field is made up; nothing here comes from a real session.

export const CODEX_BASE = Date.parse('2026-11-20T10:00:00.000Z')

export interface Usage {
	readonly input: number
	readonly cached: number
	readonly output: number
	readonly reasoning?: number
}

export function usageJson(usage: Usage): Record<string, number> {
	return {
		input_tokens: usage.input,
		cached_input_tokens: usage.cached,
		output_tokens: usage.output,
		reasoning_output_tokens: usage.reasoning ?? 0,
		total_tokens: usage.input + usage.output,
	}
}

export interface RateReading {
	readonly fivePct: number
	readonly weekPct: number
	readonly resetsAtSec?: number
	/** v2 fields of the `rate_limits` record. */
	readonly limitId?: string
	readonly planType?: string
	readonly credits?: Record<string, unknown>
	/** `none` writes the record with `primary` and `secondary` null, as a limit without windows does. */
	readonly windows?: 'both' | 'none'
}

export class RolloutBuilder {
	readonly lines: string[] = []
	private ordinal = 0
	private total = { input: 0, cached: 0, output: 0, reasoning: 0 }
	readonly id: string
	readonly baseMs: number
	constructor(id: string, baseMs: number = CODEX_BASE) {
		this.id = id
		this.baseMs = baseMs
	}

	at(sec: number): string {
		return new Date(this.baseMs + sec * 1000).toISOString()
	}

	raw(type: string, payload: Record<string, unknown>, sec: number): this {
		this.lines.push(JSON.stringify({ timestamp: this.at(sec), ordinal: this.ordinal, type, payload }))
		this.ordinal += 1
		return this
	}

	meta(sec: number, extra: Record<string, unknown> = {}): this {
		return this.raw(
			'session_meta',
			{ id: this.id, cwd: '/tmp/synthetic-codex', git: { branch: 'synthetic-branch' }, originator: 'codex_exec', source: 'exec', ...extra },
			sec,
		)
	}

	turn(sec: number, trigger = 'composer', model = 'gpt-synthetic-1'): this {
		this.raw('event_msg', { type: 'task_started', turn_attribution: { turn_trigger: trigger } }, sec)
		return this.raw('turn_context', { model, cwd: '/tmp/synthetic-codex' }, sec)
	}

	userMessage(sec: number, text: string): this {
		return this.raw('event_msg', { type: 'user_message', message: text }, sec)
	}

	call(sec: number, callId: string, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}): this {
		return this.raw('response_item', { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args), ...extra }, sec)
	}

	callOutput(sec: number, callId: string, output: string): this {
		return this.raw('response_item', { type: 'function_call_output', call_id: callId, output }, sec)
	}

	/** One model request: `last` is this request, and the running total grows by it. */
	request(sec: number, last: Usage, rate?: RateReading): this {
		this.total = {
			input: this.total.input + last.input,
			cached: this.total.cached + last.cached,
			output: this.total.output + last.output,
			reasoning: this.total.reasoning + (last.reasoning ?? 0),
		}
		return this.tokenCount(sec, last, rate)
	}

	/** A token_count record that repeats the current total and so is not a new request. */
	repeatTotal(sec: number, last: Usage, rate?: RateReading): this {
		return this.tokenCount(sec, last, rate)
	}

	private tokenCount(sec: number, last: Usage, rate?: RateReading): this {
		const reset = rate?.resetsAtSec ?? Math.floor((this.baseMs + 5 * 3600_000) / 1000)
		return this.raw(
			'event_msg',
			{
				type: 'token_count',
				info: {
					total_token_usage: usageJson({ ...this.total, reasoning: this.total.reasoning }),
					last_token_usage: usageJson(last),
				},
				...(rate === undefined
					? {}
					: {
							rate_limits: {
								...(rate.limitId === undefined ? {} : { limit_id: rate.limitId }),
								plan_type: rate.planType ?? 'plus',
								primary: rate.windows === 'none' ? null : { used_percent: rate.fivePct, window_minutes: 300, resets_at: reset },
								secondary: rate.windows === 'none' ? null : { used_percent: rate.weekPct, window_minutes: 10080, resets_at: reset + 6 * 86_400 },
								...(rate.credits === undefined ? {} : { credits: rate.credits }),
							},
						}),
			},
			sec,
		)
	}

	complete(sec: number, error?: { code: string; message: string }): this {
		return this.raw(
			'event_msg',
			{ type: 'task_complete', ...(error === undefined ? {} : { error: { codex_error_info: error.code, message: error.message } }) },
			sec,
		)
	}

	text(): string {
		return `${this.lines.join('\n')}\n`
	}
}

export function rolloutName(id: string, stamp = '2026-11-20T10-00-00'): string {
	return `rollout-${stamp}-${id}.jsonl`
}

export function writeRollout(dir: string, id: string, text: string, options: { zst?: boolean; sub?: string } = {}): string {
	const name = rolloutName(id) + (options.zst === true ? '.zst' : '')
	const path = join(dir, options.sub ?? '2026/11/20', name)
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, options.zst === true ? zstdCompressSync(Buffer.from(text)) : text)
	return path
}

export const UUID_A = '01000000-0000-7000-8000-00000000000a'
export const UUID_B = '01000000-0000-7000-8000-00000000000b'
export const UUID_C = '01000000-0000-7000-8000-00000000000c'
export const UUID_D = '01000000-0000-7000-8000-00000000000d'
