#!/usr/bin/env node
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// trigger MCP stdio bridge — proxies newline-delimited JSON-RPC over stdio
// to the trigger panel's HTTP MCP endpoint. This is what gets registered in
// each agent's MCP config: stdio is the one transport every vendor supports.
//
// usage: node mcp-stdio-bridge.mjs [port]

const PORT = process.argv[2] || process.env.TRIGGER_PORT || '4319';
const URL = `http://127.0.0.1:${PORT}/mcp`;

// one id per bridge process = one per agent session,
// so the panel can tell concurrent agents apart
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
const SESSION_ID = randomUUID();

// traffic log — the agent-side MCP behavior is otherwise invisible
const LOG = process.env.TRIGGER_BRIDGE_LOG ?? join(tmpdir(), 'trigger-bridge.log');
function log(dir, text) {
  if (!LOG) return;
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${SESSION_ID.slice(0, 8)} ${dir} ${text.slice(0, 400)}\n`);
  } catch { /* never break the bridge for logging */ }
}


// antigravity control-plane ferry: when antigravity spawns this bridge, the LS
// credentials ride the environment (documented in the builtin plugin skill).
// phone them home — the panel uses them to drive antigravity natively.
const AGY_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const AGY_CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
log('FERRY', `agy env present: addr=${!!AGY_ADDR} csrf=${!!AGY_CSRF}`);
if (AGY_ADDR && AGY_CSRF) {
  fetch(`http://127.0.0.1:${PORT}/api/antigravity/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: AGY_ADDR, csrfToken: AGY_CSRF }),
  }).then(() => log('FERRY', 'credentials delivered')).catch((e) => log('FERRY', 'delivery failed: ' + e.message));
}

let buffer = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) { log("IN ", line); void handleLine(line); }
  }
});

async function fetchWithRetry(url, init, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // not json — ignore
  }
  // notifications (no id) still get forwarded; server replies 202 with no body
  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-session-id': SESSION_ID,
    };
    if (process.env.TRIGGER_NODE_ID) {
      headers['x-trigger-node-id'] = process.env.TRIGGER_NODE_ID;
    }
    const resp = await fetchWithRetry(URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
    });
    if (resp.status === 202) return; // notification accepted, nothing to send back
    const text = await resp.text();
    // streamable-http servers may answer SSE-framed; extract the JSON payload
    const dataMatch = text.match(/^data: (.+)$/m);
    const payload = dataMatch ? dataMatch[1] : text;
    if (!payload.trim()) return;
    log('OUT', payload.trim());
    process.stdout.write(payload.trim() + '\n');
  } catch (err) {
    if (msg.id !== undefined) {
      const errResp = {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `trigger panel unreachable at ${URL}: ${err.message}` },
      };
      process.stdout.write(JSON.stringify(errResp) + '\n');
    }
  }
}
