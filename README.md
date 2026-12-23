# DeepSeek Harness 订单 Agent

这是一个独立的 TypeScript HTTP 后端，拆成两个独立进程：

- **server（控制面）**：只做会话调度、会话注册表、HTTP 状态码映射和 SSE 转发。它不启动 DSH 子进程、不持有模型配置。
- **agent-runtime（数据面）**：通过 DeepSeek Harness SDK 启动本地 DSH 子进程，调用 OpenAI 兼容中转站上的模型，并通过 `lookup_order` 查询两笔模拟订单。

用 Postman 可以观察模型请求、工具执行、最终回答、会话恢复、`POST /chat/stream` 的流式输出，以及用 `GET /sessions/:sessionId/messages` 读回历史消息。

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
bun run start:runtime   # 终端 1：http://127.0.0.1:3100（/chat、/chat/stream）
bun run start            # 终端 2：http://127.0.0.1:3000（/chat、/chat/stream）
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
2. 发送 **流式查询 A1001**（`POST {{baseUrl}}/chat/stream`）。它开启一个新会话，不会改写 Collection 变量 `sessionId`。在 Postman 响应区观察 SSE：第一帧是 `session`，带新的 `sessionId`；中间是若干 `event` 帧（`turn/start`、`step/start`、`assistant/message`、`tool/call`、`tool/result`、`turn/end` 等）；最后一帧是 `done`，`answer` 应包含已发货和 `2026-12-08`。先调用工具的 step 与最后回答的 step 各有一条 `assistant/message`，它们在该 step 完整生成后才到达，不是逐字输出。
3. 在两个终端按 **Ctrl+C** 关掉两个进程，再按上面顺序重新 `bun run start:runtime`、`bun run start`。发送 **重启后追问送达日期**。请求只给出“那什么时候送到？”，沿用原 `sessionId`，回答应包含 `2026-12-08`。也可以先不重启发送一次，再重复这个步骤。模型可以使用历史中的工具结果直接作答。
4. 发送 **查询会话历史**（`GET {{baseUrl}}/sessions/{{sessionId}}/messages`，无请求体）。应得到 HTTP 200：`messages` 按轮次排列，每项有 `role`、`content`、`turn`；第一条是用户消息（“查一下订单 A1001 的状态”），最后一条是助手对“那什么时候送到？”的回答，包含 `2026-12-08`。响应里没有系统提示词、运行时注入、推理文本、工具调用或结果，也没有 `usage`。
5. 发送 **查询不存在的订单**。应得到 HTTP 200，`lookup_order` 的结果为 `found: false`。
6. 发送 **空消息** 和 **不存在的会话**。应分别得到 HTTP 400 和 404。第一条会话请求尚在执行时，用同一个 `sessionId` 并行发送第二条，第二条会收到 HTTP 409。`/chat/stream` 也遵守这些状态码：例如新会话的流式请求还在推流时，用同一 `sessionId` 再发请求，会在流开始之前收到 409 JSON。历史接口也校验会话：格式非法的 ID 返回 400，不在注册表的 ID 返回 404，agent-runtime 不可达时已登记的会话返回 502。

模拟订单 `A1002` 的状态是待发货，预计送达日期为空。可以在 Postman 中修改查询内容，观察 Agent 如何处理缺失字段。

## 读代码

批量路径（`POST /chat`）：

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

流式路径（`POST /chat/stream`）：先走同样的校验与会话解析，再由 agent-runtime 把 `session.run` 实时收到的会话事件逐帧写出。

