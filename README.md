# DeepSeek Harness 订单 Agent

这是一个独立的 TypeScript HTTP 后端，拆成两个独立进程：

- **server（控制面）**：只做会话调度、会话注册表和 HTTP 状态码映射。它不启动 DSH 子进程、不持有模型配置。
- **agent-runtime（数据面）**：通过 DeepSeek Harness SDK 启动本地 DSH 子进程，调用 OpenAI 兼容中转站上的模型，并通过 `lookup_order` 查询两笔模拟订单。

用 Postman 可以观察模型请求、工具执行、最终回答和会话恢复。

## 运行

需要 Node.js 24.12 或更新版本，以及支持流式工具调用的 OpenAI 兼容中转站。安装依赖并创建本地配置。

```powershell
bun install --frozen-lockfile --ignore-scripts
Copy-Item .env.example .env
```

在 `.env` 中填写中转站变量。已有 `.env` 时直接编辑该文件。

| 变量 | 填写方式 |
| --- | --- |
| `OPENAI_BASE_URL` | 中转站给出的 API 根地址，例如 `https://relay.example.com/v1`。保留中转站要求的路径前缀和版本段。 |
| `OPENAI_API_KEY` | 中转站签发的 API Key。 |
| `OPENAI_MODEL` | 中转站提供的完整模型 ID。 |
| `OPENAI_API_PROTOCOL` | 默认 `openai-completions`，适用于 `/chat/completions`。中转站使用 `/responses` 时填 `openai-responses`。 |

两个服务分别启动。先启动 agent-runtime（数据面，模型和 DSH 子进程都在这里），再启动 server（控制面，负责转发）。

```powershell
bun run start:runtime   # 终端 1：http://127.0.0.1:3100/chat
bun run start            # 终端 2：http://127.0.0.1:3000/chat
```

server 默认监听 `http://127.0.0.1:3000`。其余可选的端口与寻址变量：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT` | server 监听端口 | `3000` |
| `AGENT_RUNTIME_URL` | server 转发到 agent-runtime 的地址 | `http://127.0.0.1:3100` |
| `AGENT_RUNTIME_PORT` | agent-runtime 监听端口 | `3100` |
| `ORDER_AGENT_DSH_HOME` | DSH 会话存储目录（数据面使用） | `.dsh-data` |

server 把会话注册表存到 `server-data/registry.sqlite`；agent-runtime 把 DSH 会话历史存到 `.dsh-data/sessions/`。两者分开存放，清理 `.dsh-data` 不会清掉注册表。会话 ID 由 server 签发，端到端复用：它既是注册表主键，也是 agent-runtime 里的 DSH `sessionId`。

## 用 Postman 验证

导入 [Postman Collection](./order-agent.postman_collection.json)。用 Postman 桌面端发送请求。保留第一个请求自动存入 Collection 变量的 `sessionId`。

1. 发送 **查询 A1001**。应得到 HTTP 200，`finishReason` 为 `completed`，`events` 里能看到 `lookup_order` 的输入 `A1001` 和结果 `已发货`。
2. 在两个终端按 **Ctrl+C** 关掉两个进程，再按上面顺序重新 `bun run start:runtime`、`bun run start`。发送 **重启后追问送达日期**。请求只给出“那什么时候送到？”，沿用原 `sessionId`，回答应包含 `2026-12-08`。也可以先不重启发送一次，再重复这个步骤。模型可以使用历史中的工具结果直接作答。
3. 发送 **查询不存在的订单**。应得到 HTTP 200，`lookup_order` 的结果为 `found: false`。
4. 发送 **空消息** 和 **不存在的会话**。应分别得到 HTTP 400 和 404。第一条会话请求尚在执行时，用同一个 `sessionId` 并行发送第二条，第二条会收到 HTTP 409。

模拟订单 `A1002` 的状态是待发货，预计送达日期为空。可以在 Postman 中修改查询内容，观察 Agent 如何处理缺失字段。

## 读代码

