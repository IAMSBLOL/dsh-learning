# DSH 会话事件（Session Events）完全参考

> 版本依据：`@deepseek-ai/dsh-session@0.2.2-rc.5` + `@deepseek-ai/dsh-llm@0.2.2-rc.5` + `@deepseek-ai/dsh-sdk-client@0.2.2-rc.5`。
> 权威来源：`@deepseek-ai/dsh-session` 包 `lib/types/types.d.ts` 中的 `SessionEventMap` 接口。

## 1. 什么是会话事件

DSH 把一次 Agent 交互的所有事实记录为一条 **append-only 的事件日志**（event log）。模型看到的消息历史（message history）不是独立存储的，而是**从事件日志派生**出来的。事件日志才是会话的「source of truth」。

一条事件（`SessionEvent`）的通用信封：

```ts
type SessionEvent = {
  type: string;        // 事件类型（可辨识联合的键）
  seq: SessionSeq;     // 会话内单调递增的序号
  time: number;        // Unix epoch 毫秒
  data: {...};         // 该类型的载荷（每个类型不同）
  surfaceOp?: 'append' | { op: 'replace'; startSeq; endSeq }; // 仅 surface 事件
  sourceEventSeqs?: SessionSeq[];                            // 仅 surface 事件（assistant/message 除外）
  ignorable?: true;    // 任意事件可带：未知类型可安全跳过的标记
};
```

## 2. 完整事件清单（核心 14 种）

事件词汇表由 `SessionEventMap` 定义。所有核心事件如下：

### 2.1 生命周期边界（turn / step）

| 类型 | data 形状 | 含义 |
| --- | --- | --- |
| `turn/start` | `{ turn: number }` | 一轮（turn）开始 |
| `turn/end` | `{ turn: number; reason: TurnEndReason }` | 一轮结束，`reason.kind` 给出结束原因 |
| `step/start` | `{ turn: number; step: number }` | 一步（step）开始：一次模型调用 + 它请求的工具执行 |
| `step/end` | `{ turn: number; step: number }` | 一步结束 |

### 2.2 消息事件（surface 事件，进入模型可见关系）

这 5 类是「surface 事件」——会产生 LLM 消息、能出现在有序 surface 上。

| 类型 | data 形状 | 消息角色 |
| --- | --- | --- |
| `user/message` | `UserMessage`（data 直接就是消息，无 turn/step 包装） | user |
| `developer/message` | `{ turn; step; message: DeveloperMessage; headerSeq? }` | developer |
| `system/message` | `{ turn; step; message: SystemMessage }` | system |
| `assistant/message` | `{ turn; step; message: AssistantMessage; stream; usage?; interrupted? }` | assistant |
| `tool/result` | `{ turn; step; message: ToolResultMessage; error?; meta? }` | tool |

### 2.3 工具调用

| 类型 | data 形状 | 含义 |
| --- | --- | --- |
| `tool/call` | `{ turn; step; callId; name; arguments }` | 模型请求调用一次工具；`arguments` 是模型产生的**原始 JSON 字符串**（未解析） |

### 2.4 请求头 / 路由上下文

| 类型 | data 形状 | 含义 |
| --- | --- | --- |
| `request/header` | `{ header: EpochHeader; reason; startsSeries? }` | 下一次请求的完整快照；只进日志，不进 message surface |
| `request/context` | `RequestContext` | 路由元数据；仅在路由/容量/系统提示更新模式变化时记录 |

### 2.5 尝试 / 种子边界

| 类型 | data 形状 | 含义 |
| --- | --- | --- |
| `assistant/attempt` | `{ turn; step; stream }` | 一次**未提交 surface 消息**的模型尝试（失败/重试/取消/流错误），保留原始流但不伪造模型可见历史 |
| `session/end-seed` | `{ inherited?: true }` | 分离「继承/恢复的历史」与「之后生命周期自有的工作」；log-only 标记 |

## 3. 扩展命名空间

- **`plugin:` 记录**：`plugin:${string}`（`plugin:` 后跟斜杠分隔的小写字母/数字/`.`/`_`/`-` 段）。实验性插件的独立命名空间，**不进** `SessionEventMap`，进入 `PluginRecordMap`。
- **`SessionEventMap` 是 merge-extensible**：插件通过 module augmentation 往里面加新事件类型。

## 4. Surface vs log-only

`SurfaceEventType`（仅这 5 类能进入模型可见 surface）：

```
'system/message' | 'developer/message' | 'user/message' | 'assistant/message' | 'tool/result'
```

区别：

- surface 事件才有 `surfaceOp` 和 `sourceEventSeqs`（用于表面重排/replace，如压缩 compaction）。
- `assistant/message` 内嵌自己的 `stream`，所以**禁止** `sourceEventSeqs`。
- 其余事件（边界标记、attempt、request/header 等）是「仅日志」事件，永远不带 surface 元数据——这是**编译期**强制约束。

## 5. 关键子类型

### 5.1 `TurnEndReason`（turn 结束原因，7 种）

| kind | 载荷 | 含义 |
| --- | --- | --- |
| `completed` | — | 正常完成 |
| `aborted` | `reason: TurnEndCancelCause` | 被取消 |
| `blocked` | — | 阻塞 |
| `error` | `error: LlmFailure` | 出错（结构化失败） |
| `max-tokens` | — | 至少一步达到输出 token 上限 |
| `interrupted` | — | 崩溃孤儿 turn 事后补的关闭标记；**loop 不实时发** |
| `forked` | — | fork 种子构造时补的关闭标记；**loop 不实时发** |

