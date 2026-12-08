import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'darwin');
const fromSource = process.argv[2] === '--source';
const app = resolve(process.argv[2] ?? 'dist/mac-arm64/Trigger.app');
const executable = fromSource
  ? resolve('node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  : join(app, 'Contents', 'MacOS', 'Trigger');
const root = await mkdtemp(join(tmpdir(), 'trigger-macos-smoke-'));
const home = join(root, 'home');
const userData = join(root, 'profile');
await mkdir(home);

async function reservePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
const reservations = await Promise.all([reservePort(), reservePort()]);
const [port, debugPort] = reservations.map(s => s.address().port);
await Promise.all(reservations.map(s => new Promise((ok) => s.close(ok))));
const base = 'http://127.0.0.1:' + port;
const env = { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), TRIGGER_PORT: String(port), TMPDIR: root, PATH: '/usr/bin:/bin' };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(executable, [
  ...(fromSource ? ['.'] : []), '--user-data-dir=' + userData, '--remote-debugging-port=' + debugPort, '--remote-debugging-address=127.0.0.1',
], { env, stdio: ['ignore', 'inherit', 'inherit'] });
const closed = once(child, 'close');
const graph = {
  id: 'mac-native-smoke', name: 'macOS native smoke', edges: [],
  nodes: [{
    id: 'zsh', type: 'agent', label: 'Native shell', adapter: 'shell', promptTemplate: '{{input}}',
    workdir: home, position: { x: 0, y: 0 },
    config: { command: '[[ -n "$ZSH_VERSION" ]] && printf "%s" "$TRIGGER_PROMPT"' },
  }],
};
const input = '中文 spaces $HOME ; "quoted"';
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) { last = err; }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Trigger exited during startup');
    await delay(150);
  }
  throw new Error('Desktop smoke timed out', { cause: last });
}
async function request(path, options) {
  return fetch(base + path, { signal: AbortSignal.timeout(2000), ...options });
}
try {
  const page = await until(async () => {
    const r = await fetch('http://127.0.0.1:' + debugPort + '/json/list', { signal: AbortSignal.timeout(1000) });
    return (await r.json()).find(t => t.type === 'page' && t.url === base + '/');
  });
  const ui = new WebSocket(page.webSocketDebuggerUrl);
  try {
    await new Promise((ok, fail) => {
      ui.addEventListener('open', ok, { once: true });
      ui.addEventListener('error', fail, { once: true });
    });
    await until(async () => await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('renderer did not respond')), 1500);
      ui.addEventListener('message', event => {
        clearTimeout(timer);
        ok(JSON.parse(event.data).result?.result?.value === true);
      }, { once: true });
      ui.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
        params: { expression: "Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes('创建会话'))", returnByValue: true } }));
    }));
  } finally { ui.close(); }
  const response = await request('/api/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ graph, input }),
  });
  assert.equal(response.status, 200);
  const { runId } = await response.json();
  const node = await until(async () => {
    const runs = await (await request('/api/runs')).json();
    const n = runs.find(run => run.id === runId)?.nodes.zsh;
    return n && ['done', 'failed'].includes(n.status) ? n : null;
  });
  assert.equal(node.status, 'done', node.error);
  assert.equal(node.output.split('\n').at(-1), input); // engine prepends a graph-context header
  const stored = JSON.parse(await readFile(join(home, 'Library', 'Application Support', 'trigger', 'data', 'graphs.json'), 'utf8'));
  assert.equal(stored[0].id, graph.id);
  assert.equal((await request('/api/devin/reload-acp', { method: 'POST' })).status, 501);
  console.log('PASS (' + (fromSource ? 'source' : 'packaged') + '): renderer, loopback API, native zsh, graph persistence, Windows-only action guard');
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await Promise.race([closed, delay(4000)]);
  // The Electron parent should stop the embedded server on exit.
  const stillRunning = await fetch(base, { signal: AbortSignal.timeout(500) }).then(() => true, () => false);
  assert.equal(stillRunning, false, 'embedded server kept listening after desktop quit');
  console.log('Isolated test profile: ' + root);
}
