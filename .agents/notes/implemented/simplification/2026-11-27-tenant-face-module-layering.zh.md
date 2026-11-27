# Agent Note: 租户面按层分模块，插件类留在入口文件

Status: implemented

[English](2026-11-27-tenant-face-module-layering.md) | 中文

## Problem

租户面把实现放在入口文件里。三个文件超过一千行，而 `src/index.ts` 当实现用而不是当包的公开面：`tenant/src/index.ts` 把品牌 id、沙箱目录常量、四份 `AsyncLocalStorage` 权威与注册表塞在一个 726 行的文件里，而这几件事在包的 README 里本来就是分条写的；`agent-http/src/console.ts` 1392 行里有 1458 行是一个 `CONSOLE_HTML` 模板字面量，装着运维页面的 CSS 与它 1150 行的浏览器脚本；`fs-http/src/index.ts` 把服务类与十二个纯表示层函数混在一起。读任何一件事都要翻过其余几件，而改一处 ETag 推导会打开一个同时还管认证的文件。

相邻的包早就在用具名模块放实现（`session-telemetry/coordinator.ts`、`storage-postgres/backend.ts`、`container-transport/pty-session.ts`），租户组基本都没跟。

## Decision

**每个被整理的包按层拆，不按功能块拆。** `tenant` 现在分成 `ids`（品牌 id 与分区名）、`layout`（目录约定、沙箱挂载点、会话工作目录）、`authority`（四份请求作用域存储）、`partition`（`ctx.partitionScope`）、`request-trace`、`types`、`errors`。`fs-http` 多出 `config`（默认值与可写作用域校验）与 `representation`（ETag、内容类型、条件请求、响应构造）。`agent-http` 的控制台变成 `console/{styles,script,page,index}`。

**插件类与它的 `Config` 接口继续声明在 `src/index.ts`。** 这不是风格偏好：`scripts/gen-config-catalog.ts` 只把**声明在包入口文件里**的类认作插件，所以把 `TenantRegistry` 挪到 `registry.ts`、`TenantFsHttp` 挪到 `service.ts` 之后，两个包的小节从 `docs/config-catalog.md` 里静默消失了——把类放回入口，小节才回来。这条规则是跑生成器跑出来的，现在每个入口的模块文档都写着它，下一次挪动会响亮地失败。

**控制台页面的拆分逐字节相等。** 样式、浏览器脚本与页面骨架成为三个模块，由 `array.join('\n')` 拼回，所以发出去的文本与单字面量时逐字相同。这个相等当时是对着原始模板的转储比出来的、不是假设的：模板里有九处转义的 `\\`，把**渲染后**的原始内容与拼装结果比对，55,957 个字符完全一致。

**两个容器 provider 也按层拆了。** `container-docker` 多出 `config`（它的 `Config` 与那份超时、空闲、输出默认值）与 `mounts`（绑定挂载参数与挂载源缺失时的诊断）；`container-k8s` 多出 `config`、`mounts`（挂载表、挂载源归一、可写父目录的插入）与 `status`（观测到的状态、它的渲染、`kubectl` 输出的解析）。两个入口都保留插件类，并转发它们此前导出的每一个名字，所以 `container-transport`、`subprocess-container` 与租户服务导入的还是同一个面。

**两个 provider 之间的默认值继续重复。** 二十来个超时与输出常量取值相同，而 `raceAbort` 是一份刻意的镜像——k8s 那一份带着 `jscpd:ignore` 块记录着理由：给它一个共享的家等于把 provider 的生命周期管线塞进传输接缝。抽出常量会遇到同一条反对理由，还会往一个已发布的接缝包上增加公开面，所以重复保持原样，由这份 Note 记下，而不是让代码再吵一遍。

**最后两个过大的文件按同一条规则拆了。** `tenant-app` 的解析器分成 `config/reader`（按路径下钻的 `Reader`、它的错误类型与 `present` 辅助）、`config/env`（固定的环境变量覆盖表）、`config/sections`（每个小节一个 `read<Section>`）、`config/load`（读、解析、覆盖、校验）；`src/config.ts` 只留它的消费方导入的那三个名字。`tenant-questions` 多出 `model`（ask id、结果、待答问题、回执）、`config`（应答期限与它的 `Config`）、`schema`（由活的待答问题拼出的应答载荷 schema）；它的入口保留服务类、方法表、待答表与开放回合的前置判断。

