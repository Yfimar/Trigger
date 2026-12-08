import { appendFileSync as _crashLog, mkdirSync as _mkd, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { triggerDataDir } from './platform.js';
const _logFile = join(triggerDataDir(), 'server-crash.log');
function _clog(kind: string, err: unknown): void {
  try {
    _mkd(triggerDataDir(), { recursive: true });
    _crashLog(_logFile, new Date().toISOString() + ' [' + kind + '] ' + (err instanceof Error ? err.stack : String(err)) + String.fromCharCode(10));
  } catch { /* */ }
}
process.on('uncaughtException', (e) => { _clog('uncaught', e); });
process.on('unhandledRejection', (e) => { _clog('unhandledRejection', e); });
import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { existsSync, readFileSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { FlowEngine, adapters } from './engine.js';
import { loadGraphs, saveGraph, deleteGraph, updateNodeSessionInGraphs, updateNodeConfigInGraphs, getOutputRecords } from './store.js';
import { scanSessions, readSession, type SessionSummary } from './sessionReader.js';
import { mountMcp } from './mcpServer.js';
import { installFor, installAll, installStatus, ensureStableRuntime } from './installer.js';
import { codexVendor } from './vendors/codex.js';
import { devinVendor } from './vendors/devin.js';
import { antigravityVendor } from './vendors/antigravity.js';
import { dshVendor } from './vendors/dsh.js';
import { spawnVendorSession, spawnCapabilities, listModelsRich, launchAuthFlow, injectIntoDevinSession, releaseDevinSession, getDevinConfigCatalog, loadTriggerConfig, tryAutoAuth, bustDevinCatalogCache } from './spawn.js';
import { getDefaultDevinAcp } from './acpClient.js';
import type { Graph, RunState, Vendor } from './types.js';
import { buildTriggerPreamble } from './triggers.js';
import { ensureAntigravityBridgePlugin } from './antigravityPluginInstall.js';
import { readAgyLatestOutput } from './antigravityDriver.js';

const PORT = Number(process.env.TRIGGER_PORT ?? 4319);
const app = express();
app.use(express.json({ limit: '2mb' }));

const engine = new FlowEngine();
const vendors = [codexVendor, devinVendor, antigravityVendor, dshVendor];

// ---------- websocket broadcast ----------
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(msg: unknown) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(data);
  }
}

engine.on('update', (run: RunState) => {
  broadcast({ type: 'run-update', run });
});

// application-level heartbeat: browser WebSockets can't see protocol pings, and
// a half-open connection (sleep/hibernate) never fires onclose — without proof
// of life the client can't tell "idle" from "dead". 20s beat, client watchdog
// force-reconnects after ~2 missed beats.
setInterval(() => broadcast({ type: 'ping', ts: Date.now() }), 20000);

// inbox events (binding, self-created nodes, task queue changes) go to the panel
engine.inbox.on('bound', (ev) => broadcast({ type: 'inbox-bound', ...ev }));
engine.inbox.on('self-created', (ev) => broadcast({ type: 'inbox-self-created', ...ev }));
engine.inbox.on('task-enqueued', (ev) => broadcast({ type: 'inbox-task', nodeId: ev.nodeId }));
engine.inbox.on('session-reassigned', (ev: { nodeId: string; sessionId: string }) => {
  updateNodeSessionInGraphs(ev.nodeId, ev.sessionId);
  broadcast({ type: 'inbox-session-reassigned', ...ev });
});

engine.inbox.on('node-config-patch', (ev: { nodeId: string; patch: Record<string, unknown> }) => {
  updateNodeConfigInGraphs(ev.nodeId, ev.patch);
  broadcast({ type: 'node-config-patch', ...ev });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'runs', runs: engine.listRuns() }));
});

// ---------- MCP control plane ----------
mountMcp(app, engine.inbox, (nodeId) => {
  for (const g of loadGraphs()) {
    const n = g.nodes.find((x) => x.id === nodeId);
    if (n) return n.label;
  }
  return undefined;
});

// ---------- graph CRUD ----------
app.get('/api/graphs', (_req, res) => {
  res.json(loadGraphs());
});

app.get('/api/outputs/:nodeId', (req, res) => {
  res.json(getOutputRecords(req.params.nodeId));
});

app.post('/api/graphs', (req, res) => {
  const graph = req.body as Graph;
  if (!graph?.id || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    res.status(400).json({ error: 'invalid graph' });
    return;
  }
  saveGraph(graph);
  res.json({ ok: true });
});

