import { posix, win32 } from 'node:path'

export interface PlatformEnv {
	readonly platform: NodeJS.Platform
	readonly home: string
	readonly env: NodeJS.ProcessEnv
}

/**
 * Orca's user-data folder (Electron `userData`, app name `orca`).
 * - macOS: `~/Library/Application Support/orca`. Confirmed: it is what Orca exports as `ORCA_USER_DATA_PATH` here.
 * - Windows: `%APPDATA%\orca`. Confirmed in Orca's code (`userData` = roaming AppData + app name), not run on Windows.
 * - Linux: `$XDG_CONFIG_HOME/orca`, else `~/.config/orca`. UNVERIFIED: the Electron default, not run on Linux.
 */
export function orcaUserDataDir({ platform, home, env }: PlatformEnv): string {
	if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'orca')
	if (platform === 'win32') {
		const appData = env.APPDATA !== undefined && env.APPDATA !== '' ? env.APPDATA : win32.join(home, 'AppData', 'Roaming')
		return win32.join(appData, 'orca')
	}
	const xdg = env.XDG_CONFIG_HOME
	return posix.join(xdg !== undefined && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.config'), 'orca')
}

/** CodexBar is a macOS app: its history folder exists only there. */
export function codexbarHistoryDir({ platform, home }: PlatformEnv): string | null {
	return platform === 'darwin' ? posix.join(home, 'Library', 'Application Support', 'com.steipete.codexbar', 'history') : null
}
