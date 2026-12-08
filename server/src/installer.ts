import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Vendor } from './types.js';
import { execFileSync } from 'node:child_process';
import { triggerDataDir } from './platform.js';

export function devinCliPath(): string | null {
  if (process.platform !== 'win32') return null;
  const localAppData = process.env.LOCALAPPDATA ?? join(home(), 'AppData', 'Local');
  const exe = join(localAppData, 'Programs', 'Devin', 'resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin.exe');
  return existsSync(exe) ? exe : null;
}

// One-click installer: drops the trigger skill + MCP registration into each
// agent's config. Every vendor gets the stdio bridge (universal transport).

// In the packaged exe, resources live outside the bundle at resourcesPath
// (agents execute/read these files directly, so they must be real files).
const resourcesRoot = process.env.TRIGGER_RESOURCES ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const bridgeSource = join(
  process.env.TRIGGER_RESOURCES ? join(resourcesRoot, 'server') : join(dirname(fileURLToPath(import.meta.url)), '..'),
  'mcp-stdio-bridge.mjs',
);
const skillSource = join(resourcesRoot, 'skill', 'trigger', 'SKILL.md');

// CRITICAL: the bridge must be registered at a STABLE path. The portable exe
// extracts to a fresh %TEMP% directory on every launch — a registration
// pointing there dies with the extraction. So the bridge is copied to a
// permanent runtime home and every MCP registration uses that.
function stableRuntimeDir(): string {
  return join(triggerDataDir(), 'runtime');
}

export function stableBridgePath(): string {
  return join(stableRuntimeDir(), 'mcp-stdio-bridge.mjs');
}

/** copy the bridge to its permanent home; cheap enough to run on every boot */
export function ensureStableRuntime(): void {
  try {
    mkdirSync(stableRuntimeDir(), { recursive: true });
    if (existsSync(bridgeSource)) copyFileSync(bridgeSource, stableBridgePath());
  } catch {
    // best effort — install reports the real error later
  }
}

const bridgePath = stableBridgePath();

export interface InstallResult {
  vendor: Vendor;
  ok: boolean;
  written: string[];
  notes: string[];
  error?: string;
}

export interface InstallStatus {
  vendor: Vendor;
  skillInstalled: boolean;
  mcpInstalled: boolean;
  skillPath?: string;
  mcpPath?: string;
  manualOnly?: boolean;
}

function home(): string {
  return homedir();
}

function copySkill(destDir: string): string {
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, 'SKILL.md');
  copyFileSync(skillSource, dest);
  return dest;
}