### 5.2 `TurnEndCancelCause`（取消原因）

| kind | 含义 |
| --- | --- |
| `user` | 用户取消 |
| `parent` | 父级取消 |
| `hook` | 钩子取消，带 `reason: string` |
| `disposed` | 资源销毁 |
| `legacy` | 旧版粗粒度记录的兼容值 |

### 5.3 `RequestHeaderReason`（request/header 快照追加原因）

| 值 | 含义 |
| --- | --- |
| `initial` | 日志第一份 header（新对话） |
| `resume` | 重启/fork 种子后 loop 实例的第一个请求 |
| `change` | 之后的请求用了不同的 header |
| `series` | 相同的 header 开始了一个显式异的消息系列 |

### 5.4 `EpochHeader`（request/header 的内容）

```ts
interface EpochHeader {
  config: LlmCallConfig;               // provider / model / reasoning effort / 采样参数
  adapterDefaults?: LlmCallConfigAdapterDefaults; // 实际 adapter 生效的默认值
  tools?: ToolSchema[];                 // 组装的工具 schema；无工具请求则缺省
  system?: never;                       // 已退役：system prompt 走 system/message 事件
}
```

### 5.5 `RequestContext`（request/context 的内容）

```ts
interface RequestContext {
  provider: string;
  model: string;
  contextWindow?: number;       // 最大上下文 token 数（如声明）
  systemPromptUpdate?: SystemPromptUpdate; // 路由是否读最新 system 消息作为有效 system prompt
}
```

## 6. 一次 turn 里事件怎么流（典型顺序）

```
turn/start            (turn N)
  step/start          (turn N, step 0)
    request/header    ← 下一步请求的完整快照（log-only，在派发前落盘）
    request/context   ← 路由元数据（变化时才记，不参与请求重建）
    system/message    ← surface node 0（渲染的 system prompt）
    user/message      ← 人类输入 / agent.inject() 注入 / 目标续轮
    assistant/message ← 模型回复（内嵌 stream + usage）
    tool/call         ← 模型请求调用工具（原始 arguments JSON 字符串）
    tool/result       ← 工具结果（isError + error.code）
    ...（同一个 step 内可有多个 tool/call + tool/result，一个 turn 可有多个 step）
  step/end
turn/end              (turn N, reason.kind)
```

关键点：

- `turn/end` 的 `reason.kind` 给出结束原因（见 5.1）。
- `assistant/attempt` 出现时，说明模型这次尝试**没有**产出 surface 消息（失败/取消/重试/流错误）。
- `request/header` 是「下一次请求」的快照，取**最新**一份即可重建请求头。

## 7. 对应消息角色（dsh-llm 的 `Message`）

每个 surface 事件里的 `message` 是 `@deepseek-ai/dsh-llm` 的消息类型，按 `role` 判别：

| 事件 | 消息类型 | role | source.kind |
| --- | --- | --- | --- |
| `user/message` | `UserMessage` | `user` | 任意生产者 |
| `developer/message` | `DeveloperMessage` | `developer` | — |
| `system/message` | `SystemMessage` | `system` | `system-prompt` |
| `assistant/message` | `AssistantMessage` | `assistant` | `model` |
| `tool/result` | `ToolResultMessage` | `tool` | `tool` |

`MessageBase` 共用字段：`id: MessageId`、`content: readonly ContentBlock[]`、`source: MessageSource`。

`ToolResultMessage` 额外带 `toolCallId`（回答哪个 tool/call）和 `isError?`（是否失败）——这正是 `events.ts` 里读 `message.toolCallId` / `message.isError` / `message.content` 的依据。

`MessageSource.kind` 词汇：`user` / `model` / `tool` / `system-prompt`（merge-extensible，插件可加）。

## 8. 兼容与扩展机制

- **`KNOWN_SESSION_EVENT_TYPES`**：本 build 理解的全部事件词汇。持久化读路径**拒绝**解释集合外的类型，除非事件带了 `ignorable` 标记——防止把「新版本写的事件」误读成空导致重建出错误会话。
- **`ignorable` 标记**：写者只在「纯信息性记录、丢失不影响重建」时置 `true`。默认是「required」（不写标记）——宁可过度拒绝，也不静默重建一个被阉割过的会话。
- **`plugin:` 命名空间**：实验性插件的记录，不混入核心 `SessionEventMap`。

## 9. 与 SDK 通知（notifications）的区别

`RunResult` 有两个并行的字段，不是一回事：

```ts
interface RunResult {
  sessionId: string;
  finalResponse: string;
  finishReason: string | null;
  events: SessionEvent[];          // ← 会话事件日志（本文档主题）
  notifications: HarnessNotification[]; // ← JSON-RPC 通知（method + params），另一套机制
}
```

`src/events.ts` 里的 `summarizeEvents` 只消费 `events`（`SessionEvent[]`），处理的是会话事件，不是通知。

## 10. 学习实践建议

1. 对照 `src/events.ts` 的 switch：它已经覆盖了 9 种核心事件，缺的 5 种是 `user/message`、`developer/message`、`assistant/attempt`、`request/context`、`session/end-seed`（它们走 `default` 分支被过滤）。
2. 真跑一次 `harness.run()`，把 `RunResult.events` 原样 `JSON.stringify` 打印出来，能直观看到第 6 节的顺序。
3. 字段名脑内对齐一次：`events[i].data.turn` / `.step` / `.callId` / `.name` / `.arguments`、`turn/end` 的 `data.reason.kind`、`request/header` 的 `data.header.config.provider/model`。