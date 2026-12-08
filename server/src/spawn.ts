import { execFile, spawn } from 'node:child_process';
import { triggerDataDir } from './platform.js';
import { existsSync, appendFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

/** Desktop renders sessions from its per-session mirror cache in
 * User/acp-messages/<uuid>.db — which never learns about externally-written
 * turns (panel-driven loops). after we release a session the user opening it
 * in Desktop must see the full fresh history, so invalidate the mirror: next
 * open forces a complete rebuild from the central store.
 * filename IS the session uuid (no hashing) — mapped via state.vscdb
 * `windsurf.acp.messageStore.session.acp/devin-cli/<codename>`. best-effort:
 * locked files (Desktop holding them) can't be renamed, but a closed Desktop
 * or untouched session always can. */
function invalidateDevinMirrorCache(sessionId: string): void {
  try {
    const appdata = process.env.APPDATA ?? '';
    const vscdb = join(appdata, 'Devin', 'User', 'globalStorage', 'state.vscdb');
    if (!existsSync(vscdb)) return;
    const db = new DatabaseSync(vscdb);
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(
      `windsurf.acp.messageStore.session.acp/devin-cli/${sessionId}`,
    ) as { value: string } | undefined;
    db.close();
    if (!row) return;
    const uuid = (JSON.parse(row.value) as { uuid?: string }).uuid;
    if (!uuid) return;
    const mirrorDir = join(appdata, 'Devin', 'User', 'acp-messages');
    let invalidated = 0;
    for (const suffix of ['.db', '.db-shm', '.db-wal']) {
      const f = join(mirrorDir, uuid + suffix);
      try {
        renameSync(f, `${f}.invalidated`);
        invalidated++;
      } catch { /* absent or locked — fine */ }
    }
    injectDebug(`mirror invalidate ${sessionId} uuid=${uuid.slice(0, 8)} files=${invalidated}`);
  } catch { /* best effort */ }
}
import type { Vendor } from './types.js';
import { devinVendor } from './vendors/devin.js';
import { codexVendor } from './vendors/codex.js';
import { dshVendor, writeDshOverlay, dshCredentialEnv } from './vendors/dsh.js';
import { getDefaultDevinAcp, DevinAcpClient, type AcpTurnCompleteInfo } from './acpClient.js';
import { getCodexAppServer } from './codexAppServer.js';
import { getDshAcp } from './dshAcpClient.js';

// Panel-spawned sessions: the user writes a prompt, picks a workspace and a
// model in the panel — we launch the vendor CLI detached in that directory.
// The session is a real vendor session (shows up in the vendor's own app),
// carries the trigger protocol in its initial prompt, and joins the flow by
// itself through the globally-installed MCP tools. No desktop app needed.

export interface SpawnRequest {
  vendor: Vendor;
  cwd: string;
  model?: string;
  thoughtLevel?: string;
  speed?: string;
  prompt: string;
  /** pairing preamble: node label + pairing code + trigger instructions */
  pairingText: string;
  /** user's chosen node name — applied as the session title via _cognition.ai/session/rename */
  label?: string;
  /** panel node id — injected into ACP session MCP headers for zero-code binding */
  nodeId?: string;
  onChunk?: (delta: string) => void;
  /** process exit for headless CLI spawns (codex/dsh) — code null on spawn error */
  onExit?: (code: number | null) => void;
  /** stderr stream for headless CLI spawns — errors never reach stdout */
  onStderr?: (delta: string) => void;
  /** resume an existing vendor session instead of starting fresh (drag-in continuity) */
  resumeSessionId?: string;
  onTurnComplete?: (info: AcpTurnCompleteInfo) => void;
}

export interface SpawnResult {
  ok: boolean;
  pid?: number;
  error?: string;
  logFile?: string;
  /** vendor-side session id when the control plane reports one (devin via ACP) */
  vendorSessionId?: string;
  needsAuth?: boolean;
}

export interface SpawnCapability {
  vendor: Vendor;
  spawnable: boolean;
  reason?: string;
  models: string[];
  needsAuth?: string;
}

const MODEL_PRESETS: Partial<Record<Vendor, string[]>> = {
  devin: [], // populated live from `devin models` when authenticated
  codex: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
  dsh: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
  antigravity: [
    'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low',
    'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-neon-xhigh',
    'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
    'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-opus-5-5-low', 'claude-opus-5-5-max',
    'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'claude-sonnet-5-5-low',
    'flash_lite',
  ],
};

function logDir(): string {
  const d = join(tmpdir(), 'trigger-spawned');
  mkdirSync(d, { recursive: true });
  return d;
}

async function resolveBinary(vendor: Vendor): Promise<string> {
  injectDebug('resolveBinary start');
  const adapter = vendor === 'devin' ? devinVendor : vendor === 'dsh' ? dshVendor : codexVendor;
  return (await adapter.headless?.resolveBinary()) ?? vendor;
}

/** fire-and-forget spawn; the session lives on its own and joins via MCP */
export async function spawnVendorSession(req: SpawnRequest): Promise<SpawnResult> {
  const binary = await resolveBinary(req.vendor);
  const fullPrompt = `${req.pairingText}\n\n---\n\n面板交给你的第一个任务：\n${req.prompt}`;

  // devin: drive the ACP control plane — the session is created inside the
  // shared daemon-backed store with full structure: we learn the session id,
  // the user sees it in Devin Desktop, and we can keep injecting turns later.
  if (req.vendor === 'devin') {
    const safeCwd = existsSync(req.cwd) ? req.cwd : homedir();
    // always the default client: model is a per-session config option, so a
    // single authenticated daemon child serves every model choice
    const client = getDefaultDevinAcp(binary);
    let created = await client.sessionNew(safeCwd, { nodeId: req.nodeId });
    // resilience: the shared child can be killed mid-flight (watchdog, crashes)
    // — the first failure reaps the corpse, the retry rides the respawned
    // process (which re-auths silently via the harvested CLI key)
    if (!created.sessionId && /进程退出|不可用|卡死|重建/.test(created.error ?? '')) {
      await new Promise((r) => setTimeout(r, 1500));
      created = await client.sessionNew(safeCwd, { nodeId: req.nodeId });
    }
    if (!created.sessionId) {
      return { ok: false, error: created.error, needsAuth: created.needsAuth };
    }
    injectLoaded.add(created.sessionId);
    sessionNodeMap.set(created.sessionId, req.nodeId ?? '');
    for (const [configId, value] of [
      ['model', req.model],
      ['thought_level', req.thoughtLevel],
      ['speed', req.speed],
    ] as const) {
      if (!value) continue;
      const cfg = await client.sessionSetConfig(created.sessionId, configId, value);
      if (!cfg.ok) console.warn(`[spawn] set ${configId}=${value} failed:`, cfg.error);
    }
    if (req.label) {
      const titled = req.label.startsWith('[T]') ? req.label : `[T] ${req.label}`;
      const ren = await client.sessionRename(created.sessionId, titled);
      if (!ren.ok) console.warn(`[spawn] rename failed:`, ren.error);
    }
    const sent = await client.sessionPrompt(created.sessionId, fullPrompt, {
      onChunk: req.onChunk,
      onTurnComplete: req.onTurnComplete,
    });
    if (!sent.ok) return { ok: false, error: sent.error, vendorSessionId: created.sessionId };
    return { ok: true, vendorSessionId: created.sessionId };
  }

  // codex: app-server protocol creation — thread/start + first turn, a real
  // vscode-source citizen visible in the desktop app. kills the legacy exec-spawn
  // path (second-class invisible sessions + MCP pairing dance fragility).
  if (req.vendor === 'codex' && (await getCodexAppServer(binary).ensureStarted())) {
    const client = getCodexAppServer(binary);
    const safeCwd = existsSync(req.cwd) ? req.cwd : homedir();
    const ts = await client.threadStart(safeCwd);
    if (!ts.ok || !ts.threadId) return { ok: false, error: ts.error ?? 'thread/start 失败' };
    // first turn carries the pairing-free task — protocol-driven, so the footer
    // only needs the MCP-forbiddance, not the join dance
    const footer = [
      '---',
      `【Trigger 编排节点「${req.label ?? '未命名'}」】你由 Trigger 面板创建，稍后会由面板直接驱动，无需调用任何 trigger_ 开头的 MCP 工具。`,
    ].join(String.fromCharCode(10));
    // fire-and-forget: creation returns as soon as the turn is ACCEPTED — the
    // user watches it stream in the desktop app
    void client.turnStart(ts.threadId, `${req.prompt}${String.fromCharCode(10)}${String.fromCharCode(10)}${footer}`, 'medium');
    return { ok: true, vendorSessionId: ts.threadId };
  }

  // dsh: ACP protocol creation — session/new + first prompt. symmetric to codex.
  if (req.vendor === 'dsh' && (await getDshAcp().ensureStarted())) {
    const client = getDshAcp();
    const safeCwd = existsSync(req.cwd) ? req.cwd : homedir();
    const sn = await client.sessionNew(safeCwd);
    if (!sn.ok || !sn.sessionId) return { ok: false, error: sn.error ?? 'session/new 失败' };
    const footer = [
      '---',
      `【Trigger 编排节点「${req.label ?? '未命名'}」】你由 Trigger 面板创建，稍后会由面板直接驱动，无需调用任何 trigger_ 开头的 MCP 工具。`,
    ].join(String.fromCharCode(10));
    void client.sessionPrompt(sn.sessionId, `${req.prompt}${String.fromCharCode(10)}${String.fromCharCode(10)}${footer}`);
    return { ok: true, vendorSessionId: sn.sessionId };
  }

  // codex / dsh: process-per-run headless CLIs. the prompt rides stdin (the
  // "-" arg) — Windows command-line length limits make arg-passing fragile.
  // the process stays alive while the agent works or long-polls trigger_await,
  // so one run can carry a whole flow loop.
  let args: string[];
  let env: NodeJS.ProcessEnv = { ...process.env, CI: '1' };
  if (req.vendor === 'codex') {
    args = req.resumeSessionId
      ? ['exec', 'resume', req.resumeSessionId, '--skip-git-repo-check']
      : ['exec', '--skip-git-repo-check'];
    if (req.model) args.push('-m', req.model);
    args.push('-');
  } else if (req.vendor === 'dsh') {
    const overlay = writeDshOverlay({
      model: req.model,
      reasoningEffort: req.thoughtLevel,
      triggerBridgePath: stableBridgePathForOverlay(),
    });
    // resume semantics (empirically mapped 2026-12-01): the id must carry the
    // `session-` prefix (bare uuid errors "does not exist"), and the process
    // must run from the session's ORIGINAL workdir — sessions are workdir-bound
    // ("was recorded in X, not Y"). the engine supplies that cwd via req.cwd.
    // desktop-open sessions refuse with "already owned by an active write handle"
    // (single-writer, same disease as codex) — the engine degrades to fresh.
    args = req.resumeSessionId
      ? ['--profile', 'headless', '--patch', overlay, '--session-id', `session-${req.resumeSessionId}`, '-']
      : ['--profile', 'headless', '--patch', overlay, '-'];
    env = { ...env, ...dshCredentialEnv(), DSH_PERMISSION_MODE: 'workspace-write' };
  } else {
    return { ok: false, error: `${req.vendor} 不支持面板创建会话` };
  }

  const logFile = join(logDir(), `${req.vendor}-${Date.now()}.log`);
  try {
    // no detached: on Windows detached:true forces a NEW CONSOLE WINDOW for the
    // child (documented behavior) — the black terminal popup users see. windows
    // children outlive their parent by default anyway, so unref+windowsHide is
    // the correct combination for a hidden long-running agent process.
    // dsh bypass: the .cmd shim layer is pure pathology on Windows — shell:true
    // misquotes full paths (exit 1 silence) and cmd.exe creation inside the
    // electron-bundled server fails with misleading ENOENT. the shim is just
    // `node %dp0%/node_modules/@deepseek-ai/dsh/lib/bin.js` — call node on the
    // entry directly: no shell, correct exit codes, clean stdin pipes.
    // process.execPath in the packaged server is electron-as-node already
    // (ELECTRON_RUN_AS_NODE propagates through env), which IS a node runtime.
    let spawnBin = binary;
    let spawnArgs = args;
    let useShell = process.platform === 'win32' && binary.endsWith('.cmd');
    if (req.vendor === 'dsh' && process.platform === 'win32') {
      const binJs = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(binJs)) {
        spawnBin = 'node';
        // real node required: dsh fingerprint-detects and REFUSES the electron runtime (node-addon-require-builtin unsupported). bare node resolves via PATH in CreateProcess — the user has node installed globally (npm shim exists).
        spawnArgs = [binJs, ...args];
        useShell = false;
        env = { ...env, ELECTRON_RUN_AS_NODE: '1' };
      }
    }
    const child = spawn(spawnBin, spawnArgs, {
      cwd: req.cwd,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
      env,
    });
    child.stdout?.on('data', (d: Buffer) => {
      appendFileSync(logFile, d);
      req.onChunk?.(d.toString('utf8'));
    });
    child.stderr?.on('data', (d: Buffer) => {
      appendFileSync(logFile, d);
      req.onStderr?.(d.toString('utf8'));
    });
    child.on('error', (err) => {
      appendFileSync(logFile, `[spawn error] ${err.message} | bin=${spawnBin} | args=${JSON.stringify(spawnArgs).slice(0, 300)} | cwd=${req.cwd}`);
      req.onExit?.(null);
    });
    child.on('close', (code) => req.onExit?.(code));
    if (child.stdin) {
      child.stdin.write(fullPrompt, 'utf8');
      child.stdin.end();
    }
    child.unref();
    return { ok: true, pid: child.pid, logFile };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** the bridge path used inside dsh patch overlays — the stable runtime copy */
function stableBridgePathForOverlay(): string | undefined {
  const p = join(triggerDataDir(), 'runtime', 'mcp-stdio-bridge.mjs');
  return existsSync(p) ? p : undefined;
}

/** live model list for devin via the ACP session config options; presets elsewhere */
export interface ConfigCatalogEntry {
  id: string;
  name: string;
  currentValue: string;
  options: { value: string; name: string }[];
}
const devinCatalogCache: { catalog: ConfigCatalogEntry[]; at: number } = { catalog: [], at: 0 };

export function bustDevinCatalogCache(): void {
  devinCatalogCache.catalog = [];
  devinCatalogCache.at = 0;
}

export async function getDevinConfigCatalog(): Promise<ConfigCatalogEntry[]> {
  // fresh cache for an hour — the catalog rarely changes and the probe costs
  // a throwaway session create/delete roundtrip
  if (devinCatalogCache.catalog.length && Date.now() - devinCatalogCache.at < 3600_000) {
    return devinCatalogCache.catalog;
  }
  try {
    const binary = await resolveBinary('devin');
    const catalog = await getDefaultDevinAcp(binary).probeConfigOptions();
    if (catalog.length) {
      devinCatalogCache.catalog = catalog;
      devinCatalogCache.at = Date.now();
      return catalog;
    }
  } catch { /* fall through */ }
  return [];
}

export async function listModelsRich(vendor: Vendor): Promise<{ value: string; name: string }[]> {
  if (vendor === 'devin') {
    const catalog = await getDevinConfigCatalog();
    const options = catalog.find((c) => c.id === 'model')?.options ?? [];
    // the raw catalog is dominated by ~70 fusion main×sidekick permutations —
    // surface the real models first (server order preserved), sink fusions
    // to the bottom so the dropdown stops looking like a garbled wall
    const base = options.filter((o) => !o.value.startsWith('fusion-'));
    const fusion = options.filter((o) => o.value.startsWith('fusion-'));
    return [...base, ...fusion];
  }
  return (MODEL_PRESETS[vendor] ?? []).map((m) => ({ value: m, name: m }));
}

export async function listModels(vendor: Vendor): Promise<string[]> {
  return (await listModelsRich(vendor)).map((m) => m.value);
}

// ---------- API key persistence ----------
// ACP credentials are in-memory per process BY DESIGN (anti-misattribution).
// the official persistence path is `authenticate` with _meta.api_key — the
// user pastes a key once, we store it locally and auto-auth on every boot.
import { readFileSync, writeFileSync } from 'node:fs';
import { antigravityBridgeAvailable } from './antigravityBridge.js';

function triggerConfigPath(): string {
  return join(triggerDataDir(), 'config.json');
}

export function loadTriggerConfig(): { devinApiKey?: string; browserAuthedOnce?: boolean } {
  try {
    return JSON.parse(readFileSync(triggerConfigPath(), 'utf8')) as { devinApiKey?: string };
  } catch {
    return {};
  }
}

export function saveTriggerConfig(patch: { devinApiKey?: string; browserAuthedOnce?: boolean }): void {
  const cur = loadTriggerConfig();
  const next = { ...cur, ...patch };
  mkdirSync(dirname(triggerConfigPath()), { recursive: true });
  writeFileSync(triggerConfigPath(), JSON.stringify(next, null, 2), 'utf8');
}

/** silent boot-time auth: if an api key is stored, authenticate without any browser */
export async function tryAutoAuth(): Promise<boolean> {
  const cfg = loadTriggerConfig();
  try {
    const binary = await resolveBinary('devin');
    const client = getDefaultDevinAcp(binary);
    if (cfg.devinApiKey) {
      const res = await client.authenticate(cfg.devinApiKey);
      return res.ok;
    }
    if (cfg.browserAuthedOnce) {
      // the user authorized in the browser before — devin.ai still holds that
      // session, so the PKCE flow auto-approves with zero clicks. a browser
      // tab flashes for a few seconds per boot; pasting an API key once in the
      // spawn dialog removes even that.
      void client.authenticate().catch(() => undefined);
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

/** one-click login. devin: the ACP `authenticate` method starts the PKCE
   * browser flow directly — no terminal, no menu, browser opens by itself and
   * the promise resolves when authorization completes (seconds when the
   * browser already has a devin.ai session). codex still needs its TUI. */
export async function launchAuthFlow(vendor: Vendor, apiKey?: string): Promise<{ ok: boolean; error?: string }> {
  if (vendor === 'devin') {
    const binary = await resolveBinary('devin');
    const client = getDefaultDevinAcp(binary);
    if (apiKey) {
      // key-based auth completes in-process with no browser at all — persist
      // the key on success so every future boot is silent too
      const res = await client.authenticate(apiKey);
      if (res.ok) saveTriggerConfig({ devinApiKey: apiKey });
      return res;
    }
    // respond immediately — the PKCE flow lives in the persistent acp child and
    // completes whenever the user finishes in the browser. a failure within the
    // first seconds (no binary, transport dead) is worth reporting though.
    const authPromise = client.authenticate();
    const early = await Promise.race([
      authPromise,
      new Promise<null>((r) => setTimeout(() => r(null), 2500)),
    ]);
    if (early !== null && !early.ok) return { ok: false, error: early.error };
    authPromise.then((r) => {
      if (r.ok) saveTriggerConfig({ browserAuthedOnce: true });
    }).catch(() => undefined);
    return { ok: true };
  }
  const cmds: Partial<Record<Vendor, { bin: string; args: string[] }>> = {
    codex: { bin: 'codex', args: ['login'] },
  };
  const spec = cmds[vendor];
  if (!spec) return { ok: false, error: vendor + ' 不支持' };
  try {
    if (process.platform === 'darwin') {
      // Give Terminal the native login command; pass AppleScript arguments separately.
      const script = `on run argv
 tell application "Terminal"
 activate
 do script (quoted form of (item 1 of argv) & " login")
 end tell
 end run`;
      const binary = await resolveBinary('codex');
      return await new Promise((resolve) => {
        execFile('/usr/bin/osascript', ['-e', script, binary], { timeout: 10000 }, (err) => {
          resolve(err
            ? { ok: false, error: '无法打开终端。请在终端手动执行 codex login。' }
            : { ok: true });
        });
      });
    }
    if (process.platform !== 'win32') return { ok: false, error: '请在终端手动执行 codex login。' };
    // the auth flow is an interactive TUI that reads raw console keys — pipes
    // can't reach it. launch it in a visible terminal window instead; the user
    // just presses Enter (browser login is the default selection).
    const child = spawn('cmd.exe', ['/c', 'start', '"TriggerLogin"', 'cmd', '/k', '""' + spec.bin + '" ' + spec.args.join(' ') + '"'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** inject a user message into an existing devin session — the control-plane
   * upgrade that replaces clipboard pairing for dragged-in sessions */
function injectDebug(step: string): void {
  try {
    const p = join(homedir(), 'AppData/Roaming/trigger/inject-debug.log');
    appendFileSync(p, new Date().toISOString().slice(11, 19) + ' ' + step + String.fromCharCode(10));
  } catch { /* */ }
}

/** the CLI's own credentials — devin auth login writes an api_key here, and
 * unlike ACP's in-memory PKCE this is a durable server-side key. reusing it
 * frees injection from the browser dance entirely (the wedge suspect). */
function cliCredentialsKey(): string | undefined {
  try {
    const p = join(homedir(), 'AppData/Roaming/devin/credentials.toml');
    if (!existsSync(p)) return undefined;
    const m = readFileSync(p, 'utf-8').match(/api_key\s*=\s*"([^"]+)"/);
    return m?.[1];
  } catch { return undefined; }
}

const injectLoaded = new Set<string>();
const sessionNodeMap = new Map<string, string>();

/** give a session back to the wild: close it in the inject client so Devin
 * Desktop/CLI can attach again. no-op if we never opened/loaded it — sessions
 * the user merely watched never get disturbed. */
export async function releaseDevinSession(sessionId: string): Promise<{ ok: boolean; error?: string }> {
  sessionNodeMap.delete(sessionId);
  if (!injectLoaded.has(sessionId)) return { ok: false, error: 'not-loaded' };
  const client = getInjectClient(await resolveBinary('devin'));
  // trigger_done fires mid-turn — the agent often keeps working for many
  // minutes after reporting done, and session/close is refused for the whole
  // window ("Cannot disconnect while the agent is working"). timers can't
  // guess that length (observed: 9 minutes), so wait for the turn-end event
  // itself — the moment the prompt round trip resolves.
  if (client.isTurnActive(sessionId)) {
    injectDebug('release ' + sessionId + ' — turn active, waiting for turn end');
    await Promise.race([
      client.whenTurnIdle(sessionId),
      new Promise((r) => setTimeout(r, 45 * 60 * 1000)),
    ]);
    injectDebug('release ' + sessionId + ' — turn idle now, closing');
  }
  if (client.isTurnActive(sessionId)) {
    // a fresh turn started while we waited (loop re-injection) — don't close
    // out from under it; the engine will schedule release again at the end of
    // that visit
    return { ok: false, error: 'turn-restarted' };
  }
  try {
    const r = await client.sessionClose(sessionId);
    if (r.ok) {
      injectLoaded.delete(sessionId);
      invalidateDevinMirrorCache(sessionId);
    }
    injectDebug('release ' + sessionId + ' ok=' + r.ok + (r.error ? ' err=' + r.error.slice(0, 50) : ''));
    return r;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function getInjectClient(binary: string): DevinAcpClient {
  const client = getDefaultDevinAcp(binary);
  if (client.listenerCount('exit') === 0) {
    client.on('exit', () => {
      injectLoaded.clear();
      sessionNodeMap.clear();
    });
  }
  return client;
}

async function resolveValidSessionCwd(sessionId: string, preferredCwd: string): Promise<string> {
  if (preferredCwd && existsSync(preferredCwd)) return preferredCwd;
  try {
    const sessions = await devinVendor.listSessions();
    const saved = sessions.find((s) => s.sessionId === sessionId)?.cwd;
    if (saved && existsSync(saved)) return saved;
  } catch { /* ignore */ }
  return existsSync(process.cwd()) ? process.cwd() : homedir();
}

export async function injectIntoDevinSession(
  sessionId: string,
  cwd: string,
  text: string,
  opts?: {
    nodeId?: string;
    onChunk?: (delta: string) => void;
    onTurnComplete?: (info: AcpTurnCompleteInfo) => void;
  },
): Promise<{ ok: boolean; error?: string; needsAuth?: boolean }> {
  injectDebug('inject ENTERED sid=' + sessionId + ' node=' + (opts?.nodeId ?? '-'));
  const binary = await resolveBinary('devin');
  const client = getInjectClient(binary);
  if (!client.authed) {
    const cfg = loadTriggerConfig();
    injectDebug('auth start key=' + (cliCredentialsKey() ? 'harvested' : 'none'));
    const auth = await client.authenticate((typeof cfg.devinApiKey === 'string' && cfg.devinApiKey ? cfg.devinApiKey : undefined) ?? cliCredentialsKey());
    injectDebug('auth done ok=' + auth.ok);
    if (!auth.ok) return { ok: false, error: '注入客户端认证失败：' + (auth.error ?? '未知'), needsAuth: true };
  }
  const targetNode = opts?.nodeId ?? '';
  // Fast path: if this exact process already holds the session open with the
  // matching nodeId MCP header, prompt directly without reloading history.
  if (sessionNodeMap.has(sessionId) && sessionNodeMap.get(sessionId) === targetNode) {
    injectDebug('prompt-first start');
    const direct = await client.sessionPrompt(sessionId, text, {
      onChunk: opts?.onChunk,
      onTurnComplete: opts?.onTurnComplete,
    });
    injectDebug('prompt-first done ok=' + direct.ok + ' err=' + (direct.error ?? '-').slice(0, 60));
    if (direct.ok) return { ok: true };
    sessionNodeMap.delete(sessionId);
    injectLoaded.delete(sessionId);
    if (/already open in another process|open in another/i.test(direct.error ?? '')) {
      return { ok: false, error: '会话正被 Devin Desktop/CLI 占用——请先在那里关闭它，或改用面板创建的会话节点' };
    }
  } else if (sessionNodeMap.has(sessionId)) {
    // Session was open under a different node identity — close and reload with the new nodeId header
    await client.sessionClose(sessionId).catch(() => undefined);
    sessionNodeMap.delete(sessionId);
    injectLoaded.delete(sessionId);
  }
  const safeCwd = await resolveValidSessionCwd(sessionId, cwd);
  injectDebug('load start cwd=' + safeCwd);
  const loaded = await client.sessionLoad(sessionId, safeCwd, { nodeId: opts?.nodeId });
  injectDebug('load done ok=' + loaded.ok + ' err=' + (loaded.error ?? '-').slice(0, 60));
  if (!loaded.ok) {
    const lock = loaded.errorKind === 'session_locked' || /already open in another process|open in another/i.test(loaded.error ?? '');
    const pidHint = loaded.lockHolderPid ? ` (PID ${loaded.lockHolderPid})` : '';
    return {
      ok: false,
      error: lock
        ? `会话正被 Devin Desktop/CLI 占用${pidHint}——请先在那里关闭它，或改用面板创建的会话节点`
        : loaded.error,
      needsAuth: /auth/i.test(loaded.error ?? ''),
    };
  }
  injectLoaded.add(sessionId);
  sessionNodeMap.set(sessionId, targetNode);
  const sent = await client.sessionPrompt(sessionId, text, {
    onChunk: opts?.onChunk,
    onTurnComplete: opts?.onTurnComplete,
  });
  return { ok: sent.ok, error: sent.error };
}

/** deepseek-class users have no auth.json and NO OpenAI login — their
 *  credentials live in the custom provider config. auth.json existence is the
 *  wrong spawnability test for them (blocked the create button entirely). */
function codexUsesCustomProvider(home: string): boolean {
  try {
    const toml = readFileSync(join(home, '.codex', 'config.toml'), 'utf-8');
    const m = toml.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
    return !!m && m[1] !== 'openai';
  } catch {
    return false;
  }
}

export async function spawnCapabilities(): Promise<SpawnCapability[]> {
  const home = homedir();
  const codexAuth = join(home, '.codex', 'auth.json');
  let devinAuthed = false;
  try {
    const binary = await resolveBinary('devin');
    devinAuthed = await getDefaultDevinAcp(binary).probeAuth();
  } catch { /* binary missing or probe failed */ }
  return [
    {
      vendor: 'devin',
      spawnable: devinAuthed,
      reason: devinAuthed ? undefined : '点一下即可登录（浏览器自动授权，约 5 秒）',
      models: MODEL_PRESETS.devin ?? [],
      needsAuth: devinAuthed ? undefined : 'devin auth login',
    },
    {
      vendor: 'codex',
      spawnable: existsSync(codexAuth) || codexUsesCustomProvider(home),
      reason: existsSync(codexAuth) || codexUsesCustomProvider(home) ? undefined : '需要先 codex login',
      models: MODEL_PRESETS.codex ?? [],
      needsAuth: existsSync(codexAuth) || codexUsesCustomProvider(home) ? undefined : 'codex login',
    },
    {
      vendor: 'antigravity',
      spawnable: antigravityBridgeAvailable(),
      reason: antigravityBridgeAvailable() ? undefined : 'antigravity 桥未上线——启动 antigravity 即可（trigger-bridge 插件热加载）',
      models: MODEL_PRESETS.antigravity ?? [],
    },
    {
      vendor: 'dsh',
      spawnable: existsSync(join(home, '.dsh', '.credentials.yaml')),
      reason: existsSync(join(home, '.dsh', '.credentials.yaml')) ? undefined : '需要 ~/.dsh/.credentials.yaml 凭据（桌面版登录后自动生成）',
      models: MODEL_PRESETS.dsh ?? [],
    },
  ];
}
