type State = 'idle' | 'running';
type Observer = (state: State) => void;

type SessionAgent = {
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
};

/** 管理单个会话的活动请求；观察者的生命周期独立于请求。 */
export class SessionRuntime {
  private readonly agent: SessionAgent;
  private readonly observers = new Set<Observer>();
  private current: State = 'idle';
  private stopping: Promise<void> | undefined;
  private active: Promise<void> | undefined;
  private closing = false;

  constructor(agent: SessionAgent) {
    this.agent = agent;
  }

  get state(): State {
    return this.current;
  }

  /** 订阅状态变化，返回解绑函数。 */
  subscribe(observer: Observer): () => void {
    this.observers.add(observer);
    return () => { this.observers.delete(observer); };
  }

  /** 执行一条提示词；已有活动请求或中止尚未结束时拒绝。 */
  async prompt(text: string): Promise<void> {
    if (this.closing) throw new Error('Session is closing');
    if (this.current === 'running' || this.stopping) throw new Error('Session already running');
    const active = Promise.resolve().then(() => this.agent.prompt(text));
    this.active = active;
    this.setState('running');
    try {
      await active;
    } finally {
      this.active = undefined;
      this.setState('idle');
    }
  }

  /** 中止活动请求；重复中止共享同一次操作。 */
  abort(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.current === 'idle') return Promise.resolve();
    this.stopping = Promise.resolve().then(() => {
      if (this.current === 'running') return this.agent.abort();
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  /** 拒绝新请求，中止当前请求，并等待它退出。中止失败时向调用方传播错误。 */
  async close(): Promise<void> {
    this.closing = true;
    const active = this.active?.then(() => undefined, () => undefined);
    await this.abort();
    await active;
  }

  private setState(state: State): void {
    this.current = state;
    for (const observer of [...this.observers]) {
      try {
        observer(state);
      } catch {
        console.error('Session state observer failed');
      }
    }
  }
}
