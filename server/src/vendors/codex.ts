import { accessSync, constants, readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { VendorAdapter, TranscriptEntry } from './types.js';
import type { SessionInfo } from '../types.js';

// Codex: sessions enumerated from ~/.codex/session_index.jsonl (id + thread_name),
// transcripts in ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl
// Headless binary: %LOCALAPPDATA%/OpenAI/Codex/bin/<hash>/codex.exe

function codexHome(): string {
  return join(homedir(), '.codex');
}

function findRolloutFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || !existsSync(dir)) return out;
  for (const name of safeReaddir(dir)) {
    const p = join(dir, name);
    try {
      const st = statSync(p);
      if (st.isDirectory()) findRolloutFiles(p, out, depth + 1);
      else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) out.push(p);
    } catch {
      // skip
    }
  }
  return out;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export const codexVendor: VendorAdapter = {
  vendor: 'codex',

  async listSessions(): Promise<SessionInfo[]> {
    const indexPath = join(codexHome(), 'session_index.jsonl');
    const byIdFromIndex = new Map<string, { name: string; updated: number }>();
    if (existsSync(indexPath)) {
      for (const line of readFileSync(indexPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as { id?: string; thread_name?: string; updated_at?: string };
          if (obj.id) {
            byIdFromIndex.set(obj.id, {
              name: obj.thread_name ?? obj.id.slice(0, 8),
              updated: obj.updated_at ? Date.parse(obj.updated_at) : 0,
            });
          }
        } catch {
          // skip
        }
      }
    }

    const rollouts = findRolloutFiles(join(codexHome(), 'sessions'));
    const sessions: SessionInfo[] = [];
    for (const p of rollouts) {
      // rollout-<ts>-<sessionId>.jsonl
      const m = p.match(/rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
      const sessionId = m?.[1] ?? p;
      let mtime = 0;
      try {
        mtime = statSync(p).mtimeMs;
      } catch {
        // skip
      }
      const indexed = byIdFromIndex.get(sessionId);
      sessions.push({
        vendor: 'codex',
        sessionId,
        name: indexed?.name ?? `codex ${sessionId.slice(0, 8)}`,
        path: p,
        mtime: Math.max(mtime, indexed?.updated ?? 0),
      });
    }
    return sessions.sort((a, b) => b.mtime - a.mtime);
  },

  async readTranscript(path: string): Promise<TranscriptEntry[]> {
    const out: TranscriptEntry[] = [];
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as {
          timestamp?: string;
          type?: string;
          payload?: { type?: string; role?: string; content?: unknown };
        };
        if (obj.type !== 'response_item' || obj.payload?.type !== 'message') continue;
        const role = obj.payload.role === 'user' ? 'user' : obj.payload.role === 'assistant' ? 'assistant' : 'other';
        const text = extractText(obj.payload.content);
        if (!text) continue;
        out.push({ role, text, ts: obj.timestamp ? Date.parse(obj.timestamp) : undefined });
      } catch {
        // skip
      }
    }
    return out;
  },

  headless: {
    async resolveBinary(): Promise<string | null> {
      if (process.platform === 'darwin') {
        // Finder-launched apps often lack Homebrew in PATH. Prefer a working
        // PATH entry, then check the standard Homebrew and app-bundle locations.
        const candidates = [
          ...(process.env.PATH ?? '').split(':').filter(p => p.startsWith('/')).map(p => join(p, 'codex')),
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          '/Applications/Codex.app/Contents/Resources/codex',
          join(homedir(), 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
        ];
        for (const candidate of candidates) {
          try {
            accessSync(candidate, constants.X_OK);
            if (statSync(candidate).isFile()) return candidate;
          } catch { /* continue */ }
        }
        return 'codex';
      }
      if (process.platform !== 'win32') return 'codex';
      const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
      const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
      for (const hashDir of safeReaddir(binRoot)) {
        const exe = join(binRoot, hashDir, 'codex.exe');
        if (existsSync(exe)) return exe;
      }
      // PATH fallback
      return 'codex';
    },
  },
};

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && 'text' in part) return String((part as { text: unknown }).text);
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}
