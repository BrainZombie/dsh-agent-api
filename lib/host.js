// dsh-agent-api -- 宿主侧适配层：直接操作**本宿主进程内**的会话。
//
// 与旧版本（spawn 一个 headless 进程）的区别：这里用宿主自己的服务，
//   agents.create / workspaceRegistry / agentPresets
// 因此建出来的会话是活的：侧栏能看见、能归属到工作区、能和你桌面里的会话并行跑。
//
// 服务访问方式照搬本机已验证的 dsh-session-bridge（v0.9.0）：
//   ctx.agents.create({ sessionId, meta:{cwd,agentPreset}, setup })
//   agent.followup(message) / agent.steer(message)
//   ctx.workspaceRegistry.resolveByPath(cwd) → workspace.attachSession(sessionId)
//   ctx.agentPresets.mount(agentCtx, preset)
import { randomUUID } from 'node:crypto';

const TEXT_KEYS = ['text'];

function events(session) {
  if (!session) return [];
  if (Array.isArray(session.events)) return session.events;
  if (typeof session.snapshotEvents === 'function') {
    try {
      return session.snapshotEvents();
    } catch {
      return [];
    }
  }
  return [];
}

function maxSeq(list) {
  let max = -1;
  for (const ev of list) if (typeof ev.seq === 'number' && ev.seq > max) max = ev.seq;
  return max;
}

function userMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function textOfMessage(message) {
  if (!message || typeof message !== 'object') return undefined;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const parts = [];
  for (const block of blocks) {
    for (const key of TEXT_KEYS) {
      if (typeof block?.[key] === 'string' && block[key] !== '') parts.push(block[key]);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** 最近一条 assistant 文本 + 它所在的事件 seq。 */
function lastAssistantText(list) {
  let best;
  for (const ev of list) {
    if (ev?.type !== 'assistant/message') continue;
    const text = textOfMessage(ev.data?.message);
    if (text !== undefined) best = { seq: ev.seq, text };
  }
  return best;
}

/** 从最近一次 assistant/attempt 的流事件里取出失败原因（有就返回字符串）。 */
function lastAttemptFailure(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (ev?.type !== 'assistant/attempt') continue;
    const stream = Array.isArray(ev.data?.stream) ? ev.data.stream : [];
    for (const item of stream) {
      const reason = item?.chunk?.reason;
      if (reason?.kind === 'error') {
        const failure = reason.failure ?? {};
        return `${failure.code ?? 'ERROR'}: ${failure.message ?? 'unknown failure'}`;
      }
    }
    return undefined;
  }
  return undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createHostAdapter(ctx, config = {}) {
  // 取服务用 try/catch 包一层：cordis 的 ctx 代理在读未 inject 的属性时直接抛错，
  // 而这里的访问发生在 apply 期、状态未必就绪。缺服务时返回 undefined，
  // 由调用点给出可读的 503，而不是让插件在 init 阶段整个炸掉。
  const service = (name) => {
    try {
      return ctx[name];
    } catch {
      return undefined;
    }
  };
  const presets = service('agentPresets');
  const registry = service('workspaceRegistry');
  const agents = service('agents');
  const defaultModel = service('agentDefaultModel');

  /**
   * 新建会话必须带一组模型选择。否则 agent 没有可用的 provider/model：
   * turn/start 之后直接 turn/end，连一条 request/header 都不会产生
   * （实测那 7 个事件里没有任何 assistant/message）。
   * 这里照搬 @deepseek-ai/dsh-api-session-controller 的 agentOptions()。
   */
  function agentOptions(overrides = {}) {
    const picked = {};
    try {
      const selection = defaultModel?.currentSelection?.();
      if (selection?.provider) picked.provider = selection.provider;
      if (selection?.model) picked.model = selection.model;
      if (selection?.reasoningEffort !== undefined) picked.reasoningEffort = selection.reasoningEffort;
    } catch {}
    for (const key of ['provider', 'model', 'reasoningEffort']) {
      const value = overrides[key] ?? config[key];
      if (value !== undefined && value !== '') picked[key] = value;
    }
    return Object.keys(picked).length > 0 ? picked : undefined;
  }

  function requireServices() {
    if (!agents) throw httpError(503, 'host service `agents` is not available in this profile');
    if (!registry) throw httpError(503, 'host service `workspaceRegistry` is not available in this profile');
  }

  function requireRegistry() {
    if (!registry) throw httpError(503, 'host service `workspaceRegistry` is not available in this profile');
    return registry;
  }

  function archiveCount() {
    try {
      const ids = registry?.archivedSessionIds;
      return Array.isArray(ids) ? ids.length : null;
    } catch {
      return null;
    }
  }

  function isArchived(sessionId) {
    try {
      const ids = registry?.archivedSessionIds;
      return Array.isArray(ids) && ids.includes(sessionId);
    } catch {
      return false;
    }
  }

  function archiveFailure(error, sessionId, stopActivity) {
    if (error?.name === 'WorkspaceUnknownSessionError') {
      return httpError(404, `unknown session: ${sessionId}`);
    }
    if (error?.name === 'WorkspaceActiveSessionError') {
      const kinds = Array.isArray(error.activity)
        ? [...new Set(error.activity.map((item) => item?.kind).filter(Boolean))].join(', ')
        : '';
      const hint = stopActivity ? '' : '; pass stopActivity:true to archive it and stop its running work';
      return httpError(409, `session ${sessionId} is active${kinds ? ` (${kinds})` : ''}${hint}`);
    }
    return error;
  }

  function listWorkspaces() {
    requireServices();
    const rows = [];
    for (const ws of registry.list()) {
      rows.push({
        id: ws.id,
        title: ws.title ?? ws.name ?? null,
        path: ws.path ?? null,
        sessions: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : null,
      });
    }
    return rows;
  }

  function resolveWorkspace(input) {
    const all = listWorkspaces();
    if (!input) {
      if (config.defaultWorkspace) return resolveWorkspace({ path: config.defaultWorkspace });
      throw httpError(400, 'workspace is required: {id|path|title}');
    }
    if (typeof input.id === 'string') {
      const hit = all.find((w) => w.id === input.id);
      if (!hit) throw httpError(404, `unknown workspaceId: ${input.id}`);
      return hit;
    }
    if (typeof input.path === 'string') {
      const ws = registry.resolveByPath?.(input.path);
      if (ws && typeof ws.then === 'function') throw httpError(500, 'resolveByPath returned a promise; this build is unsupported');
      const hit = all.find((w) => w.path && w.path.toLowerCase() === input.path.toLowerCase());
      if (!hit) throw httpError(404, `no workspace registered at path: ${input.path}`);
      return hit;
    }
    if (typeof input.title === 'string') {
      const hit = all.find((w) => w.title === input.title);
      if (!hit) throw httpError(404, `no workspace titled: ${input.title}`);
      return hit;
    }
    throw httpError(400, 'workspace must be {id|path|title}');
  }

  async function attach(sessionId, ws) {
    try {
      const workspace = await registry.resolveByPath(ws.path);
      if (workspace) await workspace.attachSession(sessionId);
      return workspace?.id ?? null;
    } catch (error) {
      return { error: String(error?.message ?? error) };
    }
  }

  async function createSession({ workspace, preset, title, task, waitMs, provider, model, reasoningEffort }) {
    requireServices();
    const ws = resolveWorkspace(workspace);
    const sessionId = `session-${randomUUID()}`;
    const options = agentOptions({ provider, model, reasoningEffort });
    const agent = await agents.create({
      sessionId,
      ...(title ? { title } : {}),
      meta: { cwd: ws.path, ...(preset ? { agentPreset: preset } : {}) },
      ...(options === undefined ? {} : { agentOptions: options }),
      setup: async (agentCtx) => {
        if (preset && presets) await presets.mount(agentCtx, preset);
      },
    });
    const attached = await attach(sessionId, ws);
    const result = {
      sessionId,
      workspace: { id: ws.id, title: ws.title, path: ws.path },
      attachedWorkspaceId: typeof attached === 'string' ? attached : (attached?.id ?? null),
      live: Boolean(agents.get(sessionId)),
      model: options ?? null,
    };
    if (typeof task === 'string' && task.trim() !== '') {
      const reply = await prompt(sessionId, task, { waitMs });
      return { ...result, reply };
    }
    return result;
  }

  async function prompt(sessionId, text, { mode = 'queue', waitMs } = {}) {
    requireServices();
    if (typeof text !== 'string' || text.trim() === '') throw httpError(400, 'text is required');
    const agent = agents.get(sessionId);
    if (!agent) throw httpError(409, `session ${sessionId} is not live in this host; create it here or resume it first`);
    const list = events(agent.session);
    const baseline = maxSeq(list);
    const message = userMessage(text.trim());
    if (mode === 'steer' && typeof agent.steer === 'function') agent.steer(message);
    else agent.followup(message);
    const budget = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : (config.waitMs ?? 0);
    const reply = budget > 0 ? await waitForReply(agent.session, baseline, budget) : undefined;
    return reply ?? { accepted: true, sinceSeq: baseline };
  }

  async function waitForReply(session, baseline, budgetMs) {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      const list = events(session);
      const fresh = list.filter((ev) => typeof ev.seq === 'number' && ev.seq > baseline);
      const hit = lastAssistantText(fresh);
      if (hit) return { seq: hit.seq, text: hit.text, timedOut: false };
      // 一轮可能以失败收场且永远不会有 assistant/message：把原因带回去，
      // 否则外部程序只看到 timeout，不知道是 404 model_not_found 之类。
      const failure = lastAttemptFailure(fresh);
      if (failure !== undefined) return { seq: maxSeq(fresh), text: null, timedOut: false, error: failure };
      await sleep(300);
    }
    const hit = lastAssistantText(events(session));
    return { seq: hit?.seq ?? baseline, text: hit?.text ?? null, timedOut: true };
  }

  async function archiveSession(sessionId, { stopActivity = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw httpError(400, 'sessionId is required');
    const id = sessionId.trim();
    const reg = requireRegistry();
    if (typeof reg.archiveSession !== 'function') {
      throw httpError(501, 'workspaceRegistry.archiveSession is not available in this DSH build');
    }
    const alreadyArchived = isArchived(id);
    try {
      await reg.archiveSession(id, stopActivity ? { stopActivity: true } : undefined);
    } catch (error) {
      throw archiveFailure(error, id, stopActivity);
    }
    return { sessionId: id, archived: true, alreadyArchived, stopActivity, totalArchived: archiveCount() };
  }

  async function unarchiveSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw httpError(400, 'sessionId is required');
    const id = sessionId.trim();
    const reg = requireRegistry();
    if (typeof reg.unarchiveSession !== 'function') {
      throw httpError(501, 'workspaceRegistry.unarchiveSession is not available in this DSH build');
    }
    const wasArchived = isArchived(id);
    try {
      await reg.unarchiveSession(id);
    } catch (error) {
      throw archiveFailure(error, id, false);
    }
    return { sessionId: id, archived: false, wasArchived, totalArchived: archiveCount() };
  }

  function status(sessionId) {
    requireServices();
    const archived = isArchived(sessionId);
    const agent = agents.get(sessionId);
    if (!agent) return { sessionId, live: false, archived };
    const list = events(agent.session);
    const last = lastAssistantText(list);
    return {
      sessionId,
      live: true,
      archived,
      events: list.length,
      lastSeq: maxSeq(list),
      lastAssistant: last ?? null,
      cwd: agent.session?.header?.cwd ?? null,
    };
  }

  function listSessions() {
    requireServices();
    return agents.list().map((agent) => {
      const sessionId = agent.session?.header?.id ?? agent.session?.id ?? null;
      return {
        sessionId,
        cwd: agent.session?.header?.cwd ?? null,
        events: events(agent.session).length,
        archived: sessionId === null ? false : isArchived(sessionId),
      };
    });
  }

  return { listWorkspaces, resolveWorkspace, createSession, prompt, status, listSessions, archiveSession, unarchiveSession };
}

export function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
