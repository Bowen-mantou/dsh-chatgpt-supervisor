#!/usr/bin/env node
// Minimal local stdio MCP server for the DSH ChatGPT supervisor.
// It only forwards tool calls to the loopback endpoint published by the DSH Host plugin.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';

const VERSION = '0.1.0';
const NAME = 'dsh-chatgpt-supervisor';

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}
const DATA_DIR = argValue('--data-dir') || process.env.DSH_SUPERVISOR_DATA_DIR
  || path.join(os.homedir(), '.dsh-chatgpt-supervisor');

function logLine(obj) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'mcp-calls.jsonl'), JSON.stringify(obj) + '\n', 'utf8');
  } catch { /* diagnostics must never break MCP */ }
}

const tools = [
  {
    name: 'dsh_start_mission',
    description: '在 DSH 中启动一个由当前 ChatGPT 线程监督的实验任务：新建完全权限的 DSH 会话并在后台发送首轮提示词。DSH 只负责执行和自检；当它停下后，任务管家会自动把一条“验收请求”写回当前原线程，由你独立验收。只能由用户明确要求启动实验任务时调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: '本机已存在的绝对目录路径，作为 DSH 工作目录。' },
        title: { type: 'string', minLength: 1, maxLength: 120, description: '给用户看的实验/任务标题。' },
        prompt: { type: 'string', minLength: 1, description: '你发给 DSH 的首轮提示词全文（原样归档，请自包含、可执行）。' },
        acceptance_criteria: { type: 'string', minLength: 1, description: '你独立验收时使用的标准：必须交付什么、如何判定通过。' },
        max_auto_repairs: { type: 'integer', minimum: 0, maximum: 3, description: '可选。最多自动返修轮数，默认 3，且不得超过插件配置上限。' }
      },
      required: ['workspace', 'title', 'prompt', 'acceptance_criteria']
    }
  },
  {
    name: 'dsh_submit_review',
    description: '对一条 DSH 自动验收请求提交你的独立验收判定。检测到 DSH 停下后，验收请求会自动出现在本线程；请先只读检查证据，再调用本工具。verdict=pass 表示验收通过；repair 表示可自动返修并附上发给 DSH 的下一轮完整提示词（受最多自动返修轮数限制）；ask_user 表示需要用户决定，请同时给出要发给用户的话；stop 表示停止任务。提交后请继续在本线程向用户写清楚验收报告或问题。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mission_id: { type: 'string' },
        review_id: { type: 'string', description: '自动验收请求中给出的 review_id。' },
        verdict: { type: 'string', enum: ['pass', 'repair', 'ask_user', 'stop'] },
        summary: { type: 'string', minLength: 1, description: '独立验收结论与关键依据，会写入 DSH 只读档案。' },
        next_prompt: { type: 'string', description: 'verdict=repair 时必填：发给 DSH 的下一轮完整提示词。' },
        user_message: { type: 'string', description: 'verdict=ask_user 时必填：要发给用户的简明说明/选项，将用于飞书通知。' }
      },
      required: ['mission_id', 'review_id', 'verdict', 'summary']
    }
  },
  {
    name: 'dsh_send_prompt',
    description: '仅当用户在本 ChatGPT 线程里给出新的指示、要求继续或调整一个当前停在等待用户状态的 DSH 任务时调用：把新的完整提示词发送到该任务原来的 DSH 会话，开始下一阶段执行。用户授权的续跑不消耗自动返修轮数。不要在 DSH 正在执行时重复调用。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        mission_id: { type: 'string' },
        prompt: { type: 'string', minLength: 1, description: '发给 DSH 的完整新提示词。' }
      },
      required: ['mission_id', 'prompt']
    }
  },
  {
    name: 'dsh_get_status',
    description: '读取一个 DSH 实验任务的当前状态、轮次、自动返修额度、最近一次验收结论和档案路径；只读，不改变任务。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { mission_id: { type: 'string' } },
      required: ['mission_id']
    }
  },
  {
    name: 'dsh_stop_mission',
    description: '停止一个 DSH 实验任务：若 DSH 正在运行则请求取消当前回合，并把任务标记为 stopped。只在用户要求停止或你判定无法继续时调用。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { mission_id: { type: 'string' }, reason: { type: 'string' } },
      required: ['mission_id']
    }
  },
  {
    name: 'dsh_ping',
    description: '检查 DSH 任务管家连通性并返回当前是否识别到本 ChatGPT 线程。只读诊断工具。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} }
  }
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function callHost(name, args, meta) {
  const discPath = path.join(DATA_DIR, 'bridge.json');
  let disc;
  try { disc = JSON.parse(fs.readFileSync(discPath, 'utf8')); }
  catch { throw new Error('DSH 任务管家尚未运行或未发布 bridge.json。请确认 DSH 桌面端已启动并启用了 dsh-chatgpt-supervisor 插件。'); }
  const url = `http://127.0.0.1:${disc.port}/rpc`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${disc.token}` },
      body: JSON.stringify({
        tool: name, args: args || {}, meta: meta || {},
        env: {
          CODEX_THREAD_ID: process.env.CODEX_THREAD_ID || null,
          CODEX_SESSION_ID: process.env.CODEX_SESSION_ID || null,
          CODEX_HOME: process.env.CODEX_HOME || null
        }
      }),
      signal: AbortSignal.timeout(30000)
    });
  } catch (e) {
    throw new Error(`无法连接本机 DSH 任务管家 (${url}): ${e?.message || e}`);
  }
  let body;
  try { body = await res.json(); } catch { throw new Error(`DSH 任务管家返回了非 JSON 响应 (HTTP ${res.status})`); }
  if (!res.ok || !body.ok) throw new Error(body?.error || `DSH 任务管家调用失败 (HTTP ${res.status})`);
  return body.result;
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (!method) return;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: NAME, version: VERSION },
      instructions: '本 MCP 只负责连接 DSH 任务管家。所有与用户的对话都在当前 ChatGPT 原线程进行；DSH 只做执行、自检与只读档案。'
    }});
  } else if (method === 'notifications/initialized' || method === 'initialized') {
    // notification, no response
  } else if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } });
  } else if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const meta = params?._meta || {};
    logLine({ at: new Date().toISOString(), method, name, argsKeys: Object.keys(args), meta, envThread: process.env.CODEX_THREAD_ID || null, envSession: process.env.CODEX_SESSION_ID || null });
    try {
      if (!tools.some(t => t.name === name)) throw new Error(`未知工具: ${name}`);
      const result = await callHost(name, args, meta);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false } });
    } catch (e) {
      const message = e?.message || String(e);
      logLine({ at: new Date().toISOString(), error: message, name });
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], structuredContent: { ok: false, error: message }, isError: true } });
    }
  } else if (method === 'resources/list') {
    send({ jsonrpc: '2.0', id, result: { resources: [] } });
  } else if (method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, result: { prompts: [] } });
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    Promise.resolve(handle(msg)).catch((e) => {
      if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e?.message || String(e) } });
    });
  }
});
process.stdin.on('end', () => { setTimeout(() => process.exit(0), 50); });
