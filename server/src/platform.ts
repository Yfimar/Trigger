import { homedir } from 'node:os';
import { join } from 'node:path';

/** Keep the Windows location stable; use native user-data roots elsewhere. */
export function triggerDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'trigger');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'trigger');
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'trigger');
}

export function commandShell(platform: NodeJS.Platform = process.platform): true | string {
  if (platform === 'darwin') return '/bin/zsh';
  if (platform === 'win32') return true; // preserve Node's ComSpec handling
  return '/bin/sh';
}