app.delete('/api/graphs/:id', (req, res) => {
  deleteGraph(req.params.id);
  res.json({ ok: true });
});

// ---------- runs ----------
app.post('/api/runs', async (req, res) => {
  const { graph, input } = req.body as { graph: Graph; input?: string };
  if (!graph?.nodes?.length) {
    res.status(400).json({ error: 'graph required' });
    return;
  }
  saveGraph(graph);
  const run = await engine.startRun(graph, input ?? '');
  res.json({ runId: run.id });
});

app.post('/api/runs/:id/stop', (req, res) => {
  for (const nodeId of Object.keys(engine.getRun(req.params.id)?.nodes ?? {})) {
    engine.inbox.cancelNode(nodeId, 'run stopped');
  }
  res.json({ ok: engine.stopRun(req.params.id) });
});

app.get('/api/runs', (_req, res) => {
  res.json(engine.listRuns());
});

// ---------- adapters ----------
app.get('/api/adapters', (_req, res) => {
  res.json(
    Object.values(adapters).map((a) => ({
      kind: a.kind,
      unavailableReason: a.unavailableReason ?? null,
    })),
  );
});

// ---------- vendor session enumeration (the drag-in source) ----------
app.get('/api/vendor-sessions', async (_req, res) => {
  const result: Record<string, Awaited<ReturnType<(typeof codexVendor)['listSessions']>>> = {};
  await Promise.all(
    vendors.map(async (v) => {
      try {
        result[v.vendor] = await v.listSessions();
      } catch {
        result[v.vendor] = [];
      }
    }),
  );
  res.json(result);
});