function mergeMcpJson(configPath: string): void {
  mkdirSync(dirname(configPath), { recursive: true });
  let config: { mcpServers?: Record<string, unknown> } = { mcpServers: {} };
  if (existsSync(configPath)) {
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8')) as typeof config;
    } catch {
      // corrupted config — back it up instead of clobbering
      copyFileSync(configPath, `${configPath}.bak-${Date.now()}`);
      config = { mcpServers: {} };
    }
  }
  config.mcpServers = config.mcpServers ?? {};
  config.mcpServers.trigger = {
    command: 'node',
    args: [bridgePath],
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

function mergeCodexToml(configPath: string): void {
  mkdirSync(dirname(configPath), { recursive: true });
  let text = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  // remove any previous trigger block so re-install is idempotent
  text = text.replace(/\n?\[mcp_servers\.trigger\][\s\S]*?(?=\n\[|$)/g, '\n');
  const escaped = bridgePath.replace(/\\/g, '\\\\');
  const block = `\n[mcp_servers.trigger]\ncommand = "node"\nargs = ["${escaped}"]\n`;
  writeFileSync(configPath, text.trimEnd() + '\n' + block, 'utf8');
}

// ---------- per-vendor targets ----------

function codexPaths() {
  return {
    skillDir: join(home(), '.codex', 'skills', 'trigger'),
    skillFile: join(home(), '.codex', 'skills', 'trigger', 'SKILL.md'),
    mcpFile: join(home(), '.codex', 'config.toml'),
  };
}

function devinPaths() {
  // per devin docs: on Windows the user-scope paths live under %APPDATA%\devin,
  // elsewhere they follow XDG (~/.config/devin)
  const isWin = process.platform === 'win32';
  const appData = process.env.APPDATA ?? join(home(), 'AppData', 'Roaming');
  const base = isWin ? join(appData, 'devin') : join(process.env.XDG_CONFIG_HOME ?? join(home(), '.config'), 'devin');
  return {
    skillDir: join(base, 'skills', 'trigger'),
    skillFile: join(base, 'skills', 'trigger', 'SKILL.md'),
    mcpFile: join(base, 'mcp_config.json'),
  };
}

function antigravityPaths() {
  return {
    skillDir: join(home(), '.gemini', 'antigravity', 'skills', 'trigger'),
    skillFile: join(home(), '.gemini', 'antigravity', 'skills', 'trigger', 'SKILL.md'),
    mcpFile: join(home(), '.gemini', 'config', 'mcp_config.json'),
  };
}

export function installStatus(vendor: Vendor): InstallStatus {
  if (vendor === 'dsh') {
    return { vendor, skillInstalled: false, mcpInstalled: false, manualOnly: true };
  }
  const p = vendor === 'codex' ? codexPaths() : vendor === 'devin' ? devinPaths() : antigravityPaths();
  let mcpInstalled = false;
  if (existsSync(p.mcpFile)) {
    try {
      mcpInstalled = readFileSync(p.mcpFile, 'utf8').includes('trigger');
    } catch {
      mcpInstalled = false;
    }
  }
  return {
    vendor,
    skillInstalled: existsSync(p.skillFile),
    mcpInstalled,
    skillPath: p.skillFile,
    mcpPath: p.mcpFile,
  };
}

export function installFor(vendor: Vendor): InstallResult {
  const result: InstallResult = { vendor, ok: false, written: [], notes: [] };
  if (vendor === 'dsh') {
    result.notes.push('dsh 暂无已知扩展机制：使用剪贴板半自动模式（面板生成启动文本，粘贴进会话即可，文本自带完整协议）');
    result.ok = true;
    return result;
  }
  try {
    if (vendor === 'codex') {
      const p = codexPaths();
      result.written.push(copySkill(p.skillDir));
      mergeCodexToml(p.mcpFile);
      result.written.push(p.mcpFile);
      result.notes.push('codex 需要重启会话后加载新的 MCP 配置');
    } else if (vendor === 'devin') {
      const p = devinPaths();
      result.written.push(copySkill(p.skillDir));
      // prefer the official CLI — the running app owns its config files and
      // may overwrite direct writes
      const cli = devinCliPath();
      if (cli) {
        try {
          execFileSync(cli, ['mcp', 'add', 'trigger', '-s', 'user', '--', 'node', bridgePath], { stdio: 'pipe', timeout: 15000 });
          result.written.push('devin user mcp config (via devin mcp add)');
        } catch {
          mergeMcpJson(p.mcpFile);
          result.written.push(p.mcpFile);
        }
      } else {
        mergeMcpJson(p.mcpFile);
        result.written.push(p.mcpFile);
      }
      result.notes.push('devin 新会话自动加载 skill；MCP 在下次启动会话时生效');
    } else if (vendor === 'antigravity') {
      const p = antigravityPaths();
      result.written.push(copySkill(p.skillDir));
      mergeMcpJson(p.mcpFile);
      result.written.push(p.mcpFile);
      result.notes.push('antigravity 需在 IDE 中重启 agent 面板会话后生效；也可在 MCP Servers 面板确认 trigger 已出现');
    }
    result.ok = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}

export function installAll(): InstallResult[] {
  return (['codex', 'devin', 'antigravity', 'dsh'] as Vendor[]).map(installFor);
}