**管理面载体的入口把线协议辅助让了出去。** `agent-http/src/index.ts` 保留载体类，它的八个纯辅助——入站请求头归一、响应重建、按 `sessionId` 寻址的那次读取、`session-not-found` 应答、SSE 帧裁剪与那层按需求驱动的重发流、JSON 错误、`bad-request` 信封——搬进 `wire.ts`。入口从 579 行降到 395 行，没有新增也没有减少任何导出。

**会话存储把三件事交了出去。** `session-persistence-postgres/src/store.ts` 保留 seam 方法与每会话的绑定表，把 `rows.ts`（行↔领域映射、事件编码、索引增量折叠、租户一致性检查）、`schema.ts`（`PostgresSchema`：分区与索引表的幂等物化，记忆化状态归它自己）、`writes.ts`（多行追加与索引 upsert，都跑在调用方事务上）分了出去。入口 533 → 325。

**外部 MCP 插件分成类型、解析与协调三块。** `mcp-external/src/index.ts` 保留插件元数据、`Config`、两层 server 选择、`mountAgent` 与 `apply`；`types.ts` 放导出的类型面，`resolve.ts` 放 `toClientConfig`，`reconcile.ts` 放挂载簿的协调。入口 531 → 262。`Config` 留在入口、挨着它的 schemastery schema：这个名字的纯类型再导出与同名的值导出会冲突（`TS2323`），所以「配置既是类型又是 schema」的插件两样都留在入口 —— 这是「`Config` 优先放 `config.ts`」唯一成文的例外。

**管理服务把文件系统那一摊交给了协作者。** `tenant-admin/src/index.ts` 保留记录这一面——增删改查、启停、成员、用户准入——把目录供给与归档交给 `provisioning.ts`：`provisionTenant`（分区加目录）、`provisionTenantDirectories`（只建目录，给那条「重放持久记录不该再起一次分区」的 hydrate 用）、`provisionDeploymentRoots`、`provisionUserDirectories`、`archiveTenantDirectories`，以及那个私有的跨文件系统搬运。入口从 519 行降到 440 行，不再导入 `node:fs`；hydrate 的行为保持不变，因为「只建目录」那个入口是单独存在的。

**拆分停在类的边界 —— 但有一个例外：有名字的协作者。** 两个容器 provider 的入口（933 与 869 行）与控制台的浏览器脚本（1158 行）保留一个完整的类和一份自包含资产：它们的方法属于同一段生命周期，切到多个文件是用跳转换可读性、并且带来行为漂移的风险。**抽取协作者是另一回事，是允许的**：它有名字、只有一件事、不知道类里别的状态，类委派给它——`tenant-admin/provisioning.ts` 就是这个形状。判据是：抽出来的模块能不能在不提到那个类的情况下描述清楚；`provisionTenantDirectories` 能，`handleTheSecondHalfOfCreate` 不能。

**布局写成一条规则，下一个包不必再发明第五套。** 记在这里是因为租户组没有常设的布局文档，而 `packages/README.md` 属于另一次改动：

- `src/index.ts` 放插件类，以及与类共享改动理由的 `Config`，再加上其余模块的再导出。类**必须**声明在入口：否则 `scripts/gen-config-catalog.ts` 会把包判成 `library`，它的小节就从 `docs/config-catalog.md` 里消失。
- 其余按层命名模块：`config`（配置形态与默认值）、`types`/`model`（只有类型）、`wire`/`representation`/`mounts`/`status`（无 I/O 的纯辅助）、`authority`/`layout`/`partition`（请求作用域与路径约定）、`schema`（校验）。`Config` 可以放在 `config.ts` 再导出——生成器会跟随再导出——这是更推荐的位置，因为入口因此更薄。
- 跨包按包名 import，包内用相对路径并带 `.ts` 扩展名。

**公开面没有变化。** 每个包入口仍然导出此前导出的每一个名字，而此前是模块私有的名字一个都没有变成公开，所以消费方——`tenant-app`、管理面载体、文件面载体、两个 provider 自己的消费方以及全部测试——没有改过任何一处 import。