```mermaid
sequenceDiagram
    participant P as Postman
    participant S as server（控制面 :3000）
    participant R as agent-runtime（数据面 :3100）
    participant H as DeepSeek Harness
    P->>S: POST /chat/stream {message, sessionId?}
    S->>R: POST /chat/stream {sessionId, message, resume}
    Note over R: 抢占忙闲，必要时先 resumeSession<br/>失败仍是 JSON + 状态码（409/502）
    R-->>S: 200 text/event-stream，首帧 session
    S-->>P: data: {"type":"session","sessionId":"…"}
    R->>H: session.run(message, { onNotification })
    loop 每个会话事件
        H-->>R: session.event 通知
        R-->>S: data: {"type":"event","event":{…}}
        S-->>P: 逐帧转发（空闲 15 秒写 : ping 注释）
    end
    H-->>R: RunResult（含 finishReason）
    R-->>S: data: {"type":"done",…} 或 {"type":"error",…}
    S-->>P: 转发终止帧
```

- **控制面（server）**。`POST /chat` 校验 `message` 和可选的 `sessionId`：带 `sessionId` 时先查注册表（不存在返回 404），不带时签发新 ID 并入库；随后转发到 agent-runtime，把结果映射为 HTTP 状态。`POST /chat/stream` 校验后把请求转发到 agent-runtime 的 `/chat/stream`，拿到流后逐帧写 SSE。[src/server/server.ts](./src/server/server.ts)
- **会话注册表**。server 用内置 `node:sqlite` 在 `server-data/registry.sqlite` 建一张 `sessions` 表，只记录 `id`、`owner_id`、创建与更新时间，是“会话存不存在”的权威。[src/server/registry.ts](./src/server/registry.ts)
- **运行时客户端**。server 到 agent-runtime 是一段薄薄的 HTTP 调用，校验返回结构，把不可达或异常统一交给上层映射。[src/server/runtime-client.ts](./src/server/runtime-client.ts)
- **两个进程的契约**。请求/响应 schema 与错误码集中定义，两边共用，保证 server 和 agent-runtime 不会各自漂移。[src/shared/contract.ts](./src/shared/contract.ts)
- **数据面（agent-runtime）**。对外暴露内部 `POST /chat` 和 `POST /chat/stream`，持有 DSH 子进程、执行会话、掌握忙闲。系统提示词规定先查订单再陈述事实，允许追问复用已有结果。[src/runtime/server.ts](./src/runtime/server.ts) · [src/runtime/agent.ts](./src/runtime/agent.ts)
- **Harness 的职责**。入口使用 `sdk-minimal` 和项目启动补丁。SDK 通过子进程的标准输入输出与 DSH 通信，DSH 负责拼装模型请求、执行模型选中的工具、把工具结果加入下一步请求并持久化会话。补丁停用默认文件和终端工具，以及额外的会话日志和插件清单上传。[src/runtime/agent.ts](./src/runtime/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **模型路由**。`agent.ts` 校验 `.env`，并把配置交给 DSH 子进程。启动补丁通过 `llm-pi-ai` 注册 `openai-relay`，DSH 使用这条路由向中转站发出模型请求。`request/header` 里的 `provider` 是 `openai-relay`，`model` 是 `OPENAI_MODEL` 的值。[src/runtime/agent.ts](./src/runtime/agent.ts) · [order-agent.patch.yml](./order-agent.patch.yml)
- **恢复与并发**。路由到数据面内，第一次收到某个已有 ID 时调用 `resumeSession`，从 DSH 会话存储中恢复历史。相同 ID 同时只能跑一轮，不同 ID 可以并行。忙闲由 agent-runtime 掌握（`busy` → server 映射 409）。会话历史由 DSH 的 JSONL 存储管理。[src/runtime/agent.ts](./src/runtime/agent.ts)
- **执行事件**。HTTP 返回中保留实际 DSH 序号 `seq`，用 `callId` 对齐 `tool/call` 和 `tool/result`。`request/header` 在请求头写入或变化时出现。显示的事件是投影，因此序号可能跳跃。模型推理文本和原始请求载荷留在响应之外。批量路径每批新建一个 `createEventProjector`；流式路径整轮共用一个，因此 `tool/result` 能从之前的 `tool/call` 取回工具名。[src/runtime/events.ts](./src/runtime/events.ts)
- **流式输出（SSE）**。`agent.chatStream` 在 `session.run(message, { onNotification })` 的回调里把 `session.event` 逐个投影并立即 `onFrame`，`done` 帧携带 `answer` 与 `finishReason`。如果 `run` 的 `finishReason` 不是 `completed`，发 `AGENT_TURN_FAILED` 的 `error` 帧；抛错则发 `HARNESS_ERROR` 的 `error` 帧，二者的 `error` 帧都是终止帧。server 用 `SseWriter` 串行化写帧：客户端断开后写入变成 no-op，但 server 继续把 runtime 的流读完，所以本轮不会被取消，结束后照常 `registry.touch`。如果 runtime 提前断流或发来无法识别的帧，server 补发一条 `HARNESS_ERROR` 的 `error` 帧。SSE 空闲 15 秒写一条 `: ping` 注释保活。[src/runtime/agent.ts](./src/runtime/agent.ts) · [src/runtime/server.ts](./src/runtime/server.ts) · [src/server/runtime-client.ts](./src/server/runtime-client.ts) · [src/server/server.ts](./src/server/server.ts) · [src/shared/sse.ts](./src/shared/sse.ts)
- **会话历史（只读）**。`GET /sessions/:sessionId/messages` 不调用模型。server 先查注册表（查不到 404），再把同一个 `sessionId` 转给 agent-runtime 的 `GET /sessions/:sessionId/messages`。runtime 在 `ORDER_AGENT_DSH_HOME/sessions/<projectKey>/<sessionId>/` 下寻找版本号最高的 `session.v<N>.jsonl`，逐行解析：只保留 `source.kind === "user"` 的 `user/message`，以及 `assistant/message` 里 `content` 的 `text` 块，用 `turn/start` 给用户消息补轮次，并记录最后的 `session/title`；`reasoning`、`tool-call`、`stream`、`usage`、`runtime-context` 和系统消息都不进入响应。没有任何 DSH 日志时返回空 `messages`；正在追加中的末尾半行会被忽略。[src/runtime/history.ts](./src/runtime/history.ts) · [src/runtime/server.ts](./src/runtime/server.ts) · [src/server/server.ts](./src/server/server.ts)
- **为什么不是逐 token**。SDK 0.3.0-rc.2 公开的实时观察点是 `onNotification` 里的 `session.event` 通知；`assistant/message` 是整个 step 的模型输出生成完毕后才落盘的事件，所以流式粒度是“会话事件”（step 开始/结束、工具调用/结果、消息完成），不是逐字打字。若要逐 token，需要把 DSH 内部未通过 SDK 转发的 `agent/assistant-stream` 帧接出来，这超出了当前方案。[src/runtime/agent.ts](./src/runtime/agent.ts)

## HTTP 合约

首次请求只传 `message`。续聊再附上前次响应的 `sessionId`。`POST /chat` 与 `POST /chat/stream` 共用这个请求体。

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

`POST /chat/stream` 在开始推流后返回 `200` 和 `Content-Type: text/event-stream`。每帧是 `data: {...}`，帧之间空一行：

| `type` | data |
| --- | --- |
| `session` | `{"type":"session","sessionId":"session-…"}`。第一帧。 |
| `event` | `{"type":"event","event":{…}}`。与 `/chat` 响应 `events[i]` 同形。 |
| `done` | `{"type":"done","sessionId":"…","answer":"…","finishReason":"completed"}`。正常结束的最后一帧，不再重复 `events` 数组。 |
| `error` | `{"type":"error","error":{"code":"AGENT_TURN_FAILED"或"HARNESS_ERROR","message":"…","finishReason":"…"?}}`。失败时的最后一帧：本轮 `finishReason` 不是 `completed` 时为 `AGENT_TURN_FAILED`（有值时会带 `finishReason`）；执行抛错、Runtime 断流或返回坏帧时为 `HARNESS_ERROR`。 |

流开始之前就能判定的错误仍走普通 JSON 和上面的状态码（400 / 404 / 409 / 502），不会进入 SSE。流开始后 HTTP 状态已是 200，错误只能由 `error` 帧表达。SSE 空闲 15 秒会收到一条 `: ping` 注释。客户端断开连接不会取消本轮，服务端也不提供断线重连补发。

### 读取会话历史

`GET /sessions/:sessionId/messages` 没有请求体，只读地恢复会话里可见的聊天记录。server 先查会话注册表，再让 agent-runtime 读取这份会话的 DSH 日志。

| HTTP | 响应 |
| --- | --- |
| `200` | `{ sessionId, title, messages }`。`title` 是 DSH 会话标题，没有时为 `null`；`messages` 按日志顺序排列，每项为 `{ role: "user" \| "assistant", content, turn }`。注册表有记录但 DSH 还没有日志时，`title` 为 `null`、`messages` 为 `[]`。 |
| `400` | `error.code = INVALID_REQUEST`。`sessionId` 不是 `session-` 加 32 位小写十六进制。 |
| `404` | `error.code = SESSION_NOT_FOUND`。格式有效但不在会话注册表（磁盘上存在同 ID 的 DSH 日志也不会返回）。 |
| `502` | `error.code = HARNESS_ERROR`。会话注册表异常，或 agent-runtime 不可达、历史读取失败。 |

历史只包含真人用户消息（`source.kind === "user"`）和助手消息的 `text` 块；system prompt、`runtime-context` 注入、推理文本、工具调用/结果、`usage` 和流式分片不返回。正在执行的一轮只能读到已经写入日志的事件。runtime 读取或解析日志失败时向 server 返回 500 `HISTORY_FAILED`，server 对外统一映射为 502 `HARNESS_ERROR`。

## 验证记录

`bun run check`（`tsc --noEmit && oxlint && oxfmt --check`）已通过类型、Lint 和格式检查。批量接口的端到端冒烟测试覆盖 HTTP 400（空消息）、404（不在注册表的会话）、200（新会话查 A1001 → 已发货）、200（续聊查 A1002 → 待发货），`sessionId` 在两轮间保持一致。

`POST /chat/stream` 在真实中转站上验证过：新会话查询 A1001 时，约 0.15 秒收到 `session` 首帧，约 2.7 秒收到 `tool/call` / `tool/result`，约 4.1 秒收到 `done`（`answer` 含 `2026-12-08`）；同会话并发的第二条请求收到 409 JSON；重启 agent-runtime 和 server 后用原 `sessionId` 追问，`resumeSession` 生效并再次收到 `done`；客户端在收到 `session` 帧后断开，本轮仍继续执行，结束后注册表的 `updated_at` 有更新，再用同一会话追问能正常完成。另用本地 mock runtime 覆盖了流开始前的 409/502 JSON、提前断流补发 `HARNESS_ERROR` 帧、坏帧补发错误帧、`AGENT_TURN_FAILED` 原样转发、空闲 15 秒的 `: ping`（独立一帧）以及 runtime 不可达返回 502 JSON。

`GET /sessions/:sessionId/messages` 已用真实数据验证：对 8 轮的 `session-b627…` 返回 200、`title` 为 `A1002`、16 条带 `turn` 的 `user`/`assistant` 消息，首条内容是 `A1002`，末条是 turn 8 的助手回答；`runtime-context` 注入、只含 reasoning 与 tool-call 的 step、`stream` 和 `usage` 都没有进入消息。直连 runtime 的结果与经过 server 的结果一致；磁盘上有 DSH 日志但不在注册表的会话返回 404；非法 `sessionId` 返回 400；停掉 agent-runtime 后已登记会话返回 502 `HARNESS_ERROR`，未知会话仍返回 404。另用合成 JSONL 覆盖了只取 text 块、`runtime-context` 过滤、最高版本日志选择、缺失日志返回空历史、中间坏行报错以及末尾半行忽略。`tsc --noEmit`、`oxlint --type-aware --deny-warnings src`、`oxfmt --check src` 通过。