app.get('/api/vendor-sessions/transcript', async (req, res) => {
  const vendor = String(req.query.vendor ?? '') as Vendor;
  const path = String(req.query.path ?? '');
  const adapter = vendors.find((v) => v.vendor === vendor);
  // path may carry a #fragment with the session id (devin cli store is one big db)
  const fsPath = path.split('#')[0];
  if (!adapter?.readTranscript || !path || !existsSync(fsPath)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  try {
    const entries = await adapter.readTranscript(path);
    res.json(entries.slice(-80));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------- pairing / inbox / manual completion ----------

// generate a pairing code + the kick text to paste into the session
app.post('/api/nodes/:nodeId/kick', (req, res) => {
  const nodeId = req.params.nodeId;
  const { label, triggers } = req.body as { label?: string; triggers?: { name: string; targetLabel: string; edgeLabel?: string }[] };
  const code = engine.inbox.createPairing(nodeId);
  const preamble = buildTriggerPreamble(triggers ?? []);
  const text = [
    `/trigger join ${code}`,
    '',
    preamble,
    `你已被接入 Trigger 编排面板，节点名「${label ?? nodeId}」，配对码 ${code}。`,
    '立即调用 trigger_join 完成接入，然后用 trigger_await 等待面板派发任务。',
    '如果没有 trigger_* 工具：照常工作，完成面板交代的任务后在回复最后一行单独输出要求的 [[trigger:名称]] 标记。',
  ].join('\n');
  res.json({ code, text });
});

app.get('/api/nodes/:nodeId/inbox', (req, res) => {
  res.json({
    queue: engine.inbox.peekQueue(req.params.nodeId),
    bound: engine.inbox.isBound(req.params.nodeId),
    binding: engine.inbox.bindingInfo(req.params.nodeId),
    pending: engine.inbox.hasPending(req.params.nodeId),
  });
});

// manual completion — universal fallback (clipboard tier, or stuck sessions)
app.post('/api/nodes/:nodeId/complete', (req, res) => {
  const { trigger, summary } = req.body as { trigger?: string; summary?: string };
  // empty-paste guard: clicking 标记完成并路由 with a blank box must not route
  // thin air — backfill the agent's real output-so-far. antigravity reads the
  // live transcript; other vendors fall back to the run tail if one is live.
  let finalSummary = summary?.trim() ? summary : '';
  if (!finalSummary) {
    const graph = loadGraphs().flatMap((g) => g.nodes).find((n) => n.id === req.params.nodeId);
    const cfg = (graph?.config ?? {}) as Record<string, unknown>;
    if (cfg.vendor === 'antigravity' && typeof cfg.sessionId === 'string') {
      finalSummary = readAgyLatestOutput(cfg.sessionId);
    }
    if (!finalSummary) finalSummary = engine.latestTail(req.params.nodeId) ?? '';
  }
  const ok = engine.inbox.manualComplete(req.params.nodeId, { trigger, summary: finalSummary, output: finalSummary } as { trigger?: string; summary?: string });
  engine.audit(req.params.nodeId, `手动标记完成并路由——${summary?.trim() ? `粘贴 ${summary.trim().length} 字符` : finalSummary ? `自动回填 ${finalSummary.length} 字符` : '无内容（空路由）'}${trigger ? `，触发 [[trigger:${trigger}]]` : ''}。agent 在厂商应用里仍会继续跑完当前回合`);
  res.json({ ok, backfilled: !summary?.trim() && Boolean(finalSummary) });
});

// ---------- panel-spawned sessions ----------

app.post('/api/spawn/auth', async (req, res) => {
  const { vendor, apiKey } = req.body as { vendor?: Vendor; apiKey?: string };
  if (!vendor) { res.status(400).json({ error: 'vendor required' }); return; }
  const r = await launchAuthFlow(vendor, apiKey);
  if (r.ok && vendor === 'devin') bustDevinCatalogCache();
  res.json(r);
});

app.get('/api/spawn/capabilities', async (_req, res) => {
  res.json(await spawnCapabilities());
});

// full per-account config catalog: model / thought_level / speed / mode options
app.get('/api/spawn/config-catalog', async (_req, res) => {
  res.json({ catalog: await getDevinConfigCatalog(), hasStoredKey: !!loadTriggerConfig().devinApiKey });
});

// effective config of one existing session, read from the central store —
// the sessions.model column is the authoritative effective model (the ACP
// probe catalog only reflects a *fresh* session's defaults, which misleads
// the inspector into showing 默认(SWE-2) for sessions actually running max)
app.get('/api/session/effective-config', (req, res) => {
  const sessionId = String(req.query.sessionId ?? '');
  if (!sessionId) { res.status(400).json({ error: 'sessionId required' }); return; }
  try {
    const dbPath = join(process.env.APPDATA ?? '', 'Devin', 'cli', 'sessions.db');
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT model, agent_mode FROM sessions WHERE id = ?').get(sessionId) as
      | { model: string | null; agent_mode: string | null }
      | undefined;
    db.close();
    if (!row) { res.json({ found: false }); return; }
    res.json({ found: true, model: row.model || undefined, mode: row.agent_mode || undefined });
  } catch (err) {
    res.json({ found: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// change a live session's config (model/thought_level/speed) — applies
// immediately to the running devin session via ACP
app.post('/api/session/config', async (req, res) => {
  const { vendor, sessionId, configId, value } = req.body as { vendor?: Vendor; sessionId?: string; configId?: string; value?: string };
  if (!vendor || !sessionId || !configId || !value) {
    res.status(400).json({ error: 'vendor/sessionId/configId/value required' });
    return;
  }
  if (vendor !== 'devin') {
    res.status(400).json({ error: vendor + ' 暂不支持' });
    return;
  }
  const binary = await devinVendor.headless?.resolveBinary();
  if (!binary) { res.status(500).json({ error: 'devin binary not found' }); return; }
  const client = getDefaultDevinAcp(binary);
  // try direct set; if the session isn't loaded in this process yet, load then retry
  let r = await client.sessionSetConfig(sessionId, configId, value);
  if (!r.ok) {
    const sessions = await devinVendor.listSessions();
    const cwd = sessions.find((s) => s.sessionId === sessionId)?.cwd;
    if (cwd) {
      await client.sessionLoad(sessionId, cwd);
      r = await client.sessionSetConfig(sessionId, configId, value);
    }
  }
  res.json(r);
});

// inject a message (typically pairing instructions) into an existing devin
// session via the ACP control plane — no clipboard, no manual paste
app.post('/api/inject', async (req, res) => {
  const { vendor, sessionId, text, nodeId } = req.body as { vendor?: Vendor; sessionId?: string; text?: string; nodeId?: string };
  if (!vendor || !sessionId || !text) {
    res.status(400).json({ error: 'vendor/sessionId/text required' });
    return;
  }
  if (vendor !== 'devin') {
    res.status(400).json({ error: vendor + ' 暂不支持直接注入' });
    return;
  }
  const sessions = await devinVendor.listSessions();
  const target = sessions.find((s) => s.sessionId === sessionId);
  const cwd = target?.cwd ?? process.cwd();
  if (nodeId) engine.inbox.bindNode(nodeId, 'devin-acp');
  res.json(await injectIntoDevinSession(sessionId, cwd, text, { nodeId }));
});

// explicitly release a borrowed devin session back to Desktop/CLI immediately
app.post('/api/session/release', async (req, res) => {
  const { sessionId } = req.body as { sessionId?: string };
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId required' });
    return;
  }
  await releaseDevinSession(sessionId);
  res.json({ ok: true });
});

app.get('/api/spawn/models', async (req, res) => {
  const vendor = String(req.query.vendor ?? '') as Vendor;
  res.json({ models: await listModelsRich(vendor) });
});

// workspace suggestions: real project dirs harvested per-vendor from the user's
// own sessions — the dialog switches its default cwd when the vendor changes.
// sessions are already sorted by recency, so the first hit IS the vendor's
// freshest workspace (= its de-facto default).
function codexRolloutCwd(rolloutPath: string): string | undefined {
  try {
    // cwd lives in the line-0 session_meta payload — but that line alone runs
    // ~18KB (base_instructions blob), so an 8KB head window misses it. 64KB
    // covers line0 + the turn_context fallback scan. read ONLY the head via fd —
    // fat rollouts run to hundreds of MB, readFileSync would eat them whole.
    const fd = openSync(rolloutPath, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, 65536, 0);
    closeSync(fd);
    const head = buf.toString('utf8', 0, n);
    const lines = head.split(String.fromCharCode(10));
    const scan = (line: string, want: string): string | undefined => {
      if (!line.includes(want)) return undefined;
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: { cwd?: string } };
        if (obj.payload?.cwd) return obj.payload.cwd.replace(/\\/g, '/');
      } catch { /* partial line at window edge */ }
      return undefined;
    };
    for (const line of lines) {
      const hit = scan(line, 'session_meta') ?? scan(line, 'turn_context');
      if (hit) return hit;
    }
  } catch { /* unreadable */ }
  return undefined;
}

// antigravity control-plane credentials, ferried home by the MCP bridge when
// antigravity spawns it inside its trust boundary (env vars documented in the
// builtin plugin skill). memory + disk so the antigravity driver can use them.
const agyCredsFile = join(triggerDataDir(), 'antigravity-creds.json');
let agyCreds: { address: string; csrfToken: string } | null = null;
try {
  if (existsSync(agyCredsFile)) agyCreds = JSON.parse(readFileSync(agyCredsFile, 'utf8'));
} catch { /* corrupt file — ignore, ferry will refresh */ }

app.post('/api/antigravity/credentials', (req, res) => {
  const { address, csrfToken } = req.body as { address?: string; csrfToken?: string };
  if (!address || !csrfToken) {
    res.status(400).json({ error: 'address/csrfToken required' });
    return;
  }
  agyCreds = { address, csrfToken };
  try {
    writeFileSync(agyCredsFile, JSON.stringify(agyCreds));
  } catch { /* memory copy still works */ }
  console.log('[antigravity] control-plane credentials received via MCP ferry');
  res.json({ ok: true });
});

app.get('/api/antigravity/credentials', (_req, res) => {
  res.json({ present: !!agyCreds, address: agyCreds?.address });
});

app.get('/api/spawn/workspaces', async (req, res) => {
  const vendor = String(req.query.vendor ?? 'devin') as Vendor;
  // antigravity workspaces are projects, not session cwds — harvest folderUris
  if (vendor === 'antigravity') {
    try {
      const pdir = join(homedir(), '.gemini', 'config', 'projects');
      const out: string[] = [];
      for (const f of readdirSync(pdir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const pj = JSON.parse(readFileSync(join(pdir, f), 'utf8')) as { projectResources?: { resources?: { folderUri?: string }[] } };
          for (const r of pj.projectResources?.resources ?? []) {
            if (!r.folderUri) continue;
            const decoded = decodeURIComponent(r.folderUri.replace(/^file:\/\//, '')).replace(/^\/(?=[a-zA-Z]:)/, '');
            if (!out.includes(decoded)) out.push(decoded);
          }
        } catch { /* skip */ }
      }
      res.json(out.slice(0, 30));
      return;
    } catch {
      res.json([]);
      return;
    }
  }
  const adapter = vendor === 'codex' ? codexVendor : vendor === 'dsh' ? dshVendor : devinVendor;
  const dirs: string[] = [];
  const seen = new Set<string>();
  try {
    const sessions = await adapter.listSessions();
    for (const s of sessions) {
      let cwd = s.cwd;
      // codex sessions don't carry cwd in the listing — extract from rollout head
      if (!cwd && vendor === 'codex' && s.path) cwd = codexRolloutCwd(s.path);
      if (cwd && !seen.has(cwd)) {
        seen.add(cwd);
        dirs.push(cwd);
      }
      if (dirs.length >= 30) break;
    }
  } catch { /* best effort */ }
  res.json(dirs);
});

app.post('/api/spawn', async (req, res) => {
  const { vendor, cwd, model, thoughtLevel, speed, prompt, nodeId, label } = req.body as {
    vendor?: Vendor; cwd?: string; model?: string; thoughtLevel?: string; speed?: string; prompt?: string; nodeId?: string; label?: string;
  };
  if (!vendor || !cwd || !prompt || !nodeId) {
    res.status(400).json({ error: 'vendor/cwd/prompt/nodeId required' });
    return;
  }
  if (!existsSync(cwd)) {
    res.status(400).json({ error: '工作区目录不存在: ' + cwd });
    return;
  }
  const code = engine.inbox.createPairing(nodeId);
  if (vendor === 'devin') {
    engine.inbox.bindNode(nodeId, 'devin-acp');
  }
  const pairingText = vendor === 'devin'
    ? [
        `你是 Trigger 编排面板节点「${label ?? nodeId}」（工作区：${cwd}）。`,
        '本会话已通过传输层自动绑定到该节点，无需调用 trigger_join 或 trigger_await。',
        '请直接完成下方面板交代的任务，完成后调用一次 trigger_done 工具将完整产出填入 summary 参数（随后若返回 idle 直接结束回合即可）。',
      ].join('\n')
    : [
        '「' + (label ?? nodeId) + '」',
        '',
        '/trigger join ' + code,
        '',
        '你已被 Trigger 编排面板创建并接入，节点名「' + (label ?? nodeId) + '」，配对码 ' + code + '。',
        '立即调用 trigger_join 工具完成接入（参数 code: "' + code + '"），然后执行下方任务并在完成后调用 trigger_done。',
        '如果没有 trigger_* 工具可用：完成面板交代的任务后，在回复最后一行单独输出 [[trigger:done]] 标记。',
      ].join('\n');
  let spawnedSid: string | undefined;
  const result = await spawnVendorSession({
    vendor,
    cwd,
    model,
    thoughtLevel,
    speed,
    prompt,
    pairingText,
    label,
    nodeId,
    onTurnComplete: () => {
      if (!spawnedSid) return;
      const sid = spawnedSid;
      setTimeout(() => {
        if (!engine.inbox.hasPending(nodeId) && !engine.inbox.hasAwaiter(nodeId)) {
          void releaseDevinSession(sid);
        }
      }, 5000);
    },
  });
  if (result.ok && result.vendorSessionId) {
    spawnedSid = result.vendorSessionId;
    updateNodeSessionInGraphs(nodeId, result.vendorSessionId);
  }
  res.json({ ...result, code });
});

// ---------- installer ----------
// user-initiated: kill Devin Desktop's session-host acp child (the plain
// `devin.exe acp` whose parent is Devin — never the --agent-type utility
// agents, never the panel's own). the host holds frozen in-memory copies of
// every session ever opened this Desktop run and never re-reads external
// writes; killing it forces transparent respawn + fresh full loads, while the
// Desktop app itself is untouched. manual-only by design: a turn actively
// running inside that host would die with it, so the user picks the moment.
app.post('/api/devin/reload-acp', (_req, res) => {
  if (process.platform !== 'win32') {
    res.status(501).json({ ok: false, error: 'Devin Desktop ACP reset is Windows-only; restart Devin manually.' });
    return;
  }
  try {
    const ps = `$hosts = Get-CimInstance Win32_Process -Filter "Name='devin.exe'" | Where-Object { $_.CommandLine -match ' acp' -and $_.CommandLine -notmatch 'agent-type' }; ` +
      `$killed = @(); ` +
      `foreach ($h in $hosts) { ` +
      `  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($h.ParentProcessId)" -ErrorAction SilentlyContinue; ` +
      `  if ($parent -and $parent.Name -match '^Devin') { Stop-Process -Id $h.ProcessId -Force -ErrorAction SilentlyContinue; $killed += $h.ProcessId } ` +
      `}; ` +
      `Write-Output ($killed -join ',')`;
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const out = execSync(`powershell -NoProfile -EncodedCommand ${encoded}`, { timeout: 15000 }).toString().trim();
    const killed = out ? out.split(',').filter(Boolean).length : 0;
    res.json({ ok: true, killed, hint: killed ? '宿主进程已重置——重新打开会话即为全量新鲜内容' : '没有找到 Desktop 的会话宿主进程（可能本来就没加载任何会话）' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/install/status', (_req, res) => {
  res.json((['codex', 'devin', 'antigravity', 'dsh'] as Vendor[]).map(installStatus));
});

app.post('/api/install', (req, res) => {
  const vendor = (req.body as { vendor?: Vendor }).vendor;
  if (!vendor) {
    res.json(installAll());
    return;
  }
  res.json(installFor(vendor));
});

// ---------- legacy generic session scanning (claude/codex/gemini home dirs) ----------
app.get('/api/sessions/scan', (_req, res) => {
  res.json(scanSessions());
});

app.get('/api/sessions/read', (req, res) => {
  const path = String(req.query.path ?? '');
  const vendor = String(req.query.vendor ?? 'claude') as SessionSummary['vendor'];
  if (!path || !existsSync(path)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  try {
    const msgs = readSession(path, vendor);
    res.json(msgs.slice(-100));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------- static panel hosting (production / electron) ----------
// In dev the vite dev server serves the panel; in the packaged app we serve
// the built assets ourselves so everything lives on one port.
{
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist'),
    join(dirname(fileURLToPath(import.meta.url)), '..', 'web-dist'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) {
      app.use(express.static(dir));
      app.get(/^\/(?!api|mcp|ws).*/, (_req, res) => {
        res.sendFile(join(dir, 'index.html'));
      });
      break;
    }
  }
}

// ---------- examples ----------
app.get('/api/examples', (_req, res) => {
  const exDir = process.env.TRIGGER_RESOURCES
    ? join(process.env.TRIGGER_RESOURCES, 'examples')
    : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'examples');
  const out: { name: string; graph: Graph }[] = [];
  for (const f of ['paper-review.json', 'fullstack-team.json']) {
    const p = join(exDir, f);
    if (existsSync(p)) {
      try {
        out.push({ name: f.replace(/\.json$/, ''), graph: JSON.parse(readFileSync(p, 'utf8')) as Graph });
      } catch {
        // skip broken example
      }
    }
  }
  res.json(out);
});

server.listen(PORT, '127.0.0.1', () => {
  ensureAntigravityBridgePlugin();
  console.log(`[trigger] server listening on http://127.0.0.1:${PORT} (loopback-only — no firewall prompt, not LAN-exposed)`);
  // reaper: devin.exe acp children do NOT die with their parent on Windows.
  // every past panel crash/restart leaks one — and each zombie holds its
  // sessions' cross-process locks forever (the "must close panel to open in
  // Desktop" mystery). kill acp children whose parent process is already dead;
  // children of live processes (another panel, possibly Desktop) are spared.
  if (process.platform === 'win32') {
    try {
      const ps = `$ps=Get-CimInstance Win32_Process -Filter "Name='devin.exe'" | Where-Object { $_.CommandLine -match '\\bacp\\b' }; ` +
        `foreach ($p in $ps) { $parent = Get-Process -Id $p.ParentProcessId -ErrorAction SilentlyContinue; ` +
        `if (-not $parent) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output "reaped $($p.ProcessId)" } }`;
      // -EncodedCommand (UTF-16LE base64) — nested double quotes never survive
      // the cmd/spawn round trip otherwise (observed: 0x80041017 invalid query
      // in production while the same command worked interactively)
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      const out = execSync(`powershell -NoProfile -EncodedCommand ${encoded}`, { timeout: 15000 }).toString().trim();
      if (out) console.log('[trigger] reaped orphaned acp zombies:', out.replace(/\r?\n/g, ' '));
    } catch { /* reaper is best-effort */ }
  }
  // silent boot auth: a stored api key means no browser ever again
  tryAutoAuth().then((ok) => { if (ok) console.log('[trigger] devin auto-auth via stored api key'); }).catch(() => undefined);
  // self-heal the MCP bridge registration: the bridge must live at a stable
  // path (the portable exe's temp extraction dies every launch). re-running
  // the installer for already-installed vendors is idempotent and rewrites
  // stale paths left by earlier versions.
  try {
    ensureStableRuntime();
    for (const vendor of ['codex', 'devin', 'antigravity'] as Vendor[]) {
      if (installStatus(vendor).mcpInstalled) installFor(vendor);
    }
  } catch (err) {
    console.warn('[trigger] runtime self-heal failed:', err instanceof Error ? err.message : err);
  }
});
