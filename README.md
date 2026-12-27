# dsh-chatgpt-supervisor

**Let GPT supervise long-running local experiments in DeepSeek Harness (DSH) from its original ChatGPT desktop thread.**

`dsh-chatgpt-supervisor` is a DSH Desktop plugin plus a small local MCP launcher. GPT plans and gives instructions in a ChatGPT **Codex / Work** thread; DSH actually executes them; when DSH stops, the plugin wakes GPT in the **same** thread to inspect raw evidence, accept the work, request a repair, or ask you to decide. DSH keeps a read-only, per-round archive of every prompt and result for later review.

> Status: **v0.1.0, early release.** Developed and verified on Windows 11 with DSH Desktop 0.3.0-rc.2, ChatGPT desktop 0.180.0-alpha.5.1, and Codex CLI 0.160.0. See [Limitations](#limitations).

## What it does

- **One human conversation.** You talk to GPT only in the original ChatGPT desktop thread. There is no second chat box to babysit.
- **Real local execution.** GPT starts a native DSH session with the selected working directory and the full-access permission preset. DSH runs its normal multi-step agent loop and self-checks what the prompt asked for.
- **Independent GPT acceptance.** When DSH stops, the plugin queues an automatic review request into that same ChatGPT thread. GPT reads the archive, raw events and output files with read-only checks, then decides: `pass`, `repair`, `ask_user` or `stop`.
- **Bounded automatic repair.** `repair` sends GPT's next prompt back to the same DSH session. Automatic repairs are capped (default 3; configurable from 0 to 3). When the cap is reached the plugin refuses another automatic repair; GPT decides whether to ask you or stop.
- **Human-in-the-loop handoff.** `ask_user` marks the task as waiting; GPT asks you in the original thread and the plugin sends a one-way Feishu notification. After you reply in ChatGPT, GPT can send a user-authorized follow-up to the same DSH session. That follow-up does not consume automatic-repair budget.
- **Read-only experiment archive.** A sidebar page in DSH shows every round: verbatim GPT→DSH prompt, DSH's final self-check reply, tool-activity summary and GPT's acceptance record. It is for reviewing execution and learning how GPT writes prompts — not for chatting with GPT.
- **Local-only bridge.** The MCP launcher talks to the DSH Host plugin over an authenticated loopback port. No cookies, passwords or GPT login tokens are read by the plugin. Model calls for acceptance use the official Codex CLI's existing ChatGPT sign-in.

## Demo

[![Watch the GPT × DSH demo: one sentence, a small game](demo/poster.jpg)](demo/deep-sea-flip-demo.mp4)

▶ **[观看 / 下载完整演示视频：GPT × DSH · 深海翻翻乐（59 秒，1080p，含中文配音）](demo/deep-sea-flip-demo.mp4)**

这段真实工作流演示中，用户只说了一句“做个小游戏”：GPT 把需求写成可验证的规则并交给 DSH；DSH 新建会话、开发并自测一个离线 HTML 翻牌游戏；GPT 回到原线程，根据代码、执行日志、截图和测试记录独立验收（首轮通过，自动返修 0 次）；随后飞书机器人收到验收通知。视频用“验收通过”的案例展示正常路径；可自动返修、用户授权续跑和只读档案的细节见下文。

> 视频仅展示运行过程；示例小游戏的 HTML 源码不包含在本仓库中。

## Requirements

- **DSH Desktop 0.3.0-rc.2** (Windows; other OSes/unversions untested). DSH plugin APIs are moving quickly; pin the version you validated if possible.
- **ChatGPT desktop app with local Codex / Work threads** and a signed-in ChatGPT account. The assistant thread must be a local Codex thread, **not** an ordinary cloud ChatGPT Chat thread.
- **Codex CLI** (tested 0.160.0) using the same account and the shared local app-server daemon (`codex app-server daemon start`). The automatic wake-up path uses `codex queue --thread <thread-id>`.
- **Node.js 24+** for the MCP launcher and Host plugin (uses built-in `fetch`, `node:sqlite`, Web Crypto). DSH Desktop bundles a suitable runtime.
- DSH Desktop, ChatGPT/Codex and the computer must stay running while a mission is active, and network access to OpenAI is required.

## Install

1. **Get the source** and place it somewhere stable, for example `C:\opt\dsh-chatgpt-supervisor`.
2. **Edit `cordis.patch.yml`** for your machine. At minimum set `codexExe` to the actual native Codex CLI executable and, if you do not want the default, `dataDir` to an absolute folder:

   ```yaml
   - insert:
       - id: dsh-chatgpt-supervisor
         name: 'dsh-chatgpt-supervisor'
         config:
           dataDir: 'C:\Users\<you>\.dsh-chatgpt-supervisor'
           codexExe: 'C:\Users\<you>\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
           maxAutoRepairs: 3
           feishuAs: 'bot'
   ```

   `codexExe` can instead come from the `CODEX_EXE` environment variable. `dataDir` can come from `DSH_SUPERVISOR_DATA_DIR`; its default is `~/.dsh-chatgpt-supervisor`.
3. **Install the bundle into your DSH profile** using DSH's Plugins page (install/add a local plugin directory) or the plugin-manager tool with this folder as its absolute target. DSH links the checkout and applies `cordis.patch.yml`. After enabling, a **“实验档案” / Experiment archive** item appears in the DSH sidebar.
4. **Register the MCP launcher in ChatGPT/Codex.** Add this to `~/.codex/config.toml` (use a TOML literal single-quoted path; `~` is not expanded):

   ```toml
   [mcp_servers.dsh_supervisor]
   command = 'C:\Program Files\nodejs\node.exe'
   args = ['C:\opt\dsh-chatgpt-supervisor\mcp-server.mjs', '--data-dir', 'C:\Users\<you>\.dsh-chatgpt-supervisor']
   startup_timeout_sec = 20
   env_vars = ["CODEX_THREAD_ID", "CODEX_SESSION_ID"]
   ```

   Use the **same data directory** here and in `cordis.patch.yml`. The MCP launcher reads `<dataDir>/bridge.json` (written by the running DSH plugin) on every call, so both processes must agree on the path.
5. **Restart the ChatGPT desktop app** (or at least start a fresh Codex / Work thread) so it loads the new MCP server. Start or restart DSH Desktop so the Host plugin is active. Check `GET http://127.0.0.1:<port>/health` from `<dataDir>/bridge.json` if needed.
6. **Verify the bridge:** in a new Codex / Work thread ask GPT to call `dsh_ping`; then point it at the [GPT usage guide](docs/GPT_GUIDE.md).

There are no npm dependencies and no build step. Syntax check:

```sh
node --check index.js && node --check client.js && node --check mcp-server.mjs
```

## Use

1. Open a **new** ChatGPT desktop Codex / Work thread and agree on the plan and acceptance criteria with GPT.
2. Give GPT the [usage guide](docs/GPT_GUIDE.md), or simply tell it:
   > Use `dsh_start_mission` to hand this task to DSH. Execute with DSH, then independently verify the result.
3. GPT calls `dsh_start_mission` with an absolute, existing `workspace`, a `title`, a self-contained `prompt`, `acceptance_criteria`, and optionally `max_auto_repairs` (0–3, default 3). The plugin creates a full-permission DSH session and starts the prompt.
4. While DSH runs you can inspect it in DSH, or click **实验档案** for the read-only record.
5. When DSH stops, a new message beginning `【DSH 自动验收请求 · 系统自动写入，不是用户发言】` appears automatically in the original ChatGPT thread. GPT reads the archive/evidence, then calls `dsh_submit_review`:

   | verdict | Plugin action | What GPT does next in the thread |
   |---|---|---|
   | `pass` | marks mission `completed`; sends a one-way Feishu completion notice if configured | writes the final experiment report |
   | `repair` + `next_prompt` | sends the prompt to the same DSH session; increments automatic repairs | explains what failed and that a repair is running; waits for the next automatic review request |
   | `ask_user` + `user_message` | marks mission `awaiting_user`; sends a one-way Feishu notice | asks you a concrete question and waits for your reply in the original thread |
   | `stop` | marks mission `stopped` | briefly explains why |

6. Reply to GPT **in the original ChatGPT thread**. After `ask_user`, GPT can call `dsh_send_prompt` to send your authorized next instruction to the same DSH session; this starts a normal new round and does not consume automatic-repair budget. If you ask to stop, GPT calls `dsh_stop_mission`.

### MCP tools at a glance

The MCP server is registered under the `dsh_supervisor` namespace; Codex prefixes tools as `mcp__dsh_supervisor__<name>`.

| Tool | Purpose |
|---|---|
| `dsh_start_mission` | start a supervised DSH mission (`workspace`, `title`, `prompt`, `acceptance_criteria`, optional `max_auto_repairs`) |
| `dsh_submit_review` | submit GPT's independent verdict (`mission_id`, `review_id`, `verdict`, `summary`, plus `next_prompt` or `user_message`) |
| `dsh_send_prompt` | user-authorized follow-up to the same DSH session while mission is `awaiting_user` or `stopped` |
| `dsh_get_status` | read-only status/round/budget/archive summary |
| `dsh_stop_mission` | cancel the active DSH turn and mark the mission stopped |
| `dsh_ping` | loopback/MCP connectivity check |

Full parameter semantics and rules for GPT live in [docs/GPT_GUIDE.md](docs/GPT_GUIDE.md).

## Feishu notifications (optional)

When GPT submits `pass` or `ask_user`, the plugin writes a notification record to `<dataDir>/notifications.jsonl` and attempts one-way delivery. Feishu is never connected to GPT; its message tells you to reply in the ChatGPT thread.

Two delivery adapters exist:

1. **Group custom-bot webhook (recommended for Feishu personal edition).** Create a group custom bot, copy its Webhook URL, and save it as the only line in `<dataDir>/feishu-webhook.txt`. Create the file as a secret (UTF-8, no BOM is fine; the plugin strips a BOM). The plugin POSTs a text message to it. If the bot requires a keyword, use `DSH` in both the prompt and every notice; signature verification is not implemented. On Feishu personal edition, in-app bot APIs through a tenant app may return policy error `21001` — that is why this webhook path exists.
2. **Feishu/Lark app bot** via `lark-cli`: requires a working app-bot identity, `larkCli` path, `feishuTargetId` (`ou_...` or `oc_...`), optional `feishuTargetType`, and `feishuAs`. This adapter is included for compatible enterprise setups but was not end-to-end verified in the original testing environment.

Never commit `feishu-webhook.txt`, `notifications.jsonl`, `state.json`, `bridge.json`, `supervisor.log`, or `archive/`. They may contain prompts, outputs, IDs, tokens or personal data. Without a configured channel, notifications remain in the outbox with status `stored_no_target`; a failed delivery is recorded as `failed`.

## Data, privacy and security

- **Local-only by design.** The Host plugin binds an HTTP RPC only to `127.0.0.1` with a random per-run bearer token in `<dataDir>/bridge.json`; the UI snapshot route uses DSH's normal authenticated same-origin web session. There is no telemetry or remote server run by this project.
- **What is stored locally.** `<dataDir>` contains mission state, GPT→DSH prompts, DSH replies/tool summaries, raw per-round events, GPT review summaries, archive Markdown, logs and notification records. It is the archive you opened in DSH. Protect and clean it like any experiment log. The `.gitignore` excludes all of it.
- **Full permissions.** Bridge-created DSH sessions use the `danger-full-access` permission preset with approvals set to `never`. The plugin does not change existing DSH sessions or global defaults, but an autonomous GPT can still direct DSH to do anything DSH can do in those sessions. Use disposable workspaces or sandboxed machines for risky work. Stop the mission or disable the plugin to disconnect.
- **No OpenAI credentials handled by the plugin.** Automatic write-back uses the local Codex CLI's existing sign-in and shared app-server daemon. Inspect `codex queue --help` and your Codex configuration before running automation.
- **Feishu webhook is a secret.** Anyone with the URL can post to that group. Keep `feishu-webhook.txt` out of chats, screenshots, issues, and git history. Redact tokens, thread IDs, workspace paths and archive content before sharing bug reports.

## Architecture

```text
ChatGPT desktop Codex / Work thread (only human conversation)
        │  MCP tools
        ▼
mcp-server.mjs (stdio launcher) ──HTTP 127.0.0.1 + bearer token──► DSH Host plugin (index.js)
                                                                   ├─ DSH sessionController: create / prompt / state / events
                                                                   ├─ state.json + archive/*.md + *.events.json
                                                                   ├─ codex queue --thread <same thread>  →  new review turn
                                                                   └─ Feishu webhook / lark-cli notice (one-way)
DSH sidebar “实验档案” ◄── authenticated snapshot route ── client.js
```

- `index.js` — Host plugin: durable mission state machine, DSH session driver and watcher, evidence extraction, review requests, budget enforcement, archive rendering, notification adapters, loopback RPC for the MCP launcher.
- `mcp-server.mjs` — dependency-free stdio MCP server (newline-delimited JSON-RPC) exposing six tools; forwards calls to the Host RPC and forwards Codex thread metadata.
- `client.js` — DSH Web Client slot contribution: sidebar icon + read-only archive page (`main` + `sidebar.panellist` slots, polling snapshot every 2.5 s). No private client packages, JSX or build step.
- `docs/DETAIL.md` — plugin detail page shown by DSH Plugin Manager / Settings.
- `docs/GPT_GUIDE.md` — operational instructions for GPT.

The mission state machine is `running_dsh → review_preparing → awaiting_gpt_review → completed | awaiting_user | stopped | error`. `repair` returns to `running_dsh`; `dsh_send_prompt` starts a `user_followup` round from `awaiting_user`/`stopped`. The archive is regenerated from durable state after each transition.

## Limitations

- **Write-back is not a documented MCP feature.** It relies on official Codex CLI behavior observed on the tested versions: `codex queue --thread <thread-id> --message <text>` delivered a user message to the visible original desktop thread and started a GPT turn via the shared app-server daemon. A separate stdio `app-server` process cannot attach to a desktop-owned live thread. Codex/desktop upgrades may change this; the mission fails visibly with an error rather than silently writing to another thread.
- Only **local Codex / Work threads** are supported. Ordinary cloud ChatGPT Chat threads cannot be written to by this plugin.
- The plugin was tested on **Windows 11**. Paths, `codexExe` discovery and process handling have not been validated on macOS/Linux; contributions are welcome.
- **Feishu app-bot mode is unverified** end-to-end; group custom-bot Webhook delivery was verified. Personal-edition in-app bots may be blocked by Feishu policy.
- Acceptance is **instructed to be read-only**, not enforced by an OS sandbox separate from the ChatGPT thread's own permissions. Use a ChatGPT thread with suitable permissions and review the archive.
- Interface strings/archive UI are Chinese-first. English locale metadata exists; other languages may be incomplete.
- At most 3 automatic repairs per mission is a hard-coded schema/manual cap; change the limit in the tool schema, Host config and docs together if you need more.

## License

[MIT](LICENSE) © dsh-chatgpt-supervisor contributors.
