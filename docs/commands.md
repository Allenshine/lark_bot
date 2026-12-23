# 命令和权限

在多人群和话题群中先 @ 机器人。群主流共用上下文，话题各自独立。普通引用消息只增加引用材料。私聊可直接发消息。人类成员不超过一人的群要求管理员参与。无法确认成员数时，仅响应管理员的明确 @。只 @ 不写正文会收到问号表情。未识别的斜杠路径按普通文本交给模型。

## 对话

- `/help` 或 `/start` 打开命令提示。`/debug` 显示会话标识、发言人和最近一轮状态。
- `/model` 打开选项卡，管理员可切换模型或思考强度。`/model 模型名` 直接设置，`/model default 模型名` 设置全局默认。思考强度取决于提供商支持。
- `/stop` 中止本人发起的任务。管理员可以代为中止。`/retry` 重新提交失败或中止的请求。恢复时读取上次快照，复用已经完成的工具结果。若服务在写操作中途断开，请核实后再继续。
- `/name 名称` 修改控制台会话名。`/history` 回看近期触发消息，`/summary` 总结上下文。群主流的管理员可用 `/summary group` 把最近 40 条可读群消息作为本次总结材料。
- `/clear` 清除上下文、最近的进度卡、未完成的选择和确认卡、快照、提醒和监听。保留周期计划、订阅、审计记录、知识及文件。
- `/trace [轮次]` 查看本会话记录。`/ops` 查看整个服务的队列与异常事件数。两者限管理员。
- `/quiet on` 和 `/quiet off` 控制整个群的进度与评价卡。`/keep 指令` 沿用最近的发言人，限管理员。

## 卡片和协作

```text
/ack @同事甲 @同事乙 核对交付清单
/ack @同事甲 @同事乙 核对交付清单 | @代确认人
/ask 下一步 | 做原型 | 评估依赖
/poll [latest] 会议时间 | 10 点 | 14 点
/poll [multi 反馈/资料] 有用吗 | 有用=>谢谢{name} | 待补充
/marks 反馈
/ack [2] @同事甲 @同事乙 @同事丙 确认本次发布 || 输出发布结论
/ack update 确认单编号 @同事甲 @同事乙
/ack get 确认单编号
```

请从飞书的 @ 菜单选择成员。无人被提及时默认请发起人确认。代确认人可以代替左侧成员确认。全员确认或完成一次选择会唤醒原会话。普通投票默认不启动模型，支持 `[once]`、`[per-user]`、`[latest]`，分别表示全卡一次、每人一次、可改票。`/feedback` 统计最近的结论评价。`/feedback list` 显示摘要和分类。`/feedback show 评价编号` 回看本会话的提问和对应结论。结论评价由模型在给出分析结论时选择发起，每个会话两次邀请至少间隔两小时。

确认单支持 `[all]`、`[any]` 或最少人数。达到要求后自动关闭。`||` 后是完成时交给助手的补充指令。修改名单时保留仍在名单内的记录。投票支持 `once`、`multi`、`per-user` 和 `latest`。选项可附点击后展示的文字，投票标签可按路径分级查询。在标签后加 `wake` 可让每次有效投票都触发后续处理。

管理员用 `/chat 群名 @成员` 建群，群名以 `topic ` 开头时创建话题群。`/fork 群名 @成员` 会带入原会话当前文字上下文和模型设置，务必确认新成员有权接收这些资料。`/send 已知群会话ID 消息` 向已接入的群发消息，对方引用回复或点表情会回到发送方会话。在 ID 后加 `[none]`、`[reply]`、`[reaction]` 或 `[reply,reaction]` 控制回流。`/onboard 指令` 配置入群自动任务，`/onboard off` 恢复入群提示卡。

## 后台执行

```text
/sleep 10m 检查任务
/sleep 2030-06-01T09:00:00+08:00 整理晨报
/routine 0 18 * * 1-5 整理当天进度
/routine fresh 30 8 * * * 生成今日提醒
/event 已确认 | 告知我有人完成确认
/subscribe 来源群ID | 发布 | 汇总发布讨论
/hook release | 分析事件内容
/watch 30s | cat result.txt | 比较文件变化
```

