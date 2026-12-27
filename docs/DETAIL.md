# GPT × DSH 实验监督

这是一个面向 **ChatGPT 桌面端 Codex / Work 本地线程 + DeepSeek Harness (DSH) Desktop** 的本地桥接插件。GPT 在原线程里下发提示词；DSH 在后台多轮执行并自检；DSH 停下后，插件把自动验收请求写回原 ChatGPT 线程，由 GPT 只读检查证据并独立验收。

## 角色

- **ChatGPT 原线程**：唯一的人机对话、决定与汇报入口。
- **DSH 工作会话**：只负责按 GPT 的提示词执行和自检；使用该任务指定工作目录和完全权限档，不改已有会话或全局默认。
- **DSH 任务管家（本插件）**：保存持久化任务状态、驱动 DSH 会话、等待完成、收集证据、通过 Codex CLI 将验收请求排队到原线程、执行自动返修轮次上限、维护只读实验档案、发送飞书单向通知。
- **GPT**：独立验收并决定 `pass / repair / ask_user / stop`；是否需要用户决定由 GPT 自己判断。

## 工作流

1. GPT 调用 `dsh_start_mission`（`workspace`、`title`、`prompt`、`acceptance_criteria`、可选 `max_auto_repairs` 0–3，默认 3）。
2. 插件创建完全权限的 DSH 会话并发送首轮提示词；DSH 在后台执行多轮工具调用和自检。
3. DSH 停下后，插件生成 `review_id`，把带“**【DSH 自动验收请求 · 系统自动写入，不是用户发言】**”前缀的消息通过 `codex queue --thread <原线程>` 写回原 ChatGPT 线程并触发 GPT 验收。
4. GPT 只读查看档案/原始事件/工作目录结果，调用 `dsh_submit_review`：
   - `pass` → `completed`，插件记录结论并尝试发完成通知，GPT 在本线程写最终报告。
   - `repair` + `next_prompt` → 自动把完整提示词发回同一个 DSH 会话并消耗 1 轮自动返修额度（上限默认 3）；DSH 再次停下会再次自动验收。额度用尽时插件拒绝返修，由 GPT 选择 `ask_user` 或 `stop`，不替 GPT 做决定。
   - `ask_user` + `user_message` → `awaiting_user`，GPT 在本线程向用户提问，插件尝试发飞书单向通知。用户在原线程回复后，GPT 用 `dsh_send_prompt` 把新提示词发回同一 DSH 会话；这一轮不消耗自动返修额度。
   - `stop` → `stopped`，不会再自动唤醒验收。
5. 每次新的 DSH 停下都会重复自动验收；用户所有交流与确认都在 ChatGPT 原线程。

## 只读实验档案

DSH 侧栏“实验档案”通过受认证的同源快照接口读取任务状态并只读渲染：每轮 **GPT→DSH 提示词原文**、DSH 最终自检回复、工具活动摘要、GPT 验收摘要、预算、通知状态。`<dataDir>/archive/` 同时保存可读 Markdown 与原始事件 JSON。档案用于事后查执行、学习提示词写法，不是聊天入口，也不接受用户回复。

## 飞书

可选单向通知。推荐个人版使用群自定义机器人 Webhook：把 Webhook URL 单独写入 `<dataDir>/feishu-webhook.txt`，插件在 `pass` 或 `ask_user` 时 POST 纯文本；若机器人启用关键词，关键词用 `DSH`；不支持签名校验。企业版也可配置 `larkCli` + `feishuTargetId` 走应用机器人（该适配路径未在当前环境完成端到端验证）。飞书不接入 GPT，也不接收回复。通知未发送或失败会记录为 `stored_no_target` / `failed`，不会假装成功。

## 安全边界

- DSH 工作会话用 `danger-full-access` 完全权限且审批不拦截；仅作用于桥接新建会话。自主 GPT 可借 DSH 间接执行本机操作，请使用一次性目录/沙箱。
- 验收要求的“只读检查”是给 GPT 的操作规则，依赖所用 ChatGPT 线程自身权限，不是额外的 OS 只读沙箱。
- MCP 启动器只连 `127.0.0.1` 的临时认证端口；`bridge.json` 含临时令牌，`feishu-webhook.txt` 是投递密钥，皆不可外传或提交。`<dataDir>` 含提示词、结果、日志等实验数据，已被 `.gitignore` 排除。
- 原线程写回依赖本机 Codex CLI `codex queue` 与共享 app-server daemon（在 DSH Desktop 0.3.0-rc.2、ChatGPT 桌面端、Codex CLI 0.160.0 环境实测）。它是官方 CLI 行为而非稳定 MCP 协议，升级后需复验；失败时任务显式报错，不会写入其他线程。
- 安装、配置、GPT 指令见包根目录 `README.md` 与 `docs/GPT_GUIDE.md`。采用 MIT 许可证。
