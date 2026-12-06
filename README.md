# DeepSeek Harness 订单 Agent

这是一个独立的 TypeScript HTTP 后端。它通过 DeepSeek Harness SDK 启动本地 DSH 子进程，调用 OpenAI 兼容中转站上的模型，并通过 `lookup_order` 查询两笔模拟订单。用 Postman 可以观察模型请求、工具执行、最终回答和会话恢复。

## 运行

需要 Node.js 24.12 或更新版本、Bun、Postman，以及支持流式工具调用的 OpenAI 兼容中转站。在项目目录安装依赖并创建本地配置。

```powershell
bun install --frozen-lockfile --ignore-scripts
Copy-Item .env.example .env
```

在 `.env` 中填写以下变量。已有 `.env` 时直接编辑该文件。

| 变量 | 填写方式 |
| --- | --- |
| `OPENAI_BASE_URL` | 中转站给出的 API 根地址，例如 `https://relay.example.com/v1`。保留中转站要求的路径前缀和版本段。 |
| `OPENAI_API_KEY` | 中转站签发的 API Key。 |
| `OPENAI_MODEL` | 中转站提供的完整模型 ID。 |
| `OPENAI_API_PROTOCOL` | 默认 `openai-completions`，适用于 `/chat/completions`。中转站使用 `/responses` 时填 `openai-responses`。 |

填好后启动服务。

```powershell
bun run start
```

服务默认监听 `http://127.0.0.1:3000`。如果设置了 `PORT`，也更新 Postman 的 `baseUrl`。DSH 默认把会话存入 `.dsh-data/sessions/`。从普通终端启动，保持项目目录和 DSH 数据目录一致，就能使用原 `sessionId` 续聊。需要指定其他数据目录时可设置 `ORDER_AGENT_DSH_HOME`。

## 用 Postman 验证

导入 [Postman Collection](./order-agent.postman_collection.json)。用 Postman 桌面端发送请求。保留第一个请求自动存入 Collection 变量的 `sessionId`。

1. 发送 **查询 A1001**。应得到 HTTP 200，`finishReason` 为 `completed`，`events` 里能看到 `lookup_order` 的输入 `A1001` 和结果 `已发货`。
2. 在服务终端按 **Ctrl+C**，等待进程退出，再执行 `bun run start`。发送 **重启后追问送达日期**。请求只给出“那什么时候送到？”，沿用原 `sessionId`，回答应包含 `2026-12-08`。也可以先不重启发送一次，再重复这个步骤。模型可以使用历史中的工具结果直接作答。
3. 发送 **查询不存在的订单**。应得到 HTTP 200，`lookup_order` 的结果为 `found: false`。
4. 发送 **空消息** 和 **不存在的会话**。应分别得到 HTTP 400 和 404。第一条会话请求尚在执行时，用同一个 `sessionId` 并行发送第二条，第二条会收到 HTTP 409。

模拟订单 `A1002` 的状态是待发货，预计送达日期为空。可以在 Postman 中修改查询内容，观察 Agent 如何处理缺失字段。

## 读代码

```mermaid
sequenceDiagram
    participant P as Postman
    participant S as HTTP 后端
    participant H as DeepSeek Harness
    participant M as OpenAI 兼容中转站
    participant T as lookup_order
    P->>S: POST /chat
    S->>H: run(message)，必要时先 resumeSession
    H->>M: 系统提示词、会话消息、工具 schema
    M-->>H: 请求执行 lookup_order
    H->>T: 校验参数并执行
    T-->>H: 订单结果
    H->>M: 加入工具结果后请求下一步
    M-->>H: 客服回答
    H-->>S: 最终回答、结束原因、本轮事件
    S-->>P: JSON 响应
```

- **HTTP 边界**。`POST /chat` 校验 `message` 和可选的 `sessionId`。一次请求等待一整轮执行再返回，同时将无效输入、会话冲突和执行异常映射为 HTTP 状态。[src/server.ts](./src/server.ts)
- **Agent 的行为**。系统提示词规定先查订单再陈述事实，允许追问复用已有结果。`lookup_order` 声明输入与输出，随后查内存里的固定数据。修改提示词可以观察模型的决策，修改数据可以观察工具结果怎样进入回答。[order-agent.patch.yml](./order-agent.patch.yml) · [src/order-tool.ts](./src/order-tool.ts)
- **Harness 的职责**。入口使用 `sdk-minimal` 和项目启动补丁。SDK 通过子进程的标准输入输出与 DSH 通信，DSH 负责拼装模型请求、执行模型选中的工具、将工具结果加入下一步请求并持久化会话。补丁停用默认文件和终端工具，以及额外的会话日志和插件清单上传。[src/agent.ts](./src/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **模型路由**。`agent.ts` 校验 `.env`，并把配置交给 DSH 子进程。启动补丁通过 `llm-pi-ai` 注册 `openai-relay`，DSH 使用这条路由向中转站发出模型请求。`request/header` 里的 `provider` 是 `openai-relay`，`model` 是 `OPENAI_MODEL` 的值。[src/agent.ts](./src/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **恢复与并发**。进程内第一次收到某个已有 ID 时调用 `resumeSession`，从 DSH 会话存储中恢复历史。相同 ID 同时只能跑一轮，不同 ID 可以并行。会话历史由 DSH 的 JSONL 存储管理。[src/agent.ts](./src/agent.ts)
- **执行事件**。HTTP 返回中保留实际 DSH 序号 `seq`，用 `callId` 对齐 `tool/call` 和 `tool/result`。`request/header` 在请求头写入或变化时出现。显示的事件是投影，因此序号可能跳跃。模型推理文本和原始请求载荷留在响应之外。[src/events.ts](./src/events.ts)

## HTTP 合约

首次请求只传 `message`。续聊再附上前次响应的 `sessionId`。

```json
{
  "sessionId": "{{sessionId}}",
  "message": "那什么时候送到？"
}
```

| HTTP | 响应 |
| --- | --- |
| `200` | `sessionId`、`answer`、`finishReason`、`events`。订单未找到也走这条路径。 |
| `400` | `error.code = INVALID_REQUEST`。请求必须是 JSON，`message` 去掉首尾空白后须为 1–4000 字符。 |
| `404` | `error.code = SESSION_NOT_FOUND`。格式有效的会话 ID 没有对应记录。 |
| `409` | `error.code = SESSION_BUSY`。同一会话已有请求在执行。 |
| `502` | `error.code = AGENT_TURN_FAILED` 或 `HARNESS_ERROR`。如果 DSH 返回了这一轮的结束原因，响应还会附上 `finishReason` 和可用事件。 |

## 验证记录

`bun run check` 已通过类型、Lint 和格式检查。真实 HTTP 后端和 DSH 子进程分别对接了本地模拟的 Chat Completions 与 Responses 接口。两种协议都验证了模型路由、`lookup_order` 执行、JSONL 持久化、服务重启后续聊，以及 HTTP 400、404、409、502。原 DeepSeek 路由创建的测试会话也用原 `sessionId` 切换到了 `openai-relay`。Newman 在两种协议下都跑通了 Collection 的 5 条请求。配置实际中转站后，可用同一份 Collection 验证服务。
