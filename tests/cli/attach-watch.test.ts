// lmss attach / watch 真实子进程端到端（进程内 HTTP + WS 服务 + 假适配器；数据目录与端口都是临时的）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { REPO_ROOT, getFreePort, makeDataDir, makeTempDir } from '../helpers.js';
import { writeRuntimeInfo } from '../../src/infra/runtime-file.js';
import { startTestServer } from '../server-harness.js';

const CLI = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
const FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'native-cli.mjs');

function runCli(args: string[], env: Record<string, string>): { done: Promise<{ code: number | null; out: string; err: string }> } {
  const full: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') full[k] = v;
  Object.assign(full, env);
  const child = spawn(process.execPath, [CLI, ...args], { env: full, windowsHide: true });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
  const timer = setTimeout(() => child.kill(), 30_000);
  return {
    done: new Promise((resolve) =>
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out: out.trim(), err: err.trim() });
      }),
    ),
  };
}

async function until(cond: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

test('attach：拿 attach-spec → 等 accepted → 在任务 cwd 下注入 LMSS_CHILD=1、剥离 API Key 启动原生 CLI → 退出后断开并透传退出码', async (t) => {
  const s = await startTestServer(t);
  const cwd = await makeTempDir(t);
  const out = path.join(cwd, 'native-out.json');
  s.adapter.attachSpec = { exe: process.execPath, args: [FIXTURE, out, '800', '--resume', '{session}'], envExtra: { LMSS_CHILD: '1' } };
  const { taskId } = await s.working(cwd);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, 'ok');
  await s.settle(taskId);
  await s.tm.handoff(taskId, false);
  await s.settle(taskId);
  assert.equal(s.registry.getTask(taskId)!.state, 'handing_off');

  const run = runCli(['attach', `#${taskId}`], { LMSS_DATA_DIR: s.dataDir, ANTHROPIC_API_KEY: 'sk-must-be-stripped' });
  await until(() => s.registry.getTask(taskId)!.state === 'takeover', '连上后转 takeover');
  const r = await run.done;
  assert.equal(r.code, 7, `透传原生 CLI 退出码；stderr=${r.err}`);
  const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(path.resolve(seen.cwd).toLowerCase(), path.resolve(cwd).toLowerCase(), '在任务 cwd 下启动');
  assert.deepEqual(seen.args, ['--resume', `sess-${taskId}`]);
  assert.equal(seen.child, '1', '注入 LMSS_CHILD=1');
  assert.equal(seen.apiKey, null, '剥离残留 API Key');
  await until(() => s.registry.getTask(taskId)!.state === 'takeover_done', '原生 CLI 退出、长连接断开后转 takeover_done');
});

test('attach：长连接断开后正在等重连时原生 CLI 退出 → attach 立刻退出，不拖尾等重连定时器', async (t) => {
  const s = await startTestServer(t);
  const cwd = await makeTempDir(t);
  const out = path.join(cwd, 'native-out.json');
  s.adapter.attachSpec = { exe: process.execPath, args: [FIXTURE, out, '700'], envExtra: { LMSS_CHILD: '1' } };
  const { taskId } = await s.working(cwd);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, 'ok');
  await s.settle(taskId);
  await s.tm.handoff(taskId, false);
  await s.settle(taskId);
  const run = runCli(['attach', taskId], { LMSS_DATA_DIR: s.dataDir });
  await until(() => fs.existsSync(out), '原生 CLI 已启动');
  s.server.closeWebSockets(); // 模拟 Daemon 停机：attach 端进入 2 秒重连等待
  const nativeStarted = Date.now();
  const r = await run.done;
  const lag = Date.now() - nativeStarted;
  assert.equal(r.code, 7);
  assert.ok(lag < 1700, `原生 CLI（700ms）退出后 attach 应立刻退出，实际 ${lag}ms`);
});

test('attach：任务不在接手中 → 打印原因并退出 1，绝不启动原生 CLI', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  const r = await runCli(['attach', taskId], { LMSS_DATA_DIR: s.dataDir }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /无法接手 #\d+：.*不能接入接手终端/);
  assert.equal(r.out, '');
});

test('watch：阻塞到新事件后打印 JSON 退出 0；--timeout 到点退出 124；参数缺失退出 2', async (t) => {
  const s = await startTestServer(t);
  const { taskId, ownerToken } = await s.working();
  const run = runCli(['watch', taskId, '--after-seq', '0', '--timeout', '20'], { LMSS_DATA_DIR: s.dataDir });
  await new Promise((r) => setTimeout(r, 1500)); // 确认它真的在等
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '回合完成');
  const r = await run.done;
  assert.equal(r.code, 0, r.err);
  const json = JSON.parse(r.out);
  assert.equal(json.status, 'ok');
  assert.deepEqual(json.events.map((e: any) => [e.type, e.reply_text]), [['turn_completed', '回合完成']]);

  const idle = await runCli(['watch', '--owner', ownerToken, '--after-seq', String(json.last_seq), '--timeout', '1'], { LMSS_DATA_DIR: s.dataDir }).done;
  assert.equal(idle.code, 124);
  assert.match(idle.err, /等待超时/);
  assert.deepEqual(JSON.parse(idle.out), { status: 'timeout', last_seq: json.last_seq }, '超时也在 stdout 给 JSON，带续等游标');
  assert.equal((await runCli(['watch'], { LMSS_DATA_DIR: s.dataDir }).done).code, 2);

  // 主控误把 status 里的 owner_group 当令牌：立刻退出并在 stdout 说清楚，而不是空等到超时
  const grp = await runCli(['watch', '--owner', 'grp_0123456789abcdef', '--timeout', '60'], { LMSS_DATA_DIR: s.dataDir }).done;
  assert.equal(grp.code, 1);
  const why = JSON.parse(grp.out) as { status: string; message: string };
  assert.equal(why.status, 'error');
  assert.match(why.message, /owner_group[\s\S]*owner_token[\s\S]*lmss watch <task_id>/);
});

test('watch：从没连上过 Daemon 时立刻退出 1，stdout 仍是一行 JSON（主控后台命令靠它读结果）', async (t) => {
  const dataDir = await makeDataDir(t);
  const started = Date.now();
  const r = await runCli(['watch', '--owner', 'own_x', '--after-seq', '5', '--timeout', '60'], { LMSS_DATA_DIR: dataDir }).done;
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out), { status: 'not_running', last_seq: 5 });
  assert.match(r.err, /未运行/);
  assert.ok(Date.now() - started < 10_000, '没连上过就不进重连宽限期');
});

test('watch：连上过之后 Daemon 短暂断连（重启）在宽限期内自动重连续等，不误报未运行', async (t) => {
  const dataDir = await makeDataDir(t); // LMSS_DATA_DIR 不许指向仓库 .local，所以不用 makeTempDir
  const port = await getFreePort();
  const seen: string[] = [];
  let waits = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    waits += 1;
    seen.push(url.searchParams.get('after_seq') ?? '');
    if (waits === 1) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'still_running', events: [], last_seq: 9 }));
    else if (waits === 2) req.socket.destroy(); // 模拟 Daemon 重启：连接被掐断
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok', events: [{ type: 'turn_completed' }], last_seq: 10 }));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: 'tok', startedAt: 'x' }, dataDir);

  const r = await runCli(['watch', '--owner', 'own_x', '--timeout', '25'], { LMSS_DATA_DIR: dataDir }).done;
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).status, 'ok');
  assert.deepEqual(seen, ['0', '9', '9'], '断连后用同一游标续等');
});