- 相对时间支持 s、m、h、d 及秒、分钟、小时、天。周期任务使用五段 cron 和 `TIME_ZONE`。`fresh` 跳过会话历史和摘要，本轮不写回历史。
- `/event` 等待本会话的一次匹配，`/subscribe` 订阅已接入的群。后两种持续来源 `/subscribe` 和 `/hook` 仅管理员可设置。跨群订阅会把匹配内容交给目标会话，请确认两个群的资料共享范围。`/watch` 仅管理员私聊可用，在独立内存工作区或已配置的容器内比较命令输出。
- `/jobs` 列当前会话的活动任务。`/cancel 编号` 允许创建人和管理员取消。单会话最多 50 个活动任务。到期提醒在重启后补发，周期任务合并错过的周期。连续自动定时唤醒最多五次。监控连续三次异常或达到超时后结束并回报。

## 知识、文档与项目

- `/remember 标题 | 正文` 保存笔记。`/skill 标题 | 正文` 由管理员保存文本操作手册。`/skill` 查看手册。`/wiki` 列条目。`/wiki 编号 [版本]` 查看指定内容。管理员使用 `/wiki restore 编号 版本` 恢复指定版本，`/wiki remove 编号` 移除索引。`/search 关键词` 按标题和正文匹配。检索结果可进入模型上下文。
- `/doc read 文档ID`、`/doc import 文档ID 名称`、`/doc refresh 条目编号`、`/doc watch 文档ID 处理要求` 和 `/doc publish 笔记编号` 仅管理员私聊可用。外部来源只读，刷新保留旧版本。发布会创建新的飞书文档，写入纯文本段落，单次最多 50 行、每行 1,500 字。
- `/files` 查看文件，`/export 文件名` 将文件发回会话。导出限管理员。附件以会话分目录，不跨会话读取。
- `/review owner/repo#123` 只读分页加载允许的 GitHub PR，锁定源和目标提交，分批审阅。`/review watch owner/repo#123` 追踪状态变化。`/review list` 列出快照，`/review show 编号` 查看历史汇总，`/review more 编号` 接续下一批。仅管理员私聊。每批最多 8 个片段，最多载入 3,000 个文件，单文件最多 40,000 字符，共 750,000 字符。缺少补丁、截断或分析失败时标注范围。不会向 GitHub 评论、批准或合并。
- `/db list`、`/db get 键`、`/db put 键 内容`、`/db delete 键` 是管理员的会话键值存储。

## 额度和管理员

`/usage today`、`/usage 7d`、`/usage period` 和 `/usage all` 查询个人用量，默认查询当月。`/stats 7` 展示本会话近七天的触发、任务耗时、用量和反馈。`/agentplan` 查看状态，`/agentplan bind` 检查本机配置，`/agentplan on|off` 切换本人跨会话的个人或团队模式。`/sponsor on|off` 由本人承担会话的后续模型调用。`/agentplan logout` 解除个人绑定及赞助。管理员可用 `/agentplan enforce on|off` 控制强制个人额度，`/agentplan announce` 在当前群发送绑定提示。额度使用模型返回的 token 计数，调用前检查本月上限，最后一次或并发调用可能超出上限。

`/admin list`、`/admin add @成员`、`/admin remove @成员` 管理管理员。环境中的初始管理员固定保留。授予管理员前请考虑其可访问的文档、群、模型路由和工具。

`/gateway` 查询可用模型节点。`/gateway 名称` 设置本群路由，`/gateway main` 回到主节点。管理员私聊用 `/browser open https://example.org`、`/browser read`、`/browser click 可见文字`、`/browser handoff`、`/browser close` 操作独立浏览器。交接后在本机工作台继续。

## 任务的进度和筛选

