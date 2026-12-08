import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { commandShell } from '../platform.js';
import type { AgentAdapter, AdapterRunContext, AdapterResult } from '../types.js';

// Generic headless-CLI adapter. Each vendor CLI is spawned in non-interactive
// mode; the prompt is fed via stdin (avoids Windows .cmd quoting hell).
//
// config overrides (editable per-node in the panel):
//   command?: string    e.g. "claude"  — overrides the vendor default
//   args?: string[]     e.g. ["-p", "--output-format", "json"]
//   stdinPrompt?: bool  default true — pipe prompt to stdin instead of argv
//   timeoutMs?: number  default 10 min

interface CliSpec {
  command: string;
  args: string[];
  stdinArgs: string[]; // args used when prompt goes to stdin
}

const SPECS: Record<string, CliSpec> = {
  claude: {
    command: 'claude',
    args: ['-p'],
    stdinArgs: ['-p'],
  },
  codex: {
    command: 'codex',
    args: ['exec', '--skip-git-repo-check'],
    stdinArgs: ['exec', '--skip-git-repo-check', '-'],
  },
  gemini: {
    command: 'gemini',
    args: ['-p'],
    stdinArgs: [],
  },
};

function probeInstalled(command: string): boolean {
  // cheap probe: look for the shim next to npm global prefix / PATH scan
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of pathEnv.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      if (existsSync(`${dir}\\${command}${ext}`) || existsSync(`${dir}/${command}${ext}`)) return true;
    }
  }
  return false;
}

export function makeCliAdapter(kind: 'claude' | 'codex' | 'gemini'): AgentAdapter {
  const spec = SPECS[kind];
  return {
    kind,
    unavailableReason: probeInstalled(spec.command)
      ? undefined
      : `未在 PATH 中找到 ${spec.command} CLI — 安装后即可用（如 npm i -g 对应 CLI）`,
    async run(ctx: AdapterRunContext): Promise<AdapterResult> {
      const cfg = ctx.config ?? {};
      const command = String(cfg.command ?? spec.command);
      const stdinPrompt = cfg.stdinPrompt !== false;
      const args = Array.isArray(cfg.args)
        ? (cfg.args as string[]).map(String)
        : stdinPrompt
          ? spec.stdinArgs
          : spec.args;
      const timeoutMs = typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : 10 * 60 * 1000;

      return new Promise<AdapterResult>((resolve, reject) => {
        // shell:true is required on Windows because vendor CLIs are .cmd shims.
        const child = spawn(command, args, {
          cwd: ctx.workdir,
          shell: process.platform === 'win32',
          env: { ...process.env, CI: '1' },
        });

        let output = '';
        let stderrTail = '';
        let finished = false;

        const timer = setTimeout(() => {
          if (!finished) {
            child.kill();
            reject(new Error(`${command} 超时 (${Math.round(timeoutMs / 1000)}s)`));
          }
        }, timeoutMs);

        const onAbort = () => {
          child.kill();
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            reject(new Error('aborted'));
          }
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (d: Buffer) => {
          const s = d.toString('utf8');
          output += s;
          ctx.onOutput(s);
        });
        child.stderr?.on('data', (d: Buffer) => {
          const s = d.toString('utf8');
          stderrTail = (stderrTail + s).slice(-2000);
        });
        child.on('error', (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          reject(new Error(`无法启动 ${command}: ${err.message}`));
        });
        child.on('close', (code) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', onAbort);
          if (code === 0) {
            resolve({ output: output.trim() });
          } else {
            reject(new Error(`${command} 退出码 ${code}${stderrTail ? ` — ${stderrTail.slice(-300)}` : ''}`));
          }
        });

        if (stdinPrompt && child.stdin) {
          child.stdin.write(ctx.prompt);
          child.stdin.end();
        } else {
          child.stdin?.end();
        }
      });
    },
  };
}

// Plain shell command adapter — prompt available as $TRIGGER_PROMPT env var
// and template-interpolated into config.command itself.
export const shellAdapter: AgentAdapter = {
  kind: 'shell',
  async run(ctx: AdapterRunContext): Promise<AdapterResult> {
    const cmdTemplate = String(ctx.config?.command ?? '');
    if (!cmdTemplate) throw new Error('shell 节点需要在 config.command 中填写命令');
    const cmd = cmdTemplate.replaceAll('{{prompt}}', ctx.prompt.replace(/"/g, '\\"'));
    const timeoutMs = typeof ctx.config?.timeoutMs === 'number' ? (ctx.config.timeoutMs as number) : 5 * 60 * 1000;
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, {
        cwd: ctx.workdir,
        shell: commandShell(),
        env: { ...process.env, TRIGGER_PROMPT: ctx.prompt },
      });
      let output = '';
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          child.kill();
          reject(new Error('shell 命令超时'));
        }
      }, timeoutMs);
      const onAbort = () => {
        child.kill();
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          reject(new Error('aborted'));
        }
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (d: Buffer) => {
        const s = d.toString('utf8');
        output += s;
        ctx.onOutput(s);
      });
      child.stderr?.on('data', (d: Buffer) => {
        const s = d.toString('utf8');
        output += s;
        ctx.onOutput(s);
      });
      child.on('error', (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        if (code === 0) resolve({ output: output.trim() });
        else reject(new Error(`命令退出码 ${code}`));
      });
    });
  },
};