```mermaid
sequenceDiagram
    participant P as Postman
    participant S as server（控制面 :3000）
    participant R as agent-runtime（数据面 :3100）
    participant H as DeepSeek Harness
    participant M as OpenAI 兼容中转站
    participant T as lookup_order
    P->>S: POST /chat（校验、签发或查会话）
    S->>R: POST /chat {sessionId,message,resume}
    R->>H: run(message)，必要时先 resumeSession
    H->>M: 系统提示词、会话消息、工具 schema
    M-->>H: 请求执行 lookup_order
    H->>T: 校验参数并执行
    T-->>H: 订单结果
    H->>M: 加入工具结果后请求下一步
    M-->>H: 客服回答
    H-->>R: 最终回答、结束原因、本轮事件
    R-->>S: {kind:done|busy|error,...}
    S-->>P: JSON 响应 + HTTP 状态
```

- **控制面（server）**。`POST /chat` 校验 `message` 和可选的 `sessionId`：带 `sessionId` 时先查注册表（不存在返回 404），不带时签发新 ID 并入库；随后转发到 agent-runtime，把结果映射为 HTTP 状态。[src/server/server.ts](./src/server/server.ts)
- **会话注册表**。server 用内置 `node:sqlite` 在 `server-data/registry.sqlite` 建一张 `sessions` 表，只记录 `id`、`owner_id`、创建与更新时间，是“会话存不存在”的权威。[src/server/registry.ts](./src/server/registry.ts)
- **运行时客户端**。server 到 agent-runtime 是一段薄薄的 HTTP 调用，校验返回结构，把不可达或异常统一交给上层映射。[src/server/runtime-client.ts](./src/server/runtime-client.ts)
- **两个进程的契约**。请求/响应 schema 与错误码集中定义，两边共用，保证 server 和 agent-runtime 不会各自漂移。[src/shared/contract.ts](./src/shared/contract.ts)
- **数据面（agent-runtime）**。对外只暴露一个内部 `POST /chat`，持有 DSH 子进程、执行会话、掌握忙闲。系统提示词规定先查订单再陈述事实，允许追问复用已有结果。[src/runtime/server.ts](./src/runtime/server.ts) · [src/runtime/agent.ts](./src/runtime/agent.ts)
- **Harness 的职责**。入口使用 `sdk-minimal` 和项目启动补丁。SDK 通过子进程的标准输入输出与 DSH 通信，DSH 负责拼装模型请求、执行模型选中的工具、把工具结果加入下一步请求并持久化会话。补丁停用默认文件和终端工具，以及额外的会话日志和插件清单上传。[src/runtime/agent.ts](./src/runtime/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **模型路由**。`agent.ts` 校验 `.env`，并把配置交给 DSH 子进程。启动补丁通过 `llm-pi-ai` 注册 `openai-relay`，DSH 使用这条路由向中转站发出模型请求。`request/header` 里的 `provider` 是 `openai-relay`，`model` 是 `OPENAI_MODEL` 的值。[src/runtime/agent.ts](./src/runtime/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **恢复与并发**。路由到数据面内，第一次收到某个已有 ID 时调用 `resumeSession`，从 DSH 会话存储中恢复历史。相同 ID 同时只能跑一轮，不同 ID 可以并行。忙闲由 agent-runtime 掌握（`busy` → server 映射 409）。会话历史由 DSH 的 JSONL 存储管理。[src/runtime/agent.ts](./src/runtime/agent.ts)
- **执行事件**。HTTP 返回中保留实际 DSH 序号 `seq`，用 `callId` 对齐 `tool/call` 和 `tool/result`。`request/header` 在请求头写入或变化时出现。显示的事件是投影，因此序号可能跳跃。模型推理文本和原始请求载荷留在响应之外。[src/runtime/events.ts](./src/runtime/events.ts)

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
| `502` | `error.code = AGENT_TURN_FAILED` 或 `HARNESS_ERROR`。后者覆盖 agent-runtime 不可达、会话恢复失败或执行抛错。如果 DSH 返回了这一轮的结束原因，`AGENT_TURN_FAILED` 还会附上 `finishReason` 和可用事件。 |

## 验证记录

`bun run check`（`tsc --noEmit && oxlint && oxfmt --check`）已通过类型、Lint 和格式检查。拆分后的两个进程已做端到端冒烟测试：HTTP 400（空消息）、404（不在注册表的会话）、200（新会话查 A1001 → 已发货）、200（重启无关的续聊查 A1002 → 待发货）均按预期返回，`sessionId` 在两轮间保持一致。