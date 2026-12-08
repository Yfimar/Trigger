import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandShell, triggerDataDir } from '../server/dist/platform.js';
import { shellAdapter } from '../server/dist/adapters/cli.js';

test('Trigger selects platform-specific shell and user data', () => {
  const home = '/example/home';
  const env = { APPDATA: '/roaming', XDG_DATA_HOME: '/xdg' };
  assert.equal(triggerDataDir('win32', env, home), join('/roaming', 'trigger'));
  assert.equal(triggerDataDir('darwin', env, home), join(home, 'Library', 'Application Support', 'trigger'));
  assert.equal(triggerDataDir('linux', env, home), join('/xdg', 'trigger'));
  assert.equal(commandShell('win32'), true);
  assert.equal(commandShell('darwin'), '/bin/zsh');
  assert.equal(commandShell('linux'), '/bin/sh');
});

test('macOS shell nodes run under native zsh and preserve prompt data', { skip: process.platform !== 'darwin' }, async () => {
  const prompt = '中文 spaces $HOME ; "quoted"';
  const result = await shellAdapter.run({
    config: { command: '[[ -n "$ZSH_VERSION" ]] && printf "%s" "$TRIGGER_PROMPT"' },
    prompt, workdir: process.cwd(), signal: new AbortController().signal, onOutput() {},
  });
  assert.equal(result.output, prompt);
});
