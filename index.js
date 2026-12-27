// DSH Host half of the GPT × DSH experiment supervisor.
// It owns durable mission state, drives native DSH sessions/watchers, publishes a
// token-protected loopback RPC endpoint for the local MCP launcher, and queues
// review requests back into the original ChatGPT desktop thread through Codex CLI.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const execFileP = promisify(execFile);
const VERSION = '0.1.0';
const LOG_PREFIX = '[dsh-chatgpt-supervisor]';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const name = 'dsh-chatgpt-supervisor';
export const inject = ['sessionController', 'sessions', 'permissionPresets', 'webServer'];

function nowIso() { return new Date().toISOString(); }

function short(s, n = 400) {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str.length > n ? str.slice(0, n) + `… [${str.length} chars total]` : str;
}

function randomId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try { fs.renameSync(tmp, file); }
  catch { try { fs.rmSync(file, { force: true }); } catch {} fs.renameSync(tmp, file); }
}

function blocksToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      if (typeof content.text === 'string') return content.text;
      if (typeof content.type === 'string' && content.type.includes('tool')) return JSON.stringify(content).slice(0, 2000);
    }
    return '';
  }
  const parts = [];
  for (const b of content) {
    if (typeof b === 'string') { parts.push(b); continue; }
    if (!b || typeof b !== 'object') continue;
    if (typeof b.text === 'string' && (b.type === 'text' || b.type === undefined)) parts.push(b.text);
    else if (b.type === 'tool-result' || b.type === 'tool_result') parts.push(JSON.stringify(b).slice(0, 3000));
    else if (typeof b.content !== 'undefined') {
      const inner = blocksToText(b.content);
      if (inner) parts.push(inner);
    }
  }
  return parts.join('\n').trim();
}

function summarizeDshEvents(events) {
  const assistantMessages = [];
  const toolActivity = [];
  const userMessages = [];
  const turnEnds = [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const t = ev.type;
    const data = ev.data || {};
    if (t === 'user/message') {
      const txt = blocksToText(data.content ?? data.message?.content ?? data);
      if (txt) userMessages.push(txt);
    } else if (t === 'assistant/message') {
      const msg = data.message || data;
      const txt = blocksToText(msg.content ?? msg);
      if (txt) assistantMessages.push(txt);
    } else if (t === 'tool/call') {
      toolActivity.push({ seq: ev.seq, time: ev.time, type: 'call', name: data.name || data.toolName || 'unknown', arguments: short(data.arguments ?? data.args ?? '', 700) });
    } else if (t === 'tool/result') {
      const msg = data.message || data;
      const txt = blocksToText(msg.content ?? msg) || short(msg, 600);
      toolActivity.push({ seq: ev.seq, time: ev.time, type: 'result', name: data.name || msg.toolName || '', error: data.error ? short(data.error, 300) : undefined, text: short(txt, 800) });
    } else if (t === 'turn/end') {
      turnEnds.push({ seq: ev.seq, reason: data.reason || data });
    }
  }
  return { assistantMessages, toolActivity, userMessages, turnEnds };
}

export function apply(ctx, config = {}) {
  const supervisor = new Supervisor(ctx, config);
  ctx.effect(() => () => supervisor.dispose());
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/__dsh_gpt_supervisor/api/snapshot',
    handler(req, res) { supervisor.respondSnapshot(req, res); }
  }));
  supervisor.start().catch((err) => supervisor.log(`FATAL start: ${err?.stack || err}`));
}

class Supervisor {
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = {
      dataDir: config.dataDir || process.env.DSH_SUPERVISOR_DATA_DIR || path.join(os.homedir(), '.dsh-chatgpt-supervisor'),
      codexExe: config.codexExe || process.env.CODEX_EXE || '',
      larkCli: config.larkCli || '',
      maxAutoRepairs: Number.isInteger(config.maxAutoRepairs) ? config.maxAutoRepairs : 3,
      feishuTargetId: config.feishuTargetId || '',
      feishuTargetType: config.feishuTargetType || '',
      feishuAs: config.feishuAs || 'user',
      latestThreadFallback: config.latestThreadFallback === true,
      ...config
    };
    this.dataDir = this.config.dataDir;
    this.config.feishuWebhookFile = this.config.feishuWebhookFile || path.join(this.dataDir, 'feishu-webhook.txt');
    this.archiveDir = path.join(this.dataDir, 'archive');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.logPath = path.join(this.dataDir, 'supervisor.log');
    fs.mkdirSync(this.archiveDir, { recursive: true });
    this.state = { version: 1, startedAt: nowIso(), missions: {} };
    if (fs.existsSync(this.statePath)) {
      try { this.state = JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch (e) { this.log(`state.json unreadable: ${e.message}`); }
    }
    if (!this.state.missions) this.state.missions = {};
    this.server = null;
    this.port = null;
    this.token = crypto.randomBytes(24).toString('hex');
    this.watchers = new Map();
    this.disposed = false;
    this.queueTail = Promise.resolve();
  }

  log(message) {
    const line = `${nowIso()} ${message}`;
    try { fs.appendFileSync(this.logPath, line + '\n', 'utf8'); } catch {}
    try { console.log(`${LOG_PREFIX} ${message}`); } catch {}
  }

  save() {
    this.state.updatedAt = nowIso();
    writeJsonAtomic(this.statePath, this.state);
  }

  archivePath(missionId) { return path.join(this.archiveDir, `${missionId}.md`); }

  async start() {
    const started = Date.now();
    this.server = http.createServer((req, res) => { this.handleHttp(req, res).catch((e) => this.respondJson(res, 500, { ok: false, error: e?.message || String(e) })); });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    writeJsonAtomic(path.join(this.dataDir, 'bridge.json'), { port: this.port, token: this.token, pid: process.pid, version: VERSION, startedAt: nowIso() });
    this.log(`listening on 127.0.0.1:${this.port}; dataDir=${this.dataDir}`);
    try {
      const cat = this.ctx.permissionPresets.catalog();
      this.log(`permission catalog: ${short(JSON.stringify(cat.options?.map(o => ({ value: o.value, name: o.name }))), 1200)}`);
    } catch (e) { this.log(`permission catalog read failed: ${e.message}`); }
    // Resume missions that were waiting for DSH when the plugin/process was previously stopped.
    for (const m of Object.values(this.state.missions)) {
      if (m.status === 'running_dsh') {
        const round = m.rounds?.[m.rounds.length - 1];
        if (round) {
          this.log(`resume watcher mission=${m.id} round=${round.index}`);
          this.startWatcher(m.id);
        }
      }
    }
    this.ensureCodexDaemon().catch((e) => this.log(`ensureCodexDaemon: ${e.message}`));
    this.log(`ready in ${Date.now() - started} ms`);
  }