```text
/parallel 复盘交付 | 找出延期因素 | 梳理遗漏测试 | 检查文档
/tasks
/tasks 批次编号
/cancel 分支编号
/job pause 计划编号
/job resume 计划编号
/job edit 计划编号 汇总通过的工作项
/job time 计划编号 15m
/doc watch 文档ID idle=10m 归纳变更
/event {"all":[{"path":"text","op":"has","value":"上线"}]} | 整理发布说明
/hook release | 总结本次构建 | {"any":[{"path":"status","op":"eq","value":"failed"}]}
```

并行分析每批 1 到 8 个问题，单个会话同时最多 4 批，每批最多 3 个分支同时执行。单个分支只读。完成或失败的分支都会进入最后汇总，可以随时继续在原会话提问。整批取消时不会发出汇总。分支状态保存在本地数据库，重启时只重做未完成的分支。任务编号与计划编号分别从 `/tasks` 和 `/jobs` 获取。

`/job time` 也可以修改周期任务的五段 cron。停改监控在最后一次变动后等待指定时长，连续修改会重新计算等待时间。事件、订阅和外部通道的匹配条件可以用关键词或 JSON 表达。所有 `all` 需满足，非空的 `any` 至少命中一条，命中 `except` 任意一条就排除。点分路径最多 8 层，支持 eq、neq、has、prefix、exists、gt、gte、lt 和 lte。外部通道读取提交的 JSON 字段，消息事件可用 text、speaker、chat、kind 等字段。

## 会话数据库

```text
/sql create tasks
/sql exec tasks create table todo (id integer primary key, title text)
/sql exec tasks insert into todo (title) values ('检查日志')
/sql exec tasks select * from todo
/sql describe tasks
/sql admin tasks add @同事
/sql admin tasks remove @同事
```

管理员可建库，名称在当前服务内唯一。库主和管理员可授权其他人执行查询与写入。查询结果直接发到当前会话。删除需要使用 `/sql remove 库名 当前版本号`，操作不可撤销。SQL 在独立的内存 SQLite 实例中执行，成功后检查版本再保存。每次最多 12 条语句，每条最多返回 250 行。时间、库容量和结果体积都有限制。服务自身的记录另库存放。

## 知识版本与话题共享

`/search 关键词` 从当前会话的可见资料中选出相关段落，附版本与起始行号。在工作台「知识库」里也可以搜索正文、定位段落并对比版本。默认使用 SQLite 全文检索，中文按相邻字组匹配。没有 FTS5 的环境会自动切换为逐段扫描。同步来源遵循相同的可见范围。

- `/wiki versions 编号` 列出可访问版本。使用 `/wiki diff 编号 1 2` 查看版本 1 和 2 的逐行变化。过大的变更显示区间摘要，请打开原文核实。
- 管理员在群主流发送 `/wiki topics 编号 on`，允许本群话题读取该笔记、手册或已发布流程的当前版本。后续修改保持私有，直到管理员再次执行同一命令。使用 `/wiki topics 编号 off` 撤销。已发送的消息、历史回答和之前引入的上下文不会被远程删除。
- 发送 `/验收` 或 `/check` 可以只在当前会话检验发卡和按钮更新。仅发起人能点击本次验收卡。

## 按群设置入群任务

管理员可在私聊设置多条规则。例如，让名称以「项目」开头的群在机器人加入 10 秒后执行一次引导。

```text
/onboard add new-project 10s 25 | {"all":[{"path":"name","op":"prefix","value":"项目"}]} | 介绍如何收集待办
/onboard list
/onboard show new-project
/onboard pause new-project
/onboard resume new-project
/onboard remove new-project
```

条件可使用 name、description、operator、chat、topic。优先级从 0 到 99，数值高者优先，同分时优先使用最早创建的规则。等待时间可以是 0，最长一天。每次命中只运行一条，去重窗口为五分钟。退群、禁用规则、撤销创建者管理权或开启安静模式都会令尚未执行的计划失效。`/onboard off` 只取消无条件的默认动作。

评价卡提供有效、无效、看不懂、还没结束四个选项，以第一次有效选择为准。多人确认、投票和评价在数据库保存后才更新卡片。更新失败会退避重试，最多尝试六次。重复刷卡不会再次唤醒模型。
