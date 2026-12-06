// 测试用假适配器：手动驱动回调，记录发出的回合、打断、关闭与强杀。
import type { AdapterCallbacks, HarnessAdapter, RunningSessionHandle, StartSessionOpts } from '../src/adapters/adapter.js';
import type { TranscriptMessage } from '../src/shared/types.js';

export class FakeHandle implements RunningSessionHandle {
  public sent: string[] = [];
  public interrupted = 0;
  public closed = 0;
  public killed = 0;
  public expected = false;
  public failSend = false;
  constructor(
    public readonly generation: number,
    public readonly cb: AdapterCallbacks,
    public readonly opts: StartSessionOpts,
  ) {}
  get pid() {
    return 1000 + this.generation;
  }
  markExpectedExit() {
    this.expected = true;
  }
  async sendTurn(prompt: string) {
    if (this.failSend) throw new Error('EPIPE');
    this.sent.push(prompt);
  }
  async interrupt() {
    this.interrupted += 1;
  }
  async closeGracefully() {
    this.closed += 1;
    this.expected = true;
    this.cb.onProcessExited(this.generation, 1, true);
  }
  async forceKill() {
    this.killed += 1;
    this.cb.onProcessExited(this.generation, null, this.expected);
  }
}

export class FakeAdapter implements HarnessAdapter {
  public readonly harness = 'claude' as const;
  public readonly supportsMultiProfile = true;
  public handles: FakeHandle[] = [];
  public failStart: string | null = null;
  async startSession(opts: StartSessionOpts, generation: number, cb: AdapterCallbacks) {
    if (this.failStart) throw new Error(this.failStart);
    const h = new FakeHandle(generation, cb, opts);
    h.sent.push(opts.initialPrompt);
    this.handles.push(h);
    return h;
  }
  async readHistory(): Promise<TranscriptMessage[]> {
    return [];
  }
  buildAttachSpec(): never {
    throw new Error('not used');
  }
  get last(): FakeHandle {
    return this.handles.at(-1)!;
  }
}
