// dsh-agent-api -- HTTP 外壳。服务实现由 lib/host.js 提供（宿主内会话），
// 这样 HTTP 层可以脱离宿主单测。
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '0.3.0';

const DEFAULTS = {
  host: '127.0.0.1',
  port: 17900,
  waitMs: 0,
  maxBodyBytes: 1_000_000,
};

function dshHome() {
  return process.env.DSH_HOME || path.join(process.env.USERPROFILE || os.homedir(), '.dsh');
}

export function stateFile() {
  return path.join(dshHome(), 'dsh-agent-api.json');
}

export function resolveToken(configured) {
  if (configured) return configured;
  if (process.env.DSH_AGENT_API_TOKEN) return process.env.DSH_AGENT_API_TOKEN;
  const file = stateFile();
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved.token === 'string' && saved.token.length >= 16) return saved.token;
  } catch { }
  const token = randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch { }
  return token;
}

export function createAgentApi(adapter, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const token = resolveToken(cfg.token);

  // Compare the full Authorization header in constant time. Length mismatch
  // still returns immediately, but equal-length guesses cannot be timed.
  const isAuthorized = (header) => {
    if (typeof header !== 'string') return false;
    const actual = Buffer.from(header, 'utf8');
    const expected = Buffer.from(`Bearer ${token}`, 'utf8');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };

  const send = (res, status, body) => {
    const payload = JSON.stringify(body, null, 2);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  };

  const readBody = async (req) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > cfg.maxBodyBytes) throw Object.assign(new Error('body too large'), { status: 413 });
      chunks.push(chunk);
    }
    if (size === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw Object.assign(new Error('body must be JSON'), { status: 400 });
    }
  };

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (url.pathname === '/health') {
        return send(res, 200, {
          ok: true,
          version: VERSION,
          routes: [
            'GET /workspaces',
            'GET /sessions',
            'POST /session',
            'POST /session/:id/message',
            'GET /session/:id',
            'POST /session/:id/archive',
            'POST /session/:id/unarchive',
          ],
        });
      }
      if (!isAuthorized(req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });

      if (url.pathname === '/workspaces' && req.method === 'GET') {
        return send(res, 200, { workspaces: adapter.listWorkspaces() });
      }
      if (url.pathname === '/sessions' && req.method === 'GET') {
        return send(res, 200, { sessions: adapter.listSessions() });
      }
      if (url.pathname === '/session' && req.method === 'POST') {
        const body = await readBody(req);
        const created = await adapter.createSession({
          workspace: body.workspace,
          preset: body.preset,
          title: body.title,
          task: body.task,
          provider: body.provider,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
          waitMs: Number.isFinite(body.waitMs) ? body.waitMs : cfg.waitMs,
        });
        return send(res, 201, created);
      }
      const m = url.pathname.match(/^\/session\/([^/]+)(?:\/(message|archive|unarchive))?$/);
      if (m) {
        const sessionId = decodeURIComponent(m[1]);
        const action = m[2] ?? null;
        if (action === 'message' && req.method === 'POST') {
          const body = await readBody(req);
          const reply = await adapter.prompt(sessionId, body.text, {
            mode: body.mode === 'steer' ? 'steer' : 'queue',
            waitMs: Number.isFinite(body.waitMs) ? body.waitMs : cfg.waitMs,
          });
          return send(res, 200, { ok: true, sessionId, reply });
        }
        if (action === 'archive' && req.method === 'POST') {
          const body = await readBody(req);
          const archived = await adapter.archiveSession(sessionId, { stopActivity: body.stopActivity === true });
          return send(res, 200, { ok: true, ...archived });
        }
        if (action === 'unarchive' && req.method === 'POST') {
          const unarchived = await adapter.unarchiveSession(sessionId);
          return send(res, 200, { ok: true, ...unarchived });
        }
        if (action === null && req.method === 'GET') return send(res, 200, adapter.status(sessionId));
      }
      return send(res, 404, { error: 'not found' });
    } catch (error) {
      return send(res, error.status || 500, { error: error.message });
    }
  };

  const server = createServer((req, res) => { void handler(req, res); });

  return {
    config: cfg,
    token,
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port, cfg.host, () => resolve({ host: cfg.host, port: server.address().port }));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
