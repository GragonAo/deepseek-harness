# @deepseek-ai/dsh-tenant-fs-http

多租户文件面（`ctx.tenantFsHttp`）：把当前 (租户, 用户) 的五个宿主目录合成一个字节通道。上层业务按「作用域 + 路径」读写服务器上的真实文件，不必知道 DSH 把它们放在哪个目录、更不必变成沙箱里的进程；模型下一轮读同一个路径时看到的正是业务侧刚写进去的那份字节。

它注入 `tenantAuth` 与 `tenants`：每个请求先认证凭据、再按成员身份解析出 (租户, 用户)，然后才解析路径。存在 `webServer` 时它注册一条 `prefix` 路由（默认 `/files`）；不存在时（headless、测试）仍然以 `fetch` 形式为进程内调用者服务。

整个请求跑在 `@deepseek-ai/dsh-tenant` 的共享入口观察器（`observeFetchRequest`）里，与业务面 `/api` 同一条链路：采纳或新发 `x-request-id`、进入 id 作用域、记 `request.start` 与 `request.end` 两行访问日志（结束行带状态、耗时与 `tenant=`/`user=`），并把 id 回写在响应头上。状态决定严重级（5xx→`error`、4xx→`warn`、其余→`info`），所以一次 404 的缺文件同样留得下记录。

## 路径与作用域

| 作用域 | 宿主目录 | 沙箱 | 可写 |
|---|---|---|---|
| `session` | `<workspaceRoot>/users/<subject>/sessions/<sessionId>` | `/sessions/<sessionId>` | 是 |
| `user` | `<workspaceRoot>/users/<subject>/work` | `/workspace` | 是 |
| `case` | `<workspaceRoot>/work` | `/case` | 否 |
| `global` | `<usersRoot>/<subject>/work` | `/global` | 见 `writableScopes` |
| `system` | `<systemRoot>` | `<systemRoot>`（同路径） | 见 `writableScopes` |

请求形状是 `GET|HEAD|PUT|DELETE /files/<scope>/<path>`，会话作用域把会话 id 写成第一段：`/files/session/<sessionId>/notes.md`。默认只有 `session` 与 `user` 接受写：其余三个是部署的读侧——案件与全局工作目录由业务侧写入、系统树由运维写入——写它们答 `403 file-readonly`，而不是静默失败。

一个部署若把某个跨案件资产交给主体自己维护（报告模板就在 `global/` 下），在 `writableScopes` 里列出那个作用域即可，不必另开一条通道：列出之后该作用域的 `PUT`/`DELETE` 与 `user` 同权，未列出的仍是 `403`。表的可写列说的是**业务侧经本面**能不能写；沙箱侧能不能写 `/case` 与 `/global` 由 `caseReadOnly`/`usersReadOnly` 决定，是另一件事——放开 `global` 不会让沙箱里的模型获得写权。

`GET /files/<scope>?path=<dir>` 列目录，返回 `{ scope, path, writable, entries }`：每个文件条目带 `size`、`modifiedAt` 与它的 `etag`，因此前端点开一个文件就能直接读、改、带 `If-Match` 写回，不需要先发一次 `HEAD`。写入过程中的临时文件（`.<name>.dsh-tmp.<hex>`）不出现在清单里。

路径段按 URL 编码送：中文与空格写成 `%XX`（`/files/user/案子报告%EF%BC%882026%EF%BC%89.docx`），服务端逐段解码后在校验段名之前不接受原始非 ASCII 字节。字面文件名不做任何改写（不转拼音、不去括号），所以宿主目录里看到的正是业务侧调用时用的那个名字。

## 方法

| 方法 | 语义 | 成功应答 |
|---|---|---|
| `GET` | 读一个文件的字节，或列一个目录 | `200` + 字节（`etag`、`last-modified`、`content-type`、`content-length`）；`304` 且无正文当 `If-None-Match` 命中当前版本 |
| `HEAD` | 只取头部 | `200` + 同样的头部、无正文 |
| `PUT` | 写一个文件的字节 | `200` + `{ scope, path, size, etag }` |
| `DELETE` | 删一个文件（不删目录） | `200` + `{ scope, path, removed: true }`；文件不存在答 `404 file-not-found`，是目录答 `409 file-is-directory` |

写入先落到同目录的临时文件、再 `rename` 就位：读者看到的要么是旧版本、要么是新版本，不会是写了一半的文件；中断的写不会在清单里留下残留条目。

## 版本与并发

`ETag` 由文件的大小与纳秒级修改时间导出（`"<size>-<mtimeNs>"` 的十六进制），任何一次写都会改变它——临时文件改名就位也会改变修改时间。

- **`If-Match`** 是写入的前置条件：与当前版本一致才写；不一致答 `412 file-conflict`，且磁盘上的字节不动。`If-Match: *` 表示「这个文件必须已经存在」。
- **`If-None-Match`** 命中当前版本时 `GET` 答 `304`。

