# 运行、接口和恢复

## 进程与数据

一个进程持有飞书长连接，使用同一数据目录时请只启动一个主进程。运行时优先采用进程环境变量，其次 `.env.local`、`.env`。数据根目录由 `DATA_DIR` 指定，默认为当前项目的 `.runtime`。线上、固定回复演示和本地模型演示分目录。建议用运行服务的专用系统账号，数据目录只授权给此账号。

入站事件先记录进 SQLite，再按群排队处理。私聊、群和话题最终按会话顺序运行，同一时刻最多 `WORKERS` 个会话并发。飞书消息 ID 用于入站去重，出站使用稳定 UUID 和本地投递账本。正在运行时，同一人和使用同一团队额度的群成员可以在推理步骤间补充文字，机器人会保留各自身份。不同额度、需求分析和附件消息独立排队。每轮最长六分钟。超过轮次或文本预算时保留近期历史和较早发言摘录。

每次推理和工具执行之间保存会话快照。正常完成时清除快照。重启后优先从快照恢复，自动尝试最多两次。没有快照且已经产生执行步骤的轮次需要手动恢复。上次写入的结果不确定时先核实，再决定是否继续。快照保留 14 天。工具执行、第三方接口与本地写入无法共享数据库事务，关键操作重试前应核对外部状态。入站异常最多尝试三次，随后进入待处理列表。

## 本机工作台和命令行

打开终端显示的回环地址。在真实模式配置 `CONTROL_TOKEN`，或从 `.runtime/live/control.key` 读取这次启动产生的口令。不要将口令发进聊天。工作台可查看全局对话、执行记录、用量和附件信息，按管理员权限保护。未设控制台口令的演示只限单人电脑使用。

```sh
npm run ops -- health
npm run ops -- sessions
npm run ops -- jobs
npm run ops -- nodes
npm run ops -- usage
npm run ops -- trace 会话ID 搜索词
npm run ops -- dead
npm run ops -- replay 事件ID
npm run ops -- stop 会话ID
npm run ops -- wake 会话ID 继续整理待办
npm run ops -- cancel 会话ID 任务ID
npm run ops -- retry 会话ID 轮次ID
```

`GET /health` 提供基础进程状态。控制台使用 `Authorization: Bearer` 认证，`GET /api/state?sid=...` 查询会话，`GET /api/trace?sid=...&q=...` 检索事件，`POST /api/wake` 接收 JSON 字段 `sid`、`text`、`key`。key 用作幂等标识。唤醒会在目标会话触发一次推理，结果可能发送到飞书。

`npm run backup` 使用 SQLite 在线备份并检查副本完整性，同时复制文件。`npm run backup -- --demo` 备份固定回复演示。若文件和数据库需要严格一致，先停服再备份。恢复时停服，保留原目录后将备份的 state.sqlite 和 files 放到新的空状态目录，独立恢复环境配置。历史事件默认保留 90 天，完成的队列记录保留 7 天。附件、知识、用量及部分会话数据需要管理员自行管理留存周期。

## 可选连接

- `PERSONAL_KEYS` 为 open_id 到密钥环境变量名的 JSON 映射，例如 `{"ou_example":"PERSONAL_KEY_ALICE"}`。另设 `PERSONAL_KEY_ALICE`。密钥由宿主配置，聊天命令不能直接写密钥。`MONTHLY_LIMIT=0` 关闭本地 token 上限。
- `WORKER_TOKEN`、`CONTROL_TOKEN`、`HOOK_TOKEN` 使用三个不同的随机值，各至少 24 个字符。给同一可信主机上的模型工作进程设置相同的 WORKER_TOKEN、自有 AI_KEY 和 MODELS，运行 `npm run worker -- blue`，再发 `/gateway blue`。工作进程通过 WebSocket 接收群文本上下文、知识片段和工具调用描述，工具仍在主机侧执行。私聊、个人额度、附件和本机 Codex 留在主进程。节点离线或不支持模型时会回退。只向有权访问上下文的服务分配节点。
- 外部事件用 `POST /events/通道名`，`Authorization: Bearer <HOOK_TOKEN>`，JSON 正文，建议设置 `Idempotency-Key`。同一令牌可连接 `ws://127.0.0.1:4317/stream/通道名` 订阅 HTTP 事件或写入含 id 的 JSON 事件。默认仅监听本机。外部内容会作为资料进入模型，禁止传递密钥。
- `REVIEW_REPOS` 填允许的 GitHub 仓库全名，逗号分隔。私有项目仅配置最小范围的只读 `GITHUB_TOKEN`。请求的变更片段可能进入所选模型。
- `SANDBOX_IMAGE` 指向已安装、含 /bin/sh 的可信 Docker 镜像。每次命令单独启动容器，禁网，限制进程、内存与 CPU，仅挂载会话工作目录。镜像不自动下载。命令执行和轮询限管理员私聊。默认关闭。
- `BROWSER_ENABLED=true` 需要本机 Chrome。每个会话使用无痕上下文。接管用本机 JPEG 预览与点击、滚动、输入指令。浏览器仅用于可信公开 HTTPS 页面，基本地址过滤无法代替网络隔离。请勿用它浏览不可信站点或输入敏感账号信息。默认关闭。
- `TRUSTED_CODEX=true` 配合 MODELS 的 `codex` 或 `codex:模型名`。仅允许环境变量列出的管理员私聊调用。需要已登录、支持只读执行和临时会话的 Codex CLI。只读模式仍可能读取宿主资料，应使用专用的低权限账号和隔离环境。群默认模型请使用普通 Chat Completions 模型。

## 验收清单

- 重复投同一消息，核对只产生一轮。两位成员在群中先后发言，验证会话共享、不同人排队。
- 对比群引用与话题回复，确认原话题内更新进度卡，群引用不额外创建话题。
- 单击中止和恢复。验证未获授权的成员不能切换模型或中止他人的任务。
- 用真实飞书客户端分别试文件、富文本、图片、确认卡、反馈卡和未 @ 的群订阅，检查所需权限和客户端显示。
- 停止模型节点，验证仍能在主节点获得回复。重启主进程，验证到期任务和执行中断行为。

## 个人登录与独立库访问

- 管理员在真实私聊中用 `/ops token` 获取 5 分钟有效的单次登录码，粘贴到本机工作台即可。登录 8 小时后失效。发送 `/ops revoke` 或撤销管理员角色可提前注销。工作台含跨会话数据和操作权限，不要录屏分享登录码。
- 程序可用 JSON 向 `POST /api/ops/exchange` 提交 `{"code":"登录码"}`，返回 token。每次访问工作台都重新检查管理员身份。服务在回环地址监听，不要代理到公网。
- `GET /api/ops/databases` 列出所有数据库。仅本机主口令可向 `POST /api/db/库名/token` 发送 `{}` 签发独立库令牌，或 `{"revoke":true}` 撤销。重复签发会作废旧值。不要把令牌写入脚本、命令历史或查询参数。
- 用该库的 Bearer 令牌访问 `GET /api/db/库名` 读取结构，或向 `POST /api/db/库名/exec` 发送 `{"sql":"select title from todo where id = ?","params":[1]}`。绑定参数只允许单条语句。独立令牌具有该库的写权限。数据库接口拒绝来自浏览器的 Origin 请求。
