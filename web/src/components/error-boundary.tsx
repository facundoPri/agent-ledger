import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
	readonly children: ReactNode
	/** A new key (another screen) clears the error. */
	readonly resetKey: string
}

interface State {
	readonly error: Error | null
	readonly key: string
}

/** Keeps a render error in one view from blanking the whole panel, header included. */
export class PanelErrorBoundary extends Component<Props, State> {
	state: State = { error: null, key: this.props.resetKey }

	static getDerivedStateFromError(error: Error): Partial<State> {
		return { error }
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		return props.resetKey === state.key ? null : { error: null, key: props.resetKey }
	}

	componentDidCatch(error: Error, info: ErrorInfo): void {
		console.error('[agent-ledger] view failed to render', error, info.componentStack)
	}

	render() {
		if (this.state.error === null) return this.props.children
		return (
			<div role="alert" className="mt-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive [overflow-wrap:anywhere]">
				<div className="font-medium">This view failed to render.</div>
				<div>{this.state.error.message}</div>
			</div>
		)
	}
}
