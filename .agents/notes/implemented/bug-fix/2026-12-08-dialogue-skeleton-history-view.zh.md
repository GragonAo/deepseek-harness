# Agent Note：对话骨架历史视图让用户提问在推理窗口限幅之外仍恒显

Status: implemented

[English](2026-12-08-dialogue-skeleton-history-view.md) | 中文

## 问题

多租户聊天前端（ai-zhba `ruoyi-web`）重建会话时从尾页往前翻 `session.history`，把事件折叠成一轮一个助手气泡（推理折进思考链）。为限内存设了 `HISTORY_MAX_EVENTS = 20_000` / `HISTORY_MAX_PAGES = 50` 上限。宿主按追加来源消息条数分页，一个长回合自己就贡献上百条 `assistant/message` 推理步。长会话第一页就超事件上限，往前翻在到达头部之前就停——用户首问（seq 0 附近的 `user/message`）落在加载窗口外，从转写里消失。读者看到半空的页面（推理都折着）却找不到自己发的话。

## 决策

`session.history` 增加 `skeleton: true` 视图。返回整份日志的对话骨架——每个 `turn/start`/`turn/end`、用户自己的 `user/message`（`source.kind === 'user'`）、各轮最终 `assistant/message`（回答正文）——省略中间推理步与流式 chunk。骨架体量小、不分页（`hasMore: false`）。前端首屏取一次，与限幅后的推理窗口按 `seq` 去重合并，于是无论事件上限把窗口停在哪，每句用户提问与最终回答都在场。推理明细仍只渲染窗口这一段。

## 考虑过的替代

**把消息页 cut 圆整回所在回合 turn/start。** 否决：同时含头部用户提问与尾部的连续窗口必须覆盖整回合，单长回合会装几万事件——正是事件上限要避免的开销，且抹掉了回合内推理分页。

**抬高或去掉前端事件上限。** 否决：上限界住四万事件会话的浏览器与宿主内存；去掉会 reintroduce 它为之而加的堆压。

**配额只数用户消息。** 仍会装载锚点之间的推理、在到达头部前撞同一事件上限；骨架必须是独立的、廉价的整份读。

## 后果

用户↔助手对话首屏恒显，对齐云端厂商模式（对话骨架为主、推理为折叠附属层）。骨架读在打开时 inspect 整份日志一次（传输小）；推理窗口仍限幅。骨架读失败 fail-soft——窗口照常渲染而非整页空白。

## 测试

`packages/host/apiproxy/tests/api-proxy-history-delta.spec.ts` 加用例：骨架保留回合边界、用户提问与回合最终回答，省略中间推理步，`hasMore: false`。

ai-zhba `src/api/dsh/session.test.ts` 加骨架合并用例：窗外用户提问被补回并按 seq 排序、重叠事件去重、`tailOnly` 跳过骨架。

## 相关

- 前端事件上限（`HISTORY_MAX_EVENTS`）是本视图补充的性能界；上限保留，骨架保证对话锚点在其之外仍存活。