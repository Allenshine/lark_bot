# 用飞书组织协作

以下指令使用当前群或话题的独立数据。管理员私聊还支持导入外部资料、上传附件和发布文档。演示环境中的人名、飞书文档和群聊只在本机有效。真实环境请从飞书的 @ 菜单选人。

## 从原文到澄清结论

先存一份笔记，再把返回的编号填入下一条指令。若使用云文档，需要在管理员私聊发送 `/doc import 文档ID 文档标题`，由具备相应权限的应用读取。文档同时应允许机器人访问。

```text
/remember 上线计划 | 新用户在三天后收到提醒。
/story new 笔记编号
/story meeting 需求编号 | 例会上讨论了发放时间。
/story issue 需求编号 | 三天从哪个事件开始计算？
/story link 需求编号 | https://example.org/plan
/story ask 需求编号 | 三天后 | 首次提醒时间 | 注册三天后 | 首次付款三天后 | 三天后
/story preview 需求编号
```

创建人负责在卡片上选定方案。选择可以修改，旧预览随即失效。也可用 `/story analyze 需求编号` 让模型根据正文、纪要和问题提出澄清卡。模型仅负责提出建议。每个问题都要有唯一的原文位置，原文和选项均为单行文本。

在确认预览后，由创建人输入预览里的 `/story apply 需求编号 校验值`。这一步会**修改原始笔记或原始飞书文档**。修改前会重读当前版本，只替换所选区域。重复或消失的原文、重叠改动、链接、评论和跨样式修改会阻止自动合并。云文档写入还会携带版本号。复杂图文段落需手动合并。飞书详情参阅[批量更新块](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/batch_update)。

`/story list`、`/story show 需求编号`、`/story find 关联链接` 分别列出需求、查详情和反查链接。`/story again 需求编号` 将当前轮次归档，读取资料库中的当前版本开始新一轮。云文档如有外部修改，先 `/doc refresh 笔记编号`。工作台的「需求」页面按会话显示问题、各个方案和最终选择。

## 手册审阅

```text
/sop submit @同事 | 值班交接 | 每周五下午核对未处理事项，交班后更新记录。
/sop list
/sop get 草稿编号
```

草稿只在审阅列表出现。指定审阅人阅读后，可通过卡片发布到本会话知识库，或退回修改。同一标题已发布新版时，旧审阅请求自动失效。发起人不能自审。首次接入仅允许本人时，若要协作，需给同事开通应用可见范围并同步更新本机允许列表。

## 同步知识

在管理员私聊中，可以导入飞书文档、会话中的文件，或 GitHub 项目中指定的 Markdown、纯文本和技能手册。GitHub 来源只允许 `REVIEW_REPOS` 中列出的项目。导入后只读取文字，不执行仓库脚本。技能集合读取指定目录下一层的 `SKILL.md`，每组最多 20 份。

```text
/source doc 文档编号 | 服务说明
/source file 会话附件名 | 操作笔记
/source git owner/repo/README.md | 项目入口
/source skill owner/repo/skills/help | 答疑
/source group owner/repo/skills | 团队技能
/source list
/source refresh 来源编号
/source remove 来源编号
```

远端资料每六小时检查一次。附件只在手动刷新时重读。内容不变不生成新版本。刷新失败保留上次内容并延后重试。`/wiki 条目编号 版本` 可查看历史版本。同步内容可能作为问题背景送到所选的模型，请先确认资料可以交给该服务处理。

## 统计和数据处理

- `/stats 30` 汇总当前会话最近 30 天。工作台可查看 1、7、30 和 90 天的任务、工具使用、耗时、反馈与澄清数据。
- `/chart bar | 完成数量 | 周一=5 | 周二=8` 生成原生图表卡。可选 bar、line 或 pie。演示页面以数据条展示数值。
- `/work ls` 在管理员私聊列出当前可处理的文本附件。`/work tail -n +2 sales.csv | awk -F, '{s+=$2} END {print s}'` 汇总第二列。默认使用 [just-bash](https://github.com/vercel-labs/just-bash) 的内存文件系统和独立工作线程。仅提供本会话文本副本，合计不超过 4 MB，临时改动在调用结束后丢弃。未开启网络、宿主目录挂载和外部命令执行。若显式配置 `SANDBOX_IMAGE`，这些命令改在已安装的本地 Docker 镜像内运行，会话目录可写。
- `MODEL_PRICES` 是每百万 tokens 的单价表。所有条目应使用相同货币单位。可分别填写 `input`、`output` 和可选的 `cached`。没有定价的模型只汇总用量。

## 不同模型服务

默认模型列表使用 `AI_BASE_URL` 与 `AI_KEY`。另一个兼容接口可使用独立别名。所有别名应在 `MODELS` 中声明，密钥通过单独的本地环境变量指定。模型调用将发送当前会话上下文和资料，切换前请先核实服务范围。

```sh
MODELS=small,fast
MODEL_TARGETS={"small":{"base":"http://127.0.0.1:11434/v1","model":"qwen3.5:0.8b","key":"MODEL_KEY_LOCAL"}}
MODEL_KEY_LOCAL=local
```

此例中 `fast` 仍由默认接口处理。个人密钥仅用于默认接口。开启个人模式后，本人通过 `/model` 修改个人偏好，不影响团队设置。群聊赞助使用赞助人的个人偏好与额度。切换个人额度和退出登录互相独立，退出后可发送 `/agentplan off` 切回团队。
