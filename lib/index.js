// Cordis 包装：把 HTTP 层挂到宿主生命周期上。
// inject 三个宿主服务（照搬 dsh-session-bridge 的用法）：
//   agents             建会话 / 发消息
//   workspaceRegistry  把新会话计入它的工作区（否则会落到「未分组」）
//   agentPresets       可选：建会话时挂上预设（omni 那套工具面）
import { createAgentApi } from './server.js';
import { createHostAdapter } from './host.js';

const name = 'dsh-agent-api';
const inject = ['agents', 'workspaceRegistry', 'agentPresets', 'agentDefaultModel'];

function apply(ctx, config) {
  let api;
  try {
    const adapter = createHostAdapter(ctx, config ?? {});
    api = createAgentApi(adapter, config ?? {});
  } catch (error) {
    console.error(`[dsh-agent-api] init failed: ${error?.message ?? error}`);
    return;
  }

  const start = async () => {
    try {
      const addr = await api.listen();
      console.log(`[dsh-agent-api] listening on http://${addr.host}:${addr.port} (token: ~/.dsh/dsh-agent-api.json)`);
    } catch (error) {
      console.error(`[dsh-agent-api] listen failed: ${error?.message ?? error}`);
    }
  };
  void start();

  try {
    ctx.effect(() => () => {
      void api.close();
    });
  } catch {}
}

export { apply, inject, name };
