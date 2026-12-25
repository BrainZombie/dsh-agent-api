import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentApi } from '../lib/server.js';

const adapter = {
  listWorkspaces: () => [],
  listSessions: () => [],
};

test('agent-api requires exact bearer token and keeps health public', async () => {
  const api = createAgentApi(adapter, { host: '127.0.0.1', port: 0, token: 'test-token-1234567890' });
  const { port } = await api.listen();
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/sessions`)).status, 401);
    assert.equal((await fetch(`${base}/sessions`, { headers: { authorization: 'Bearer wrong-token-1234567890' } })).status, 401);
    assert.equal((await fetch(`${base}/sessions`, { headers: { authorization: 'bearer test-token-1234567890' } })).status, 401);
    assert.equal((await fetch(`${base}/sessions`, { headers: { authorization: 'Bearer test-token-1234567890' } })).status, 200);
  } finally {
    await api.close();
  }
});
