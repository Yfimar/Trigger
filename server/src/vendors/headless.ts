import { spawn } from 'node:child_process';
import type { Vendor } from '../types.js';
import { codexVendor } from './codex.js';
import { devinVendor } from './devin.js';

// Headless execution through the vendor's own CLI. The session the CLI creates
// is a real vendor session — it shows up in the vendor's desktop app session
// list, so the user can open it, watch it, and even take it over mid-flow.

interface HeadlessOpts {
  prompt: string;
  workdir: string;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
}

interface HeadlessSpec {
  /** args when starting a fresh session */
  args: string[];
  /** args template when injecting into an existing session; {sessionId} is replaced */
  resumeArgs?: string[];
  stdinPrompt: boolean;
}

const SPECS: Partial<Record<Vendor, HeadlessSpec>> = {
  codex: {
    // codex exec is the non-interactive mode; "-" reads the prompt from stdin
    args: ['exec', '--skip-git-repo-check', '-'],
    // resume injects into a pre-existing session — the same session the user
    // sees in their codex desktop app
    resumeArgs: ['exec', 'resume', '{sessionId}', '--skip-git-repo-check', '-'],
    stdinPrompt: true,
  },
  devin: {
    // devin -p is print-and-exit; with no inline prompt it reads stdin
    args: ['-p', '--respect-workspace-trust', 'false'],
    resumeArgs: ['-p', '--respect-workspace-trust', 'false', '-r', '{sessionId}'],
    stdinPrompt: true,
  },
};

export async function runVendorHeadless(
  vendor: Vendor,
  opts: HeadlessOpts & { sessionId?: string },
): Promise<{ output: string }> {
  const spec = SPECS[vendor];
  if (!spec) throw new Error(`${vendor} 不支持 headless 驱动`);

  const vendorAdapter = vendor === 'codex' ? codexVendor : devinVendor;
  const binary = (await vendorAdapter.headless?.resolveBinary()) ?? vendor;

  // injecting into an existing session when the node is bound to one —
  // otherwise each execution starts a fresh session (context still flows
  // through the prompt template)
  const useResume = opts.sessionId && spec.resumeArgs;
  const args = useResume ? spec.resumeArgs!.map((a) => a.replace('{sessionId}', opts.sessionId!)) : spec.args;

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: opts.workdir,
      shell: process.platform === 'win32', // Windows .cmd shims require a shell
      env: { ...process.env, CI: '1' },
    });

    let output = '';
    let stderrTail = '';
    let finished = false;
    const timeoutMs = 30 * 60 * 1000;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill();
        reject(new Error(`${vendor} headless 超时`));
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
    opts.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      output += s;
      opts.onOutput(s);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-2000);
    });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 ${binary}: ${err.message}`));
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (code === 0) resolve({ output: output.trim() });
      else reject(new Error(`${vendor} 退出码 ${code}${stderrTail ? ` — ${stderrTail.slice(-200)}` : ''}`));
    });

    if (child.stdin) {
      child.stdin.write(opts.prompt);
      child.stdin.end();
    }
  });
}
