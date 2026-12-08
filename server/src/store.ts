import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { triggerDataDir } from './platform.js';
import { fileURLToPath } from 'node:url';
import type { Graph } from './types.js';

// stable user-level data dir. the previous code-relative path was fatal in the
// portable build: every launch re-extracts to a NEW random %TEMP% dir, so saved
// graphs were orphaned with the old extraction — users lost their canvas every
// single restart. %APPDATA%/trigger/data survives everything.
const dataDir = join(triggerDataDir(), 'data');
const graphsFile = join(dataDir, 'graphs.json');
const bindingsFile = join(dataDir, 'mcp-bindings.json');

export function loadGraphs(): Graph[] {
  if (!existsSync(graphsFile)) return [];
  try {
    return JSON.parse(readFileSync(graphsFile, 'utf8')) as Graph[];
  } catch {
    return [];
  }
}

export function saveGraph(graph: Graph): void {
  mkdirSync(dataDir, { recursive: true });
  const graphs = loadGraphs();
  const idx = graphs.findIndex((g) => g.id === graph.id);
  if (idx >= 0) graphs[idx] = graph;
  else graphs.push(graph);
  writeFileSync(graphsFile, JSON.stringify(graphs, null, 2), 'utf8');
}

export function updateNodeConfigInGraphs(nodeId: string, patch: Record<string, unknown>): void {
  const graphs = loadGraphs();
  let dirty = false;
  for (const g of graphs) {
    for (const n of g.nodes) {
      if (n.id === nodeId) {
        n.config = { ...(n.config ?? {}), ...patch };
        dirty = true;
      }
    }
  }
  if (dirty) {
    for (const g of graphs) saveGraph(g);
  }
}

export function updateNodeSessionInGraphs(nodeId: string, sessionId: string): void {
  const graphs = loadGraphs();
  let dirty = false;
  for (const g of graphs) {
    for (const n of g.nodes) {
      if (n.id === nodeId) {
        n.config = { ...(n.config ?? {}), sessionId };
        dirty = true;
      }
    }
  }
  if (dirty) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(graphsFile, JSON.stringify(graphs, null, 2), 'utf8');
  }
}

export function loadMcpBindings(): Record<string, string> {
  if (!existsSync(bindingsFile)) return {};
  try {
    return JSON.parse(readFileSync(bindingsFile, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveMcpBinding(sessionKey: string, nodeId: string): void {
  if (!sessionKey || sessionKey === 'anonymous') return;
  const cur = loadMcpBindings();
  if (cur[sessionKey] === nodeId) return;
  cur[sessionKey] = nodeId;
  // cap persisted map to most recent 500 entries
  const keys = Object.keys(cur);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete cur[k];
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(bindingsFile, JSON.stringify(cur, null, 2), 'utf8');
}

export function deleteGraph(id: string): void {
  const graphs = loadGraphs().filter((g) => g.id !== id);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(graphsFile, JSON.stringify(graphs, null, 2), 'utf8');
}

// ---- per-node output archive ( survives restarts ) ----
// one JSONL file per node: data/outputs/<nodeId>.jsonl — append-only, trimmed
// to the newest 50 records on write. this is the panel-side memory of "what did
// this node actually produce", independent of run state (which is in-memory).

export interface OutputRecord {
  ts: number;
  runId: string;
  visit: number;
  status: 'done' | 'failed';
  output: string;
  triggers: string[];
  error?: string;
}

const outputsDir = join(dataDir, 'outputs');

export function appendOutputRecord(nodeId: string, rec: OutputRecord): void {
  try {
    mkdirSync(outputsDir, { recursive: true });
    const file = join(outputsDir, `${nodeId}.jsonl`);
    appendFileSync(file, JSON.stringify(rec) + '\n', 'utf-8');
    // lazy trim: keep newest 50
    const lines = readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    if (lines.length > 50) {
      writeFileSync(file, lines.slice(-50).join('\n') + '\n', 'utf-8');
    }
  } catch { /* archive is best-effort */ }
}

export function getOutputRecords(nodeId: string, limit = 50): OutputRecord[] {
  try {
    const file = join(outputsDir, `${nodeId}.jsonl`);
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l) as OutputRecord).reverse();
  } catch {
    return [];
  }
}