## Alternatives considered

**把插件类挪进角色模块，并让配置目录生成器跟随再导出。** 这次拒绝，但理由不在优劣：生成器是仓库的一道门禁，别的包依赖它的行为，放开它应当是一次独立的改动、带自己的测试。代价记在下面的推迟项里，本次改为把「类必须在入口」这条约束写进文档。

**按功能切块（例如 `auth/`、`layout/`、`partition/` 各一个文件）。** 拒绝：这些包只有一个服务、一件事，天然的缝是层（配置、纯函数、请求作用域状态、服务），按功能分只会造出各自只装一个小文件的目录。

**不动大文件，只补注释。** 拒绝：抱怨的是可导航性，而注释不会缩短共用同一文件的两件事之间的距离。

**把浏览器脚本再按线协议客户端／状态／渲染拆开。** 推迟而不是拒绝：它现在是一份没有跨模块 import 的独立资产，剩下一千余行对读者的负担已经比原来小，而改造页面的脚本需要先把控制台的行为钉住。

**只导出别的模块真的要用的东西。** 一个声明从私有升为导出，就进入了 `verify-export-jsdoc` 的范围：这次拆分一次性把约 46 个原本私有的声明、以及配置读取器 `Reader` 的全部二十个取值方法，拉进了文档门禁 —— 分层只有在这些声明都带上写明参数与返回的契约 JSDoc 时才算完成。同一条纪律也让 `knip` 保持安静：没有任何 import 的导出会被报成未用，所以只有某个兄弟模块需要的辅助，放到它旁边比导出更合适。

**授权前置只写一处；但重复代码的度量没有下降。** `tenant/src/request-auth.ts` 的 `enterTenantCaller` 拥有「认证 → 把证明不了任何租户的凭据当作缺席 → 解析成员身份 → 把身份记到 trace 上」，两个载体各自传入自己的认证函数（因此本包不依赖认证接缝）与自己的拒绝文案。一次针对死代码的三重扫描没有发现可删的东西：没有未用文件或未用导出（`knip` 对本组报零）、没有任何本包内无人读取的声明、也没有任何一个没有 `this.` 引用的私有成员。这次抽取**没有**缩小 jscpd 报的那对载体克隆——它从 18 行长到 21 行，因为调用形态本身重复——所以收益是「一条规则只有一个家」，而不是克隆数变少。

## Consequences

**换到了：** 租户组里每一个曾经装着不止一件事的入口文件，现在只装一件事：`tenant/src/index.ts` 710 → 183，`fs-http` 638 → 338，`container-docker` 1097 → 869，`container-k8s` 1468 → 933，`tenant-questions` 584 → 323，`tenant-app/src/config.ts` 735 → 12 行的再导出（其下四个具名模块），线协议辅助搬走后 `agent-http/src/index.ts` 579 → 395，目录供给成为协作者后 `tenant-admin/src/index.ts` 519 → 440，会话存储分家后 533 → 325，外部 MCP 插件分块后 531 → 262。运维控制台的页面资产按它是什么来命名。每个模块只有一个改动理由，入口文件读起来是一份公开面加上工具要求的那一个声明。

**代价：** 多出二十六个文件，追踪一次调用时多一层跳转。注释改写成中文并压成契约陈述，所以这次 diff 不是纯搬运——散文是重新写出来的而不是挪过去的，这是一次性的评审成本。

**推迟了：** 上面那份浏览器脚本的拆分，以及两个 provider 重复默认值的抽取。让 `gen-config-catalog` 接受从入口再导出的插件类，后续的包才能走到仓库其余部分用的那种纯再导出布局。

**证据：** `pnpm exec vitest run packages/tenant` → 45 个文件 / 632 条测试通过，与重构前相同，含 `container-docker` 63 条、`container-k8s` 57 条与 `tenant-app` 60 条。八个被动过的项目 `pnpm exec tsc -b` 退出码 0。`pnpm run gen-config-catalog` 报告目录已同步、每个租户面小节都在。`oxlint` 在本次新建的模块上没有任何报告；它在这些包里报的错都在本次没有写过的代码上。
