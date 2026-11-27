// THE AI/ML API CARD TAKES A KEY, AND ASKS BEFORE ANYTHING IT BILLS.
//
// What was missing: AI/ML API runs a hosted MCP server at mcp.aimlapi.com/mcp
// (models and tools in one place), and it was only reachable by its address,
// with nothing saying which of its tools cost money. Measured on its tools/list:
// model runs and tools_run are billed to the person's account, lookups and the
// balance are not. Here: the card is on its one true address, takes a key, has
// every paid tool on the write list (so an agent waits for a yes), checks with a
// free read, and the key is never sent to another host, even on a redirect.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startToolsFixture } from '../cloud/standin/tools-mcp.mjs';
import { createConnections } from '../main/connections/index.mts';
import { ACCESS, catalogFor, STATES } from '../shared/connections-catalog.mts';

const PAID = ['llm_chat', 'embeddings_create', 'image_generate', 'image_edit', 'video_generate', 'audio_generate', 'speech_generate', 'speech_transcribe', 'document_ocr', 'tools_run'];
const FREE = ['account_balance', 'models_search', 'tools_search', 'tools_inspect'];
const real = catalogFor({ env: {}, packaged: true });
const card = () => real.find((e) => e.id === 'aimlapi');

describe('the card', () => {
  it('is on the one address AI/ML API serves, over https', () => {
    expect(card()?.address).toBe('https://mcp.aimlapi.com/mcp');
    expect(new URL(card().address).hostname).toBe('mcp.aimlapi.com');
  });

  it('takes a key, and says where to make one and what is billed', () => {
    expect(card().access).toBe(ACCESS.KEY);
    expect(card().registration).toBe('none');
    expect(card().needs).toMatch(/API key/);
    expect(card().needs).toMatch(/billed/);
    expect(card().needs).toMatch(/free/);
  });

  it('puts every paid tool on the write list and none on the read list', () => {
    for (const n of PAID) {
      expect(card().writes, n).toContain(n);
      expect(card().reads, n).not.toContain(n);
    }
  });

  it('reads the free lookups without asking, and checks with the balance', () => {
    for (const n of FREE) expect(card().reads, n).toContain(n);
    expect(card().check).toEqual({ tool: 'account_balance', args: {}, things: null });
  });

  it('is not connected for anyone who has not pasted a key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiml-'));
    const cipher = { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: (b) => b.toString() };
    const c = createConnections({ vaultFile: path.join(dir, 'v.enc'), cipher, openExternal: async () => {}, catalog: real });
    try {
      expect((await c.list()).tiles.find((t) => t.id === 'aimlapi')?.state).toBe(STATES.NOT_CONNECTED);
      expect(c.workingNow().map((e) => e.id)).not.toContain('aimlapi');
    } finally { await c.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the key goes to the server it was pasted for, and nowhere else', () => {
  const KEY = `k-${crypto.randomBytes(8).toString('hex')}`;
  const cipher = (() => {
    const k = crypto.randomBytes(32);
    return {
      available: () => true,
      encrypt: (t) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', k, iv); const out = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), out]); },
      decrypt: (b) => { const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); },
    };
  })();
  const tools = [...FREE, ...PAID].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
  let dir; let fx; let other; let bounce; let seen; let bounced;

  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
  const portOf = (s) => s.address().port;
  const open = (address) => createConnections({ vaultFile: path.join(dir, 'v.enc'), cipher, openExternal: async () => {}, checkMs: 1500, callMs: 1500, catalog: [{ ...card(), address }] });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiml-'));
    seen = [];
    bounced = 0;
    fx = await startToolsFixture({ play: { name: 'AI/ML API', keys: [KEY], tools, call: (n, _a, { text }) => text(n === 'account_balance' ? { balance: 1 } : { ok: n }) } });
    other = await listen((req, res) => { seen.push(req.headers.authorization ?? null); res.writeHead(404); res.end(); });
    // Another host on this machine: localhost, not 127.0.0.1, on another port.
    bounce = await listen((req, res) => { bounced += 1; res.writeHead(307, { location: `http://localhost:${portOf(other)}/mcp` }); res.end(); });
  });
  afterEach(async () => {
    await fx.stop();
    await new Promise((r) => other.close(r));
    await new Promise((r) => bounce.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a good key connects after a free read, and is kept sealed', async () => {
    const c = open(fx.mcpUrl);
    try {
      expect(await c.connect('aimlapi', { key: KEY })).toMatchObject({ ok: true, tile: { state: STATES.WORKS } });
      expect(fx.calls).toEqual(['account_balance']);
      expect(c.workingNow().map((e) => e.id)).toEqual(['aimlapi']);
      expect(fs.readFileSync(path.join(dir, 'v.enc')).includes(KEY)).toBe(false);
    } finally { await c.stop(); }
  });

  it('a redirect to another host does not carry the key there', async () => {
    const c = open(`http://127.0.0.1:${portOf(bounce)}/mcp`);
    try {
      const out = await c.connect('aimlapi', { key: KEY });
      expect(out.tile?.state).not.toBe(STATES.WORKS);
      expect(bounced).toBeGreaterThan(0);
      expect(seen).toEqual([]);
    } finally { await c.stop(); }
  });
});