  dispose() {
    this.disposed = true;
    for (const w of this.watchers.values()) { try { w.abort.abort(); } catch {} }
    this.watchers.clear();
    try { this.server?.close(); } catch {}
    try {
      const p = path.join(this.dataDir, 'bridge.json');
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (d.pid === process.pid) fs.rmSync(p, { force: true });
      }
    } catch {}
    this.log('disposed');
  }

  respondJson(res, status, obj) {
    if (res.writableEnded) return;
    try {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    } catch {}
  }

  snapshotForUi() {
    const missions = Object.values(this.state.missions)
      .map((m) => ({
        id: m.id, title: m.title, status: m.status, workspace: m.workspace,
        dshSessionId: m.dshSessionId, threadId: m.threadId,
        acceptanceCriteria: m.acceptanceCriteria || '',
        autoRepairsUsed: m.autoRepairsUsed || 0, maxAutoRepairs: m.maxAutoRepairs,
        createdAt: m.createdAt, updatedAt: m.updatedAt, completedAt: m.completedAt || null,
        lastError: m.lastError || null, stopReason: m.stopReason || null,
        lastReview: m.lastReview || null,
        pendingReview: m.pendingReview ? { id: m.pendingReview.id, roundIndex: m.pendingReview.roundIndex, queuedAt: m.pendingReview.queuedAt } : null,
        archivePath: this.archivePath(m.id),
        rounds: (m.rounds || []).map((r) => ({
          index: r.index, kind: r.kind, prompt: r.prompt || '', sentAt: r.sentAt || null,
          accepted: !!r.accepted, status: r.status || null, stoppedAt: r.stoppedAt || null,
          finalReply: r.finalReply || '', toolActivity: (r.toolActivity || []).map((a) => ({
            type: a.type, name: a.name || '', arguments: a.arguments || '', text: a.text || '', error: a.error || null
          })),
          error: r.error || null, rawEventsPath: r.rawEventsPath || null
        })),
        notifications: (m.notifications || []).slice(-4).map((n) => ({ at: n.at, type: n.type, status: n.status, text: n.text, error: n.error || null }))
      }))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { updatedAt: nowIso(), plugin: 'dsh-chatgpt-supervisor', missions };
  }

  respondSnapshot(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const body = JSON.stringify(this.snapshotForUi());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') res.end(); else res.end(body);
    } else {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
    }
  }

  async readBody(req, limit = 4 * 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) throw new Error('request body too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async handleHttp(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      return this.respondJson(res, 200, { ok: true, name, version: VERSION, pid: process.pid, port: this.port });
    }
    if (req.method === 'POST' && url.pathname === '/rpc') {
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${this.token}`) return this.respondJson(res, 401, { ok: false, error: 'unauthorized' });
      try {
        const payload = JSON.parse(await this.readBody(req));
        const result = await this.handleTool(payload.tool, payload.args || {}, payload.meta || {}, payload.env || {});
        return this.respondJson(res, 200, { ok: true, result });
      } catch (e) {
        this.log(`RPC error tool=${req.headers['x-tool'] || '?'}: ${e?.stack || e}`);
        return this.respondJson(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }
    this.respondJson(res, 404, { ok: false, error: 'not found' });
  }

  // ---------------------------------------------------------------- thread id
  resolveThreadId(meta, env) {
    const isId = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
    if (isId(env?.CODEX_THREAD_ID)) return env.CODEX_THREAD_ID;
    if (isId(env?.CODEX_SESSION_ID)) return env.CODEX_SESSION_ID;
    const found = [];
    const visit = (obj, depth = 0, keyPath = '') => {
      if (!obj || depth > 5) return;
      if (typeof obj === 'string') { if (isId(obj)) found.push({ key: keyPath, value: obj }); return; }
      if (typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        const kp = keyPath ? `${keyPath}.${k}` : k;
        if (typeof v === 'string' && isId(v) && /thread|session|conversation/i.test(k)) found.push({ key: kp, value: v });
        else if (v && typeof v === 'object') visit(v, depth + 1, kp);
      }
    };
    visit(meta, 0, 'meta');
    if (found.length) {
      const best = found.find(f => /thread/i.test(f.key)) || found[0];
      return best.value;
    }
    if (this.config.latestThreadFallback) {
      try {
        const dbPath = path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex', 'state_5.sqlite');
        if (fs.existsSync(dbPath)) {
          const db = new DatabaseSync(dbPath, { readOnly: true });
          const row = db.prepare("select id from threads where archived = 0 and coalesce(source,'') not like '%subagent%' order by updated_at desc limit 1").get();
          db.close();
          if (row?.id) return row.id;
        }
      } catch (e) { this.log(`latestThreadFallback failed: ${e.message}`); }
    }
    return null;
  }

  // ---------------------------------------------------------------- DSH helpers
  chooseFullPreset() {
    const cat = this.ctx.permissionPresets.catalog();
    const options = cat.options || [];
    const opt = options.find(o => o.value === 'danger-full-access')
      || options.find(o => /full|完全|danger/i.test(`${o.value} ${o.name || ''} ${o.description || ''}`));
    if (!opt) throw new Error(`找不到完全权限预设；可用: ${options.map(o => o.value).join(', ')}`);
    return opt.value;
  }

  async createDshSession(workspace, title) {
    const newId = crypto.randomUUID();
    let created;
    created = await this.ctx.sessionController.create({ cwd: workspace, sessionId: newId });
    const sid = created?.sessionId || newId;
    this.log(`DSH create -> ${short(JSON.stringify(created), 400)}`);
    let session = this.ctx.sessions.get(sid);
    if (!session) {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent(sid);
        this.log(`resolveAgent -> ${short(JSON.stringify(resolved), 300)}`);
      } catch (e) { this.log(`resolveAgent warning: ${e.message}`); }
      session = this.ctx.sessions.get(sid);
    }
    if (!session) throw new Error(`DSH 会话 ${sid} 创建后不可用（没有 live Session）`);
    const preset = this.chooseFullPreset();
    this.ctx.permissionPresets.set(session, preset);
    this.log(`session ${sid} preset set to ${preset}; current=${this.ctx.permissionPresets.current(session)}`);
    try {
      const r = await this.ctx.sessionController.rename({ sessionId: sid, title });
      this.log(`rename -> ${short(JSON.stringify(r), 200)}`);
    } catch (e) { this.log(`rename warning: ${e.message}`); }
    return { sessionId: sid, preset };
  }

  async dshState(sessionId) {
    return await this.ctx.sessionController.state({ sessionId }, AbortSignal.timeout(15000));
  }

  async sendDshPrompt(sessionId, prompt) {
    const requestId = crypto.randomUUID();
    const signal = AbortSignal.timeout(30000);
    const res = await this.ctx.sessionController.prompt({
      requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }]
    }, signal);
    this.log(`prompt admitted session=${sessionId} request=${requestId} -> ${short(JSON.stringify(res), 200)}`);
    return { requestId, res };
  }

  // ---------------------------------------------------------------- state helpers
  getMission(id) {
    const m = this.state.missions[id];
    if (!m) throw new Error(`mission not found: ${id}`);
    return m;
  }

  missionSummary(m) {
    return {
      mission_id: m.id,
      title: m.title,
      status: m.status,
      workspace: m.workspace,
      dsh_session_id: m.dshSessionId,
      chatgpt_thread_id: m.threadId,
      round_count: m.rounds?.length || 0,
      auto_repairs_used: m.autoRepairsUsed || 0,
      auto_repair_limit: m.maxAutoRepairs,
      remaining_auto_repairs: Math.max(0, (m.maxAutoRepairs || 0) - (m.autoRepairsUsed || 0)),
      pending_review_id: m.pendingReview?.id || null,
      last_review: m.lastReview || null,
      last_error: m.lastError || null,
      archive_path: this.archivePath(m.id),
      created_at: m.createdAt,
      updated_at: m.updatedAt
    };
  }

  async ensureCodexDaemon() {
    const exe = this.config.codexExe;
    if (!exe) throw new Error('未配置 codexExe');
    try {
      const r = await execFileP(exe, ['app-server', 'daemon', 'version'], { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      const out = String(r.stdout || '');
      if (/"status"\s*:\s*"running"/.test(out) || /\brunning\b/.test(out)) return out;
    } catch (e) { this.log(`daemon version check: ${short(e.message, 200)}`); }
    this.log('starting Codex shared app-server daemon');
    const r = await execFileP(exe, ['app-server', 'daemon', 'start'], { timeout: 45000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    this.log(`daemon start -> ${short(String(r.stdout || r.stderr || ''), 400)}`);
    return String(r.stdout || '');
  }

  async queueCodexMessage(threadId, text) {
    if (!threadId) throw new Error('缺少 ChatGPT 原线程 threadId');
    await this.ensureCodexDaemon();
    const r = await execFileP(this.config.codexExe, ['queue', '--thread', threadId, '--message', text], {
      timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024
    });
    const out = String(r.stdout || '') + '\n' + String(r.stderr || '');
    const match = out.match(/Queued message\s+(\S+)/i);
    this.log(`queued into ChatGPT thread=${threadId} message=${match?.[1] || '?'} bytes=${Buffer.byteLength(text, 'utf8')}`);
    if (!match) throw new Error(`无法确认 codex queue 结果: ${short(out, 500)}`);
    return { messageId: match[1], output: out.trim() };
  }

  // ---------------------------------------------------------------- archive
  updateArchive(m) {
    const lines = [];
    lines.push(`# ${m.title}`, '');
    lines.push('> 只读实验档案。由 DSH 任务管家自动生成，记录 GPT 发给 DSH 的提示词原文、DSH 执行证据与 GPT 独立验收结论。', '');
    lines.push(`- Mission：\`${m.id}\``);
    lines.push(`- 状态：\`${m.status}\``);
    lines.push(`- 工作目录：\`${m.workspace}\``);
    lines.push(`- DSH 会话：\`${m.dshSessionId}\``);
    lines.push(`- ChatGPT 原线程：\`${m.threadId}\``);
    lines.push(`- 自动返修：${m.autoRepairsUsed || 0} / ${m.maxAutoRepairs}（剩余 ${Math.max(0, m.maxAutoRepairs - (m.autoRepairsUsed || 0))}）`);
    lines.push(`- 创建：${m.createdAt}`);
    lines.push(`- 更新：${nowIso()}`, '');
    lines.push('## 验收标准（发起时记录）', '', m.acceptanceCriteria || '（未记录）', '');
    for (const r of m.rounds || []) {
      const titleKind = r.kind === 'initial' ? '首次任务' : r.kind === 'auto_repair' ? 'GPT 自动返修' : '用户授权续跑';
      lines.push(`## Round ${r.index} · ${titleKind}`, '');
      lines.push(`- 发出：${r.sentAt || '—'} ｜ 受理：${r.accepted ? '是' : '否'} ｜ 状态：${r.status || '—'}`);
      lines.push('', '### GPT → DSH 提示词（原文）', '', '````text', r.prompt ?? '', '````', '');
      if (r.finalReply) {
        lines.push('### DSH 最终回复（自检报告）', '', r.finalReply, '');
      }
      if (r.toolActivity?.length) {
        lines.push('### DSH 工具活动摘要', '');
        for (const a of r.toolActivity.slice(0, 80)) {
          if (a.type === 'call') lines.push(`- 调用 \`${a.name}\`：${String(a.arguments || '').replace(/\s+/g, ' ').slice(0, 240)}`);
          else lines.push(`  - 结果${a.error ? '（错误）' : ''}：${String(a.text || '').replace(/\s+/g, ' ').slice(0, 240)}`);
        }
        if (r.toolActivity.length > 80) lines.push(`- … 其余 ${r.toolActivity.length - 80} 条见原始事件文件`);
        lines.push('');
      }
      if (r.rawEventsPath) lines.push(`- 原始事件：\`${r.rawEventsPath}\``, '');
      if (r.status === 'error' || r.error) lines.push(`- 本轮错误：${r.error || '未知'}`, '');
    }
    if (m.lastReview) {
      lines.push('## GPT 独立验收记录', '');
      lines.push(`- 结论：\`${m.lastReview.verdict}\` ｜ 时间：${m.lastReview.at}`);
      lines.push(`- 验收摘要：${m.lastReview.summary || '—'}`);
      if (m.lastReview.userMessage) lines.push(`- 给用户的话：${m.lastReview.userMessage}`);
      lines.push('');
    }
    if (m.stopReason) lines.push(`## 停止原因`, '', m.stopReason, '');
    try { fs.writeFileSync(this.archivePath(m.id), lines.join('\n'), 'utf8'); }
    catch (e) { this.log(`archive write failed: ${e.message}`); }
  }

  // ---------------------------------------------------------------- watcher + review request
  startWatcher(missionId) {
    const old = this.watchers.get(missionId);
    if (old) { try { old.abort.abort(); } catch {} }
    const abort = new AbortController();
    this.watchers.set(missionId, { abort });
    this.watchMission(missionId, abort.signal).catch((e) => this.log(`watcher crashed ${missionId}: ${e?.stack || e}`));
  }

  async watchMission(missionId, signal) {
    const startedAt = Date.now();
    let sawRunning = false;
    let consecutiveErrors = 0;
    while (!signal.aborted && !this.disposed) {
      const m = this.state.missions[missionId];
      if (!m || m.status !== 'running_dsh') return;
      const round = m.rounds?.[m.rounds.length - 1];
      if (!round) return;
      let st;
      try {
        st = await this.dshState(m.dshSessionId);
        consecutiveErrors = 0;
      } catch (e) {
        consecutiveErrors += 1;
        this.log(`state poll error ${missionId}: ${e.message}`);
        if (consecutiveErrors >= 8) { await this.failMission(m.id, `无法读取 DSH 会话状态: ${e.message}`); return; }
        await sleep(1200);
        continue;
      }
      const cursor = Number(st?.cursor ?? 0);
      const baseline = Number(round.baselineSeq ?? 0);
      if (st?.running === true) sawRunning = true;
      if (cursor > baseline) sawRunning = true;
      if (!sawRunning) {
        if (Date.now() - startedAt > 90000) { await this.failMission(m.id, 'DSH 在 90 秒内没有开始处理新提示词'); return; }
      } else {
        const pending = Array.isArray(st?.pendingInput) ? st.pendingInput : [];
        const queueLen = Array.isArray(st?.queue) ? st.queue.length : 0;
        if (pending.length > 0 || (st?.running !== true && queueLen === 0)) {
          await this.onDshStopped(m.id, round.index, st || {});
          return;
        }
      }
      await sleep(650);
    }
  }

  async readRoundEvents(m, round) {
    const sid = m.dshSessionId;
    let session = this.ctx.sessions.get(sid);
    if (!session) {
      try { await this.ctx.sessionController.resolveAgent(sid); } catch (e) { this.log(`readRoundEvents resolve warning: ${e.message}`); }
      session = this.ctx.sessions.get(sid);
    }
    if (!session) throw new Error('DSH 会话不再是 live Session，无法读取事件');
    let events = [];
    const baseline = Number(round.baselineSeq ?? 0);
    try { events = await session.readEvents(baseline); } catch (e) { this.log(`session.readEvents warning: ${e.message}`); }
    if (!events || !events.length) events = session.snapshotEvents ? session.snapshotEvents() : [];
    return Array.from(events).filter(ev => Number(ev?.seq ?? 0) > baseline);
  }

  buildAcceptancePrompt(m, review, round) {
    const remaining = Math.max(0, m.maxAutoRepairs - (m.autoRepairsUsed || 0));
    const statusText = round.pendingInput?.length ? `DSH 在等待输入（${round.pendingInput.join(', ')}）` : 'DSH 本轮已停下（idle）';
    const toolLines = (round.toolActivity || []).slice(-18).map(a => a.type === 'call'
      ? `• 调用 ${a.name}: ${String(a.arguments || '').replace(/\s+/g, ' ').slice(0, 180)}`
      : `  ↳ ${a.error ? '错误 ' : '结果 '}: ${String(a.text || '').replace(/\s+/g, ' ').slice(0, 190)}`);
    const finalExcerpt = String(round.finalReply || '（未提取到最终回复，请查档案）').slice(0, 3600);
    const criteria = String(m.acceptanceCriteria || '').slice(0, 2200);
    const archive = this.archivePath(m.id);
    let text = [
      '【DSH 自动验收请求 · 系统自动写入，不是用户发言】',
      `mission_id: ${m.id}`,
      `review_id: ${review.id}`,
      `round: ${round.index} ｜ 自动返修已用 ${m.autoRepairsUsed || 0}/${m.maxAutoRepairs}，剩余 ${remaining}`,
      `title: ${m.title}`,
      `workspace: ${m.workspace}`,
      `DSH 会话: ${m.dshSessionId}`,
      `触发: ${statusText}`,
      '',
      '你在本线程是独立验收者。DSH 只负责执行你上一轮的提示词并完成提示词要求的自检；它的自检报告不是最终验收结论。请只读检查原始证据（不要修改工作区），然后依据下面的验收标准独立判断。',
      '',
      '【验收标准（你在发起任务时记录）】',
      criteria,
      '',
      '【DSH 本轮最终自检回复（截断摘录；全文见档案）】',
      finalExcerpt,
      '',
      '【本轮工具活动（摘要）】',
      toolLines.length ? toolLines.join('\n') : '（没有捕获到工具活动）',
      '',
      `【只读实验档案】${archive}`,
      '档案包含 GPT→DSH 提示词原文、每轮完整回复、工具活动摘要和验收记录；同目录 round-<n>.json 是原始事件。你可以用只读方式查看该文件及工作目录中的结果/日志来核实。',
      '',
      '【必须调用 MCP 工具 dsh_submit_review 提交判定】',
      `- pass：验收通过。summary 写独立验收结论与依据；随后在本线程给出完整的最终实验结果和结论。`,
      `- repair：验收未通过但可自动返修。summary 写原因；next_prompt 写发给 DSH 的下一轮完整提示词。${remaining > 0 ? `此次自动返修会消耗 1 轮，当前还剩 ${remaining} 轮。` : '当前自动返修预算已用完：工具会拒绝，请不要继续自动返修，应直接向用户说明情况并询问下一步。'}`,
      `- ask_user：需要用户决定。summary 写判断依据；user_message 写要发给用户的问题、背景与选项（会用于飞书通知）。`,
      `- stop：无法继续或应终止。summary 写原因。`,
      `调用时带上 mission_id="${m.id}"、review_id="${review.id}"。提交后，请继续在本线程用中文向用户给出清晰的验收结果或问题；所有与用户的交流都留在本线程，DSH 只是只读档案。`
    ].join('\n');
    if (Buffer.byteLength(text, 'utf8') > 24000) {
      text = text.slice(0, 12000) + `\n…（自动验收请求文本过长已截断；请只读查看实验档案：${archive}）`;
    }
    return text;
  }

  async onDshStopped(missionId, roundIndex, finalState) {
    const m = this.state.missions[missionId];
    if (!m || m.status !== 'running_dsh') return;
    const round = m.rounds?.[m.rounds.length - 1];
    if (!round || round.index !== roundIndex) return;
    this.log(`DSH stopped mission=${missionId} round=${roundIndex} state=${short(JSON.stringify(finalState), 300)}`);
    try {
      const events = await this.readRoundEvents(m, round);
      const summary = summarizeDshEvents(events);
      const rawPath = path.join(this.archiveDir, `${missionId}-round-${round.index}.events.json`);
      try { writeJsonAtomic(rawPath, events); } catch (e) { this.log(`raw event write failed: ${e.message}`); }
      round.status = 'completed';
      round.stoppedAt = nowIso();
      round.eventCount = events.length;
      round.assistantMessages = summary.assistantMessages;
      round.finalReply = summary.assistantMessages.length ? summary.assistantMessages[summary.assistantMessages.length - 1] : '';
      round.toolActivity = summary.toolActivity;
      round.turnEnds = summary.turnEnds;
      round.pendingInput = Array.isArray(finalState?.pendingInput) ? finalState.pendingInput : [];
      round.rawEventsPath = rawPath;
      m.updatedAt = nowIso();
      m.status = 'review_preparing';
      this.save();
      this.updateArchive(m);
      const review = { id: randomId('rv'), roundIndex: round.index, createdAt: nowIso() };
      m.pendingReview = review;
      const prompt = this.buildAcceptancePrompt(m, review, round);
      let queued;
      try {
        queued = await this.queueCodexMessage(m.threadId, prompt);
      } catch (e) {
        m.pendingReview = null;
        m.status = 'error';
        m.lastError = `无法把验收请求写回 ChatGPT 线程: ${e.message}`;
        round.status = 'review_queue_failed';
        round.error = m.lastError;
        this.save(); this.updateArchive(m);
        await this.notify(m, 'error', `实验《${m.title}》暂停：DSH 已结束本轮，但自动验收请求写回 ChatGPT 原线程失败。\n${short(e.message, 300)}\n请回到 ChatGPT 原线程处理，并检查 Codex 登录/共享 daemon。`);
        return;
      }
      m.status = 'awaiting_gpt_review';
      m.pendingReview = { ...review, queuedAt: nowIso(), queueMessageId: queued.messageId };
      m.updatedAt = nowIso();
      this.save(); this.updateArchive(m);
      this.log(`review queued mission=${missionId} review=${review.id} queueMessage=${queued.messageId}`);
    } catch (e) {
      await this.failMission(m.id, `收集 DSH 证据失败: ${e.message}`);
    }
  }

  async failMission(missionId, message) {
    const m = this.state.missions[missionId];
    if (!m) return;
    const old = this.watchers.get(missionId); if (old) { try { old.abort.abort(); } catch {} this.watchers.delete(missionId); }
    m.status = 'error';
    m.lastError = message;
    m.updatedAt = nowIso();
    const round = m.rounds?.[m.rounds.length - 1];
    if (round && round.status === 'running') { round.status = 'error'; round.error = message; }
    this.save(); this.updateArchive(m);
    this.log(`mission error ${missionId}: ${message}`);
    await this.notify(m, 'error', `实验《${m.title}》暂停：${message}\n请回到 ChatGPT 原线程查看或处理。`);
  }

  // ---------------------------------------------------------------- notifications
  async notify(m, type, text) {
    const rec = { id: randomId('nt'), at: nowIso(), type, missionId: m.id, title: m.title, text, status: 'stored' };
    if (!m.notifications) m.notifications = [];
    const cfg = this.config;
    if (cfg.feishuTargetId) {
      try {
        const args = ['im', '+messages-send', '--as', cfg.feishuAs || 'user'];
        const kind = cfg.feishuTargetType || (cfg.feishuTargetId.startsWith('oc_') ? 'chat' : 'user');
        args.push(kind === 'chat' ? '--chat-id' : '--user-id', cfg.feishuTargetId);
        args.push('--text', text, '--idempotency-key', rec.id.slice(0, 50));
        const r = await execFileP(cfg.larkCli, args, { timeout: 25000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
        const out = String(r.stdout || '');
        let parsed = null; try { parsed = JSON.parse(out); } catch {}
        if (parsed && parsed.ok === false) throw new Error(parsed?.error?.message || short(out, 300));
        rec.status = 'sent'; rec.detail = short(out, 500);
      } catch (e) {
        rec.status = 'failed';
        rec.error = short(e?.stderr || e?.message || String(e), 800);
        this.log(`Feishu notify failed: ${rec.error}`);
      }
    } else if (fs.existsSync(cfg.feishuWebhookFile)) {
      // Personal-edition fallback: a group's custom-bot webhook (no tenant app scopes).
      try {
        const url = fs.readFileSync(cfg.feishuWebhookFile, 'utf8').replace(/^\uFEFF/, '').trim();
        if (!/^https:\/\/open\.(feishu|larksuite)\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+(\?.*)?$/.test(url)) throw new Error('feishu-webhook.txt 不是有效的飞书自定义机器人 Webhook URL');
        const resp = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ msg_type: 'text', content: { text } }),
          signal: AbortSignal.timeout(15000)
        });
        const out = await resp.text();
        let parsed = null; try { parsed = JSON.parse(out); } catch {}
        const code = parsed?.code ?? parsed?.StatusCode;
        if (!resp.ok || (code !== undefined && code !== 0)) throw new Error(`飞书 Webhook 返回错误 (HTTP ${resp.status}): ${short(out, 500)}`);
        rec.status = 'sent'; rec.channel = 'feishu_custom_bot_webhook'; rec.detail = short(out, 400);
      } catch (e) {
        rec.status = 'failed'; rec.channel = 'feishu_custom_bot_webhook';
        rec.error = short(e?.message || String(e), 800);
        this.log(`Feishu webhook notify failed: ${rec.error}`);
      }
    } else {
      rec.status = 'stored_no_target';
      rec.note = '飞书通知目标未配置，也未找到 feishu-webhook.txt；通知保存在 DSH 档案 outbox。';
    }
    m.notifications.push(rec);
    m.updatedAt = nowIso();
    this.save();
    try { fs.appendFileSync(path.join(this.dataDir, 'notifications.jsonl'), JSON.stringify(rec) + '\n', 'utf8'); } catch {}
    this.updateArchive(m);
    return rec;
  }

  // ---------------------------------------------------------------- rounds
  async launchRound(m, kind, prompt) {
    const signal = new AbortController().signal;
    const before = await this.dshState(m.dshSessionId);
    const round = {
      index: (m.rounds?.length || 0) + 1, kind, prompt, sentAt: nowIso(), accepted: false,
      baselineSeq: Number(before?.cursor ?? 0), beforeRunning: before?.running === true, status: 'starting'
    };
    if (!m.rounds) m.rounds = [];
    m.rounds.push(round);
    m.status = 'running_dsh';
    m.lastError = null;
    m.updatedAt = nowIso();
    this.save();
    try {
      const result = await this.sendDshPrompt(m.dshSessionId, prompt);
      round.requestId = result.requestId;
      round.accepted = true;
      round.acceptedAt = nowIso();
      round.status = 'running';
      m.updatedAt = nowIso();
      this.save(); this.updateArchive(m);
      this.startWatcher(m.id);
      return { ok: true, round: round.index };
    } catch (e) {
      round.status = 'error';
      round.error = `发送 DSH 提示词失败: ${e.message}`;
      m.status = 'error';
      m.lastError = round.error;
      m.updatedAt = nowIso();
      this.save(); this.updateArchive(m);
      return { ok: false, error: round.error };
    }
  }

  async startMission(args, meta, env) {
    const mWorkspace = String(args.workspace || '').trim();
    const title = String(args.title || '').trim();
    const prompt = String(args.prompt || '');
    const criteria = String(args.acceptance_criteria || '').trim();
    if (!mWorkspace || !path.isAbsolute(mWorkspace)) throw new Error('workspace 必须是绝对路径');
    let stat;
    try { stat = fs.statSync(mWorkspace); } catch { throw new Error(`workspace 不存在: ${mWorkspace}`); }
    if (!stat.isDirectory()) throw new Error('workspace 不是目录');
    if (!title || !prompt.trim() || !criteria) throw new Error('title、prompt、acceptance_criteria 都不能为空');
    if (prompt.length > 200000) throw new Error('prompt 过长（上限 200000 字符）');
    const threadId = this.resolveThreadId(meta, env);
    this.log(`start_mission called thread=${threadId || 'UNRESOLVED'} meta=${short(JSON.stringify(meta), 1200)} env=${short(JSON.stringify(env), 500)}`);
    if (!threadId) throw new Error('无法识别当前 ChatGPT 原线程 ID（MCP 调用元数据中没有线程标识）。任务未创建；请检查 dsh-chatgpt-supervisor MCP 是否由 ChatGPT 桌面端 Codex 线程启动。');
    let limit = this.config.maxAutoRepairs;
    if (args.max_auto_repairs !== undefined) {
      const requested = Number(args.max_auto_repairs);
      if (!Number.isInteger(requested) || requested < 0) throw new Error('max_auto_repairs 必须是非负整数');
      limit = Math.min(requested, this.config.maxAutoRepairs);
    }
    const id = randomId('mis');
    const created = await this.createDshSession(mWorkspace, title);
    const mission = {
      id, title, workspace: mWorkspace, threadId, acceptanceCriteria: criteria,
      dshSessionId: created.sessionId, fullPermissionPreset: created.preset,
      status: 'created', createdAt: nowIso(), updatedAt: nowIso(),
      autoRepairsUsed: 0, maxAutoRepairs: limit, rounds: [], lastReview: null,
      pendingReview: null, lastError: null, notifications: []
    };
    this.state.missions[id] = mission;
    this.save();
    const launch = await this.launchRound(mission, 'initial', prompt);
    if (!launch.ok) throw new Error(launch.error || '发送首轮提示词失败');
    this.log(`mission started id=${id} dsh=${created.sessionId} thread=${threadId} preset=${created.preset}`);
    return { accepted: true, ...this.missionSummary(mission) };
  }

  async submitReview(args) {
    const m = this.getMission(String(args.mission_id || ''));
    const reviewId = String(args.review_id || '');
    const verdict = String(args.verdict || '');
    const summary = String(args.summary || '').trim();
    if (!summary) throw new Error('summary 不能为空');
    if (!m.pendingReview || m.pendingReview.id !== reviewId) {
      return { accepted: false, reason: 'review_mismatch', status: m.status, instruction: 'review_id 与当前等待中的验收请求不一致。请使用最新自动验收请求里的 review_id；若任务已推进，不要重复提交旧判定。' };
    }
    if (m.status !== 'awaiting_gpt_review') {
      return { accepted: false, reason: 'not_awaiting_review', status: m.status, instruction: '当前任务不在等待验收状态，判定未生效。' };
    }
    if (!['pass', 'repair', 'ask_user', 'stop'].includes(verdict)) throw new Error('verdict 必须是 pass/repair/ask_user/stop');
    const at = nowIso();
    const round = m.rounds?.[m.rounds.length - 1];
    const remaining = Math.max(0, m.maxAutoRepairs - (m.autoRepairsUsed || 0));
    if (verdict === 'repair') {
      const nextPrompt = String(args.next_prompt || '').trim();
      if (!nextPrompt) throw new Error('verdict=repair 时 next_prompt 必填');
      if ((m.autoRepairsUsed || 0) >= m.maxAutoRepairs) {
        // Do not decide for GPT whether the user must be involved. The mechanical
        // budget only rejects auto-repair; the same review stays pending so GPT
        // can explicitly choose ask_user, stop, or (only if truly justified) pass.
        m.lastBudgetRejectionAt = at;
        m.lastBudgetRejectedSummary = summary;
        m.updatedAt = at;
        this.save(); this.updateArchive(m);
        return {
          accepted: false, reason: 'auto_repair_budget_exhausted', status: m.status,
          auto_repairs_used: m.autoRepairsUsed, auto_repair_limit: m.maxAutoRepairs, remaining_auto_repairs: 0,
          instruction: '自动返修预算已用完，管家没有把 next_prompt 发给 DSH。请不要再次用 repair。是否要找用户由你决定：若需要用户决定，立即用同一个 review_id 调用 dsh_submit_review(verdict="ask_user", summary="...", user_message="...")，然后在本线程向用户说明当前验收未通过的原因、已完成工作、证据与可选下一步；若无需用户且任务应结束，用 verdict="stop"；只有确实满足全部验收标准时才可用 pass。若用户随后给出新的继续指示，用 dsh_send_prompt 续跑。'
        };
      }
      m.pendingReview = null;
      m.lastReview = { verdict: 'repair', summary, at, nextPrompt: nextPrompt.slice(0, 20000) };
      m.autoRepairsUsed = (m.autoRepairsUsed || 0) + 1;
      m.updatedAt = at;
      this.save(); this.updateArchive(m);
      const launch = await this.launchRound(m, 'auto_repair', nextPrompt);
      if (!launch.ok) {
        m.autoRepairsUsed = Math.max(0, m.autoRepairsUsed - 1);
        m.lastReview = { verdict: 'repair_launch_failed', summary, at, error: launch.error };
        this.save(); this.updateArchive(m);
        return { accepted: false, reason: 'dsh_prompt_failed', error: launch.error, status: m.status, instruction: '返修提示词未能送入 DSH。请在本线程向用户说明故障，不要假装已经安排返修。' };
      }
      return {
        accepted: true, status: 'running_dsh', verdict: 'repair', round: launch.round,
        auto_repairs_used: m.autoRepairsUsed, auto_repair_limit: m.maxAutoRepairs, remaining_auto_repairs: Math.max(0, m.maxAutoRepairs - m.autoRepairsUsed),
        instruction: '返修提示词已送入原 DSH 会话并在后台执行。请在本线程向用户说明验收未通过的原因、已安排的返修以及还会自动验收；DSH 停下后会再次自动写入验收请求。'
      };
    }
    m.pendingReview = null;
    if (verdict === 'pass') {
      m.status = 'completed';
      m.completedAt = at;
      m.lastReview = { verdict: 'pass', summary, at, roundIndex: round?.index };
    } else if (verdict === 'ask_user') {
      const userMessage = String(args.user_message || '').trim();
      if (!userMessage) throw new Error('verdict=ask_user 时 user_message 必填');
      m.status = 'awaiting_user';
      m.lastReview = { verdict: 'ask_user', summary, at, userMessage, roundIndex: round?.index };
    } else if (verdict === 'stop') {
      m.status = 'stopped';
      m.stopReason = summary;
      m.lastReview = { verdict: 'stop', summary, at, roundIndex: round?.index };
    }
    m.updatedAt = at;
    this.save(); this.updateArchive(m);
    this.log(`review ${verdict} mission=${m.id} round=${round?.index}`);
    if (verdict === 'pass') {
      await this.notify(m, 'completed', `【GPT × DSH】实验《${m.title}》已完成：GPT 独立验收通过。\n请回到 ChatGPT 原线程查看最终实验结果与报告。\nDSH 只读实验档案：${this.archivePath(m.id)}`);
    } else if (verdict === 'ask_user') {
      await this.notify(m, 'needs_user', `【GPT × DSH】GPT 需要你决定：《${m.title}》\n${m.lastReview.userMessage}\n请回到 ChatGPT 原线程回复 GPT。\nDSH 只读实验档案：${this.archivePath(m.id)}`);
    }
    return {
      accepted: true, status: m.status, verdict, ...this.missionSummary(m),
      instruction: verdict === 'pass'
        ? '判定已记录。请立即在本线程给用户最终实验报告：结论、关键结果/指标、证据位置、局限或未解决项。'
        : verdict === 'ask_user'
          ? '判定已记录，DSH 通知通道会尝试把 user_message 推送给用户。请在本线程清楚写出你的问题、背景和选项，并等待用户在 ChatGPT 原线程回复。'
          : '任务已标记为停止。请在本线程向用户简要说明停止原因与现状。'
    };
  }

  async sendPromptFromUser(args) {
    const m = this.getMission(String(args.mission_id || ''));
    const prompt = String(args.prompt || '').trim();
    if (!prompt) throw new Error('prompt 不能为空');
    if (!['awaiting_user', 'stopped'].includes(m.status)) {
      return { accepted: false, reason: 'not_paused', status: m.status, instruction: '只有停在等待用户或已停止的任务可以这样续跑；如果任务正在运行，请等自动验收；如果已在等待验收，请使用 dsh_submit_review。' };
    }
    m.lastReview = m.lastReview ? { ...m.lastReview, userAuthorizedFollowupAt: nowIso() } : m.lastReview;
    const launch = await this.launchRound(m, 'user_followup', prompt);
    if (!launch.ok) return { accepted: false, reason: 'dsh_prompt_failed', error: launch.error, status: m.status };
    this.log(`user-authorized follow-up sent mission=${m.id} round=${launch.round}`);
    return { accepted: true, status: 'running_dsh', round: launch.round, ...this.missionSummary(m), instruction: '已将用户授权的下一轮提示词发到原 DSH 会话。DSH 停下后会自动写入新的验收请求；请在本线程告诉用户已经继续。' };
  }

  async stopMission(args) {
    const m = this.getMission(String(args.mission_id || ''));
    const reason = String(args.reason || 'stopped by GPT');
    if (m.status === 'completed' || m.status === 'stopped') {
      return { accepted: true, status: m.status, instruction: '任务本来就不在运行。' };
    }
    const w = this.watchers.get(m.id); if (w) { try { w.abort.abort(); } catch {} this.watchers.delete(m.id); }
    if (m.status === 'running_dsh') {
      try { await this.ctx.sessionController.cancel({ sessionId: m.dshSessionId }); } catch (e) { this.log(`cancel warning: ${e.message}`); }
    }
    m.status = 'stopped';
    m.stopReason = reason;
    m.pendingReview = null;
    m.updatedAt = nowIso();
    const round = m.rounds?.[m.rounds.length - 1];
    if (round && round.status === 'running') { round.status = 'stopped'; round.error = reason; }
    this.save(); this.updateArchive(m);
    this.log(`stopped mission=${m.id}: ${reason}`);
    return { accepted: true, status: 'stopped', ...this.missionSummary(m), instruction: '任务已停止，不会再自动写入验收请求。请在本线程告知用户。' };
  }

  async handleTool(tool, args, meta, env) {
    switch (tool) {
      case 'dsh_ping': {
        const threadId = this.resolveThreadId(meta, env);
        return { ok: true, name, version: VERSION, dataDir: this.dataDir, threadId: threadId || null, mcp: 'connected', codexExe: fs.existsSync(this.config.codexExe) ? 'found' : 'missing', missionCount: Object.keys(this.state.missions).length };
      }
      case 'dsh_start_mission': return await this.startMission(args, meta, env);
      case 'dsh_get_status': {
        const m = this.getMission(String(args.mission_id || ''));
        return this.missionSummary(m);
      }
      case 'dsh_submit_review': return await this.submitReview(args);
      case 'dsh_send_prompt': return await this.sendPromptFromUser(args);
      case 'dsh_stop_mission': return await this.stopMission(args);
      case 'dsh_test_notification': {
        // Local-only diagnostic (not exposed in mcp-server.mjs tools/list).
        const m = this.getMission(String(args.mission_id || ''));
        const text = String(args.text || '【GPT × DSH】飞书通知通道测试：这条消息由 DSH 任务管家发出。');
        return await this.notify(m, 'test', text);
      }
      default: throw new Error(`unknown tool: ${tool}`);
    }
  }
}
