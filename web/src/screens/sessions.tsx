import { BackLink, ScreenTitle, type ScreenProps } from '@/shell/screen'
import { routeHref } from '@/shell/route'

export function SessionsScreen({ route }: ScreenProps) {
	switch (route.kind) {
		case 'session':
			return (
				<div>
					<BackLink href="#sessions">Sessions</BackLink>
					<ScreenTitle>Session {route.id}</ScreenTitle>
				</div>
			)
		case 'request':
			return (
				<div>
					<BackLink href={routeHref({ kind: 'session', id: route.id })}>Session {route.id}</BackLink>
					<ScreenTitle>Request {route.idx}</ScreenTitle>
				</div>
			)
		case 'call':
			return (
				<div>
					<BackLink href={routeHref({ kind: 'session', id: route.id })}>Session {route.id}</BackLink>
					<ScreenTitle>Tool call {route.spanId}</ScreenTitle>
				</div>
			)
		default:
			return <ScreenTitle>Sessions</ScreenTitle>
	}
}
