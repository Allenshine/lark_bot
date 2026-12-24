# 本机客户端

服务仅监听 127.0.0.1。先在飞书里与机器人说话以建立会话。用 `npm run ops -- sessions` 在本地确认群与会话的编号。给配置中的管理员签发独立的客户端令牌，明确列出允许访问的群。先核对管理员是相应群的成员。每次请求还会实时查询飞书成员关系，接口不可用时拒绝访问。

```sh
npm run bot -- grant 用户编号 群编号
npm run bot -- me
npm run bot -- chats
npm run bot -- list 群编号
npm run bot -- messages 会话编号
npm run bot -- records 会话编号
npm run bot -- revoke
```

令牌以 0600 权限保存在 `.runtime/live/<应用目录>/client.key`，有效 24 小时。默认只读。确需以机器人身份在群里转述请求时，撤销旧令牌后重新签发并加 `--write`。以下命令会实际发消息并触发机器人处理。请先确认所选会话与发信范围。

```sh
npm run bot -- grant 用户编号 群编号 --write
REQUEST_ID=demo-1 npm run bot -- send 会话编号 请列出待办
npm run bot -- status 会话编号 消息编号
npm run bot -- wait 会话编号 ISO时间
npm run bot -- topic 群编号 请整理本周计划
```

HTTP 客户端使用 `Authorization: Bearer` 和客户端令牌，请勿使用管理口令或通过浏览器调用。前缀为 `/api/bot`。路径参数使用 URL 编码，特别是会话编号中的斜线。传递消息时，请求正文为 JSON 对象，`text` 为必填文字，`idempotencyKey` 可以标识一小时内的同一请求。同编号更换内容会被拒绝。接口不执行斜杠命令。

| 方法 | 路径 | 返回内容 |
| --- | --- | --- |
| GET | `/me` | 当前身份和令牌有效期 |
| GET | `/chats?query=` | 允许访问且已有记录的群 |
| GET | `/chats/{群}/conversations` | 群内已建立的会话 |
| GET | `/conversations/{会话}` | 最近轮次与活跃状态 |
| GET | `/conversations/{会话}/messages` | 发言与处理记录，使用 cursor 向前翻页 |
| GET | `/conversations/{会话}/records` | 可按 query 检索的执行记录 |
| GET | `/conversations/{会话}/records/{编号}` | 全文，支持 hash 和 offset |
| GET | `/conversations/{会话}/commands/{编号}` | 本人发起的命令记录，可选 stdout 或 stderr |
| POST | `/conversations/{会话}/messages` | 发送署名卡片并提交请求 |
| POST | `/chats/{群}/topics` | 发送卡片，回复时以卡片为话题根 |
| GET | `/conversations/{会话}/messages/{消息}` | 查询接收、处理、完成状态 |
| GET | `/conversations/{会话}/replies` | after 使用 ISO 时间，wait 最长 25 秒 |
