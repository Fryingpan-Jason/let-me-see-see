// 测试用假适配器：手动驱动回调，记录发出的回合、打断、关闭与强杀。
import type { AdapterCallbacks, InputImage, HarnessAdapter, RunningSessionHandle, StartSessionOpts } from '../src/adapters/adapter.js';
import type { AttachSpec, TranscriptMessage } from '../src/shared/types.js';

export class FakeHandle implements RunningSessionHandle {
  public images: InputImage[] = [];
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
    return 2_000_000_000 + this.generation; // 取不可能存在的进程号：小号会撞上本机真实进程，停机核对误报残留
  }
  markExpectedExit() {
    this.expected = true;
  }
  async sendTurn(prompt: string, images: InputImage[] = []) {
    if (this.failSend) throw new Error('EPIPE');
    this.sent.push(prompt);
    this.images = images;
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
    await h.sendTurn(opts.initialPrompt, opts.images);
    this.handles.push(h);
    return h;
  }
  async readHistory(): Promise<TranscriptMessage[]> {
    return [];
  }
  /** 测试可改：attach 时下发的原生 CLI 规格（sessionId 处会替换为真实会话号）。 */
  public attachSpec: { exe: string; args: string[]; envExtra: Record<string, string> } = {
    exe: 'C:\\fake\\claude.exe',
    args: ['--resume', '{session}'],
    envExtra: { LMSS_CHILD: '1' },
  };
  buildAttachSpec(opts: { taskId: string; cwd: string; sessionId: string }): AttachSpec {
    return {
      taskId: opts.taskId,
      cwd: opts.cwd,
      exe: this.attachSpec.exe,
      args: this.attachSpec.args.map((a) => (a === '{session}' ? opts.sessionId : a)),
      envExtra: { ...this.attachSpec.envExtra },
    };
  }
  get last(): FakeHandle {
    return this.handles.at(-1)!;
  }
}
