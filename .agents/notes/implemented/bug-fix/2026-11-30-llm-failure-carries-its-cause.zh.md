# Agent Note: 落盘的 LLM 失败必须带上完整的 cause 链

Status: implemented

[English](2026-11-30-llm-failure-carries-its-cause.zh.md) | 中文

## Problem

171 演示宿主上一个报告生成会话的轮次以 `TRANSPORT` 结束，而会话日志里只记了这一句：

```json
{ "code": "TRANSPORT", "message": "DeepSeek API stream from https://api.deepseek.com failed" }
```

这句话无法据以处置。那次请求在 96 分钟里失败了六次 —— 其中一次跑了 36 分钟、吐出 11,000 条
reasoning 增量 —— 而日志说不出到底是**对端挂断**（`ECONNRESET`）、**路径变哑**（`ETIMEDOUT`）、
**另一端关闭套接字**（`UND_ERR_SOCKET`），还是**应答体提前结束**。这四种是不同的事故、不同的修法，
而它们的区别只存在于那条被落盘记录丢掉的 `cause` 上。

因为缺这一个事实，三个假设接连落空：先猜输出上限，再猜上游对长生成有限制，最后猜网络。每一次都要靠
事后测量排除（那个案件的 `max-tokens` 从未触发、单次尝试最多产出 26 KB 文本、日志里从没出现过
`ECONNRESET`），而那时事故已经凉了。

## Decision

两处改动，都关乎"什么能活到日志里"：

- `normalizeLlmFailure` —— 每个适配器失败都要经过的唯一漏斗 —— 用 `errorChain` 渲染落盘消息，于是
  `failure.message` 是外层那句**加上**链上每一个不同的 cause。它同样作用于"自带 facts"的分支（`LlmError`
  自己的 `failure`），而那条分支此前是直接短路到裸消息的。渲染塌成 `<unrenderable value>` 时回退到
  原始消息，恶意强制转换不得替换掉真实失败。
- DeepSeek 适配器为**应答头到达之后才断的流**保留上游的 `x-request-id` / `x-deepseek-request-id`。
  非 2xx 失败本来就带着它；读到一半断掉的这条没有，因为 `Response` 活在 `request()` 里，而失败是在
  `stream()` 里贴的标签。现在请求号在应答头处读取、在构造失败处附上。

## Alternatives considered

**给 `LlmFailure` 加结构化的 `causeCode` 字段。** 那样看板可以不解析文本就按 errno 分组。暂时否决：
`LlmFailure` 是受 `llm/retry` 不变量校验、并被 SDK 投影镜像的线上类型，而这次事故要回答的问题一句
渲染好的字符串就够了。若分组成为真实需求，这个字段是增量可加的。

**在适配器内部各自丰富消息。** 那样每个适配器都得自己记得拼链，忘了的继续记裸包装 —— 正是产生本笔迹的
那种不对称。漏斗本来就存在，而且它看得见每一次失败。

**把渲染后的链截断到固定预算。** 日志是人在压力下读的、是运维为了追一起事故读的；截断 cause 恰好会对
"携带着最多信息的长链"重现同一个问题。

## Consequences

- `turn/end`、`llm/retry`、重试诊断，以及由失败派生的每一条提示，现在都会说出传输层原因，例如
  `DeepSeek API stream from … failed: terminated: other side closed`。
- 落盘消息变长了；而重复外层消息的 cause 仍然只渲染一次（`errorChain` 会跳过逐字重复）。
- 读到一半断掉的流现在带着上游请求号 —— 那是上游支持人员唯一能用来查这次请求的把手。

## Testing

`packages/llm/llm/tests/adapter-failure.spec.ts` 钉住渲染后的链
（`DeepSeek API stream failed: terminated: other side closed`），以及 `status`、`requestId`、`code`
这些 provider facts 在替换消息后依然保留；恶意强制转换的用例仍然落到原始消息。

`packages/llm/llm-deepseek/tests/adapter.spec.ts` 断言两种传输失败形态的消息里都带 cause，并新增一个
用例：mock 应答设置 `x-request-id`，读到一半关闭时它以 `failure.requestId` 出现。为了让这件事可测，
mock server 增加了按行为设置应答头的能力。

## Related

- [沙箱就绪要等 tool-exec 端口](../bug-fix/2026-11-30-sandbox-ready-waits-for-tool-exec.md) 是同一个
  教训在下一层的样子：那里的传输失败被记成 `TypeError: fetch failed`，errno 被丢弃。
- [错误 cause 链诊断](2026-07-20-error-cause-chain-diagnostics.md) 引入了本笔迹强制用于适配器失败的
  `errorChain` 渲染器；那份覆盖的是报告面，这一份覆盖的是落盘记录。
- [Provider 重试策略](../feature/2026-07-24-provider-retry-policies.md) 依据 `failure.code` 决定重试，
  所以这里只需把消息补全，而不用让它可路由。