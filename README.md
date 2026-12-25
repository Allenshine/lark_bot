# 工头 · Feishu Foreman

在飞书里接收任务、问答、追问、展示进度和收集确认。服务可以放在一台常开的电脑上。飞书使用官方长连接 SDK，模型支持兼容 Chat Completions 的接口与可选的本机 Codex CLI。运行记录保存在本机 SQLite。

## 先试卡片

需要 Node.js 22.16 以上，建议 Node.js 24 或 26。安装依赖只用公开 npm。

```sh
npm ci --ignore-scripts
npm run demo
```

打开 [本机工作台](http://127.0.0.1:4317)。试着发「5秒后提醒我喝水」，观察进度卡、倒计时结束后的消息和执行记录。切到「话题 · 本周计划」发「慢任务」，单击中止，再恢复。切换为普通成员试试模型选择卡。

默认演示用本地固定回复，数据保存在 `.runtime/playground`。要在模拟会话里真正调用本地模型，先启动 Ollama 并准备支持工具调用的模型。在另一个终端运行以下命令。

```sh
ollama pull qwen3:0.6b
LOCAL_AI_URL=http://127.0.0.1:11434/v1 LOCAL_MODEL=qwen3:0.6b PORT=4318 npm run demo
```

访问 [本机模型工作台](http://127.0.0.1:4318)。模型模式单独使用 `.runtime/local-model`，小模型仅适合验证接口与基本对话。两种演示都禁用真实飞书、浏览器接管和执行容器。

## 接入自己的飞书应用

### 一次接入并保持运行

先执行 `npm ci --ignore-scripts`，再启动本机 Ollama 服务。以下命令会输出仅本机可用的随机链接。

```sh
ollama pull qwen3.5:0.8b
LOCAL_MODEL=qwen3.5:0.8b npm run connect
```

打开终端里的链接，生成二维码，用自己的飞书确认应用名称、租户和权限。若已有 `.env.local` 或 `.env`，会直接使用该配置。页面通过子进程检查飞书连接和本机模型清单，掉线后会重试。已连接时可查看本次启动以来群内 @、卡片回调和模型答复等记录。修改配置后请重启服务。请保持进程运行。首次授权仅开放给创建人。接入页默认端口为 `4320`，可通过 `PAIRING_PORT` 调整。无需将接入页地址、App Secret 或模型密钥发给别人。

### 个人账号首次验证

扫码前先在飞书里切换到个人身份，在确认页核对应用归属。请在同一身份下的私聊和测试群操作。外部群和跨组织单聊需要额外配置，不属于基础检查。

1. 先私聊机器人发送 `/验收`，看到卡片后点「验证按钮回调」。原卡变绿表示按钮已回传。再发送「7 加 8 是多少？」并核对回答。
2. 将应用机器人加入测试群，从 @ 菜单选中它再发 `/验收`，点按钮后仍在这个群里 @ 它提问。话题也可单独重复一次，保持两条消息在同一话题。
3. 在本机接入页核对「本次个人验收」。每种会话只记本次进程中最近一次由配置管理员发起的验收。必须由同一人在原会话点击原卡，30 分钟内继续提问。模型报告用量且服务端返回正文消息 ID 后才记为已收到回执。请在客户端检查显示效果和答案。重启后重新验收。
4. 试试「帮我发一个选择卡，问我先做哪一项，选项是设计和开发」，点一个选项后观察上下文。再试「10 秒后提醒我喝水」。如果能收卡却点不动，检查下方长连接回调。若收不到消息，请核对可用范围、权限和发布状态。

不同应用各自保存会话和附件。旧版用户切换前请先看[数据目录和恢复](docs/operations.md)。

### 分步新建专用机器人

已安装 Ollama 并启动本机模型服务时，可在没有 `.env.local` 或 `.env` 的干净目录运行以下命令。打开终端给出的飞书官方链接，由你本人查看权限并确认创建。请勿转发链接。

```sh
ollama pull qwen3.5:0.8b
LOCAL_MODEL=qwen3.5:0.8b npm run setup
npm run doctor
npm start
```

注册只允许创建新应用。配置仅写入本机 `.env.local`，默认授权给创建者。若没有返回创建者标识，需在本地补齐管理员和允许使用的人员。默认模型服务地址为 `http://127.0.0.1:11434/v1`，可在运行 setup 时指定 `LOCAL_AI_URL` 和 `PORT`。首次接入只申请基础收发、群信息、表情和资源权限。按需要增开建群、文档和其他权限。确认应用在测试范围可用并核对长连接订阅后，直接在群里 @ 机器人。模型接口默认支持流式回答，可用 `STREAM=false` 关闭。

### 手动配置已有专用应用

1. 在[开放平台](https://open.feishu.cn/app)创建独立的企业自建应用，添加机器人能力。在测试范围内配置权限。应用身份对应机器人的访问范围。请勿使用其他应用的密钥。
2. 用 `cp .env.example .env` 新建本地配置。填入 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`ADMIN_IDS`，管理员需使用该应用下的 open_id。建议首次试用时让 `ALLOWED_USERS` 只包含自己的 open_id。空白默认接受可向机器人发消息的用户。
3. 配置模型。`AI_BASE_URL` 填到 `/v1` 层，`AI_KEY` 填服务密钥，`MODELS` 填逗号分隔的可用模型 ID。使用本地 Ollama 时可以设 `AI_BASE_URL=http://127.0.0.1:11434/v1`、`AI_KEY=local`、`MODELS=qwen3:0.6b`。云端模型会收到对话、相关知识与工具结果，按资料授权范围选择服务。
4. 运行 `npm run doctor` 检查配置和机器人身份。运行 `npm start` 保持长连接，在开放平台选择长连接事件和回调，保存配置并按正常流程发布到测试范围。应用凭据和权限的调整可能需要重启。
5. 私聊发送 `/debug`。再在双人测试群 @ 机器人发送 `/model`，点击模型并继续提问。任务完成后点「详情」查看用量，或点「交接」查看并保存本轮摘要。在话题内 @ 机器人发送 `/ask 先做什么 | 对齐目标 | 拆解任务`，点击按钮检查是否在原话题继续。

| 事件或回调 | 用途 |
| --- | --- |
| `im.message.receive_v1` | 收消息 |
| `card.action.trigger` | 卡片按钮，配置在回调中 |
| `im.message.reaction.created_v1`、`im.message.reaction.deleted_v1` | 表情事件，仅新增参与唤醒 |
| `im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1` | 入群引导和退群清理 |

权限按实际启用的功能选取。先检查机器人发消息、接收私聊和群 @、更新和撤回自身消息、读群信息及成员、读写表情。附件需要资源权限，建群需要建群权限；订阅未 @ 机器人的群消息需要相应读取范围。文档工具需要应用对指定文档有读取或写入权限。只给测试所需权限。核对[官方 Node SDK](https://github.com/larksuite/node-sdk)、[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)与[回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)。

## 日常使用

| 任务 | 发给机器人 |
| --- | --- |
| 模型选择、用量和故障定位 | `/model`、`/usage`、`/debug`、`/trace` |
| 处理中追加要求 | 同一发言人在当前会话中再发一条，群聊记得 @ |
| 需求澄清、手册审阅与外部资料 | [协作流程](docs/workflows.md) · `/story`、`/sop`、`/source` |
| 会话统计和图表 | `/stats 7`、`/chart bar \| 交付 \| 甲=4 \| 乙=7` |
| 投票、选择、全员确认 | `/poll`、`/ask`、`/ack` |
| 生成资料 | 让机器人创建文本文件，再用 `/files` 查看，管理员可以 `/export 文件名` |
| 延后或周期执行 | `/sleep 15m 检查结果`、`/routine 0 9 * * 1-5 整理待办` |
| 保存和查找信息 | `/remember 发版时间 \| 周四下午`、`/search 发版` |
| 唤醒指定会话 | 目标话题先设置 `/name 排期`，在同群主流执行 `/wake 排期 \| 按当前进展梳理时间风险`，核对后点确认 |
| 异步拆解和审阅 | `/parallel 发版检查 \| 依赖是否齐全 \| 还需验证什么`、`/tasks`、`/review` |
| 会话数据 | `/sql list`、`/db list` |
| 查看和取消任务 | `/jobs`、`/cancel 编号` |
| 会话诊断 | `/ops status`、`/gateway`、`/quiet on` |
| 查阅详细功能 | [命令与权限](docs/commands.md) · [运行、接口和恢复](docs/operations.md) · [本机客户端](docs/client.md) |

## 验证

```sh
npm run check
npm test
# 已启动本机 Ollama 时
npm run test:local
# 视觉模型和本机 Chrome 的独立测试
npm run test:vision
npm run test:ui
# 组合测试需要本机多模态模型
LOCAL_MODEL=qwen3.5:0.8b npm run test:journey
LOCAL_MODEL=qwen3.5:0.8b npm run test:startup
LOCAL_MODEL=qwen3.5:0.8b npm run test:cluster
```

`npm test` 使用临时数据库、模拟飞书、官方事件分发器和本地 HTTP / WebSocket 服务，无需飞书密钥。`npm run test:local` 另走真实本地模型，检查话题问答、摘要、选择卡、提醒、文档和用量。`npm run test:startup` 用临时配置、模拟飞书和真实本机模型检查从授权结果到自动启动、首次群内验收、端口冲突和配置变化的行为。`npm run test:cluster` 启动独立本机进程，验证指定工作节点离线排队、重连和真实推理。`npm run test:journey` 把官方 SDK 的二进制事件、卡片点击、消息去重、话题、图片和本机模型连在一起。该测试使用本机模拟的飞书服务端。真实租户中的卡片显示、权限、事件送达和资源访问需要按接入步骤验证。

## 使用边界

仅在可信主机上运行。状态库、运行记录、附件、会话摘要和备份可能含敏感数据。请保护数据目录，避免把它提交、对外共享或上传到模型服务。控制台仅监听回环地址。普通群消息没有宿主机 Shell 权限。执行容器、浏览器和本机 Codex 默认关闭，启用条件和局限见运行文档。
