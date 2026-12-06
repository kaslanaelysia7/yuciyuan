// 鱼次元后端 · DSH 通道
//
// 复用桥接（qq-bridge-main）里已经跑通的 DSH Web API 客户端，而不是重写协议：
//   鉴权（离线铸造 Cookie / launch token）、斜杠 RPC 封装、remote.mux 事件流
//   都在 dsh-client.js 里，跟着它升级即可。
//
// 本模块只负责「一次提问 → 一段回复」这一件事：
//   ensureReady() → ensureSession() → chat() → 事件流里等 turn/end 收文本。
import fs from 'node:fs';
import { NodeApiClient, unwrap, createTurnCollector } from '../../../qq-bridge-main/src/dsh-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 单轮回复的总预算：比她说话慢一点没关系，但不能永远挂着。 */
const TURN_TIMEOUT_MS = 120_000;
/** 事件流断线重连间隔 */
const MUX_RETRY_MS = 3000;

export class DshChannel {
  constructor({ baseUrl = 'http://127.0.0.1:3080', workspacePath, workspaceTitle = '鱼次元' } = {}) {
    this.baseUrl = baseUrl;
    this.workspacePath = workspacePath;
    this.workspaceTitle = workspaceTitle;
    this.api = new NodeApiClient(baseUrl, undefined, {
      // App 永远连本机 DSH：不会有远程 token 外泄问题
      tokenExplicit: false,
      allowRemote: false,
    });
    this.workspaceId = null;
    this.ready = false;
    this.muxStarted = false;
    this.waiting = new Map(); // sessionId -> { resolve, reject, text, timer, collector, startedAt }
    this.queues = new Map(); // sessionId -> Promise（同会话串行）
    this.onLog = () => {};
  }

  log(...args) {
    this.onLog(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  }

  /** 跟 DSH 打个招呼，确认它活着；顺便把 workspace 准备好。 */
  async ensureReady() {
    if (this.ready) return;
    // DSH 的 workspace 必须是真实存在的目录，它自己不会替我们建
    fs.mkdirSync(this.workspacePath, { recursive: true });
    try {
      const value = unwrap(await this.api.workspace.create({ path: this.workspacePath }), 'workspace.create');
      if (!this.workspaceId) {
        this.workspaceId = value.workspace?.workspaceId ?? value.workspaceId ?? null;
        if (value.created && this.workspaceTitle && this.workspaceId) {
          try {
            await this.api.workspace.rename({ workspaceId: this.workspaceId, title: this.workspaceTitle });
          } catch {
            /* 改名失败不影响聊天 */
          }
        }
      }
      this.ready = true;
      this.startMux();
    } catch (error) {
      const msg = String(error?.message ?? error);
      // 区分「DSH 没开」和「DSH 开了但这次调用不合它的规矩」——两者的处理方式完全不同
      if (/fetch failed|ECONNREFUSED|ETIMEDOUT|socket hang up/i.test(msg)) {
        throw new Error(`连不上 DSH（${this.baseUrl}）：${msg}`);
      }
      throw new Error(`DSH 初始化失败：${msg}`);
    }
  }

  /** 为某个会话新建一个 DSH session（App 侧没有 preset，纯人设注入，不给她 QQ 工具面）。 */
  async createSession({ agentPreset } = {}) {
    await this.ensureReady();
    const params = { workspaceId: this.workspaceId };
    if (agentPreset) params.agentPreset = agentPreset;
    const value = unwrap(await this.api.sessions.create(params), 'session.create');
    const sessionId = value.sessionId;
    if (!sessionId) throw new Error('DSH 没有返回 sessionId');
    try {
      this.api.events.follow(sessionId);
    } catch (error) {
      this.log('follow 失败（可能事件流还没建立）:', error?.message ?? error);
    }
    return sessionId;
  }

  /** 后台泵住 DSH 事件流；断了就重连，不需要上层操心。 */
  async startMux() {
    if (this.muxStarted) return;
    this.muxStarted = true;
    (async () => {
      for (;;) {
        try {
          this.log('连接 DSH 事件流…');
          for await (const envelope of this.api.events.mux({})) {
            const frame = envelope?.payload;
            if (frame?.type === 'session/event') this.handleEvent(frame.sessionId, frame.event);
          }
        } catch (error) {
          this.log('事件流断开:', error?.message ?? error);
        }
        // 断线期间还在等回复的回合：立刻判失败，别让手机端一直转圈
        for (const [sid, w] of this.waiting) {
          this.finish(sid, null, new Error('与 DSH 的连接中断'));
        }
        await sleep(MUX_RETRY_MS);
      }
    })();
  }

  handleEvent(sessionId, event) {
    const w = this.waiting.get(sessionId);
    if (!w) return;
    if (!w.collector) w.collector = createTurnCollector();
    let ended = null;
    try {
      ended = w.collector.push(event);
    } catch (error) {
      this.log('收集回合事件出错:', error?.message ?? error);
      return;
    }
    if (ended) this.finish(sessionId, ended.text ?? '');
  }

  finish(sessionId, text, error) {
    const w = this.waiting.get(sessionId);
    if (!w) return;
    this.waiting.delete(sessionId);
    if (w.timer) clearTimeout(w.timer);
    if (error) w.reject(error);
    else w.resolve({ text: String(text ?? ''), elapsed: Date.now() - w.startedAt });
  }

  /**
   * 向某个 DSH 会话投递一条用户消息，并以回合文本作答。
   * 同一会话内部串行：她一次只想着一件事。
   */
  async chat(sessionId, text, { timeoutMs = TURN_TIMEOUT_MS } = {}) {
    await this.ensureReady();
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const task = prev.then(() => this._chatOnce(sessionId, text, timeoutMs));
    // 队列只用于排队，不让失败传染给后面的人
    this.queues.set(
      sessionId,
      task.catch(() => {}).finally(() => {
        if (this.queues.get(sessionId) === task) this.queues.delete(sessionId);
      })
    );
    return task;
  }

  async _chatOnce(sessionId, text, timeoutMs) {
    if (this.waiting.has(sessionId)) throw new Error('上一轮还没结束');
    try {
      this.api.events.follow(sessionId);
    } catch {
      /* 已 follow 过会抛，忽略 */
    }

    const waiter = new Promise((resolve, reject) => {
      const w = { resolve, reject, startedAt: Date.now(), collector: null, timer: null };
      w.timer = setTimeout(() => this.finish(sessionId, null, new Error('她这一轮想太久了（超时）')), timeoutMs);
      this.waiting.set(sessionId, w);
    });

    let accepted;
    try {
      accepted = await this.api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      });
    } catch (error) {
      this.finish(sessionId, null, new Error(`投递失败：${error?.message ?? error}`));
      return waiter;
    }
    if (accepted?.result?.ok === false) {
      const err = accepted.result.error;
      this.finish(sessionId, null, new Error(`消息未被接受：${err?.code ?? ''} ${err?.message ?? ''}`.trim()));
      return waiter;
    }
    return waiter;
  }

  /** 会话是否还活在某台 DSH 上（重启/清空后 map 里的 id 会失效）。 */
  async assertSession(sessionId) {
    try {
      const value = unwrap(await this.api.sessions.list({}), 'session.list');
      const list = value?.sessions ?? value?.items ?? [];
      return list.some((s) => (s.sessionId ?? s.id) === sessionId);
    } catch {
      // 列不出来不代表失效，交给投递去暴露真实错误
      return true;
    }
  }
}
