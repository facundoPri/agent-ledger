// protocol.ts augments Orca's `orca` module; the web build has no Orca types, so give it an empty one to merge into.
declare module 'orca' {
	interface PluginRequests {}
	interface PluginPanelEvents {}
}