这样一轮编辑就是「读 → 改 → 带 `If-Match` 写回」：两个人同时改同一个文件时，后写的那个拿到 `412` 并重读，而不是悄悄覆盖。ETag 不存在任何表里——文件本身是唯一记录，所以模型那一侧下一次读到的就是这次写入。

用内容摘要也能得到同样的语义，代价是每次 `GET` 都要把文件多读一遍；文件大小与修改时间在「任何一次写都改变它」这一点上与内容摘要等价。

## 授权与围栏

凭据必须是租户作用域的：平台凭据证明不了任何租户，而每个作用域都挂在一条租户记录与一个主体上，所以它答 `401`。认证之后 `ctx.tenants.resolveMember` 校验成员身份，未获准入的主体答 `403`。

每次路径解析都做两层校验：

1. **段名**：空段、`.`、`..`、含路径分隔符或 NUL 的段在碰到文件系统之前就被拒（`400 file-path-invalid`）。百分号编码的斜杠解码后同样落入这一条。
2. **文件系统**：作用域根与目标最近的已存在祖先都过一遍 `realpath`，解析结果必须仍在根内。因此可写目录里种一个指向外部的符号链接也换不到作用域之外的文件——读和写都换不到。

作用域根不存在时答 `503 file-root-missing`，而不是 404：404 会把「部署没建这个目录」说成「这里本来就空」。

## 配置

```yaml
- id: tenant-fs-http
  name: '@deepseek-ai/dsh-tenant-fs-http'
  config:
    path: /files
    usersRoot: /opt/dsh/.dsh/users
    systemRoot: /opt/dsh/.dsh/system
    maxBytes: 67108864
    writableScopes: [session, user]   # 要把 global 交给业务侧维护就写成 [session, user, global]
    createSessionDirs: true           # 业务侧在会话第一条命令之前就往会话目录里写（对话附件上传）
```

`writableScopes` 默认 `[session, user]`，只认五个作用域名：写错一个名字会让插件在装配时抛错，而不是安静地读成「这个作用域仍然只读」。

`createSessionDirs` 默认 `false`：会话目录由会话自己的第一条命令建（沙箱在那条命令里 `mkdir -p /sessions/<会话 id>`），所以写到一条没跑过的会话答 `404 file-session-unknown`。部署若让业务侧在会话跑起来之前就往会话目录里写——最典型的是对话里上传的附件，用户在新会话第一条消息就带文件——把它打开：那次写自己把会话目录建出来，沙箱之后的 `mkdir -p` 看到的是同一层，两边没有第二份约定。会话 id 还得是能当目录名的形状（`sandboxSessionDirOf` 认的那一种），否则答 `400` —— 一个永远不会有会话认领的目录，不该由一次写入造出来。

`path` 默认 `/files`。`usersRoot` 与 `systemRoot` 只决定 `global` 与 `system` 两个作用域：不配就没有那个作用域，请求答 `503 file-scope-unavailable`（`session`、`user`、`case` 三个作用域由租户记录的 `workspaceRoot` 决定，无需配置）。`maxBytes` 默认 64 MiB，同时是 `PUT` 正文与容器内桥接缓冲的上限：这份面面向报告与文档，不是磁盘镜像通道。

## Model Experience

None, as the file surface moves bytes between an authenticated caller and the host directories a subject works in; the model reads and writes those same files through its own file tools, so this carrier registers no token, tool, or prompt content.

#### KV Cache effect

无；本包既不组装也不发送供应商请求。

## Known Limitations and Deferred Work

- **没有 `Range`。** 范围请求与大文件断点续传尚未提供，读一份超过 `maxBytes` 的文件仍然可以（限制只作用于写），但只能整份取。
- **`DELETE` 只删文件，且与 `PUT` 同权。** 目录不递归删除——一份目录里的东西要不要一起没了是业务决定，字节通道不替它决定；写一个作用域的权限就是从中删东西的权限，拆成两套只会让调用方毁掉它不能替换的东西。
- **`PUT` 会在可写作用域里建父目录。** 写 `user/a/b/c.md` 会建出 `a/b`。会话作用域默认更严——会话目录必须已由会话启动创建，否则答 `404 file-session-unknown`，因为写一个文件不该顺带造出一个会话；打开 `createSessionDirs` 之后这一层目录由写入自己建出来（见上文配置一节）。
- **ETag 不是内容摘要。** 它按大小与纳秒级修改时间导出；文件系统不提供纳秒修改时间时（例如某些 FAT 挂载）精度下降，同一时间窗内的两次写可能得到同一个 ETag。要绝对的内容寻址需要每次读取多算一遍摘要。
- **没有审计与配额。** 每次读写只进宿主日志；谁在什么时候改了哪个文件、一个主体能占多少空间，都不在本面记录。
- **`system` 作用域是整个系统树。** 只读，但可读：它包含 `skills/` 与配置，暴露给业务侧是否合适取决于部署；不需要时别配 `systemRoot`，那个作用域就不存在。
