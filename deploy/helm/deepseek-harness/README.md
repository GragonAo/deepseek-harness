# deepseek-harness Helm chart

DSH 多租户宿主：一个 Deployment（`dsh-tenant-host`）、一个 Service、工作区 PVC、沙箱所需的 RBAC、
租户配置 Secret。**工具不在宿主进程里跑**，由宿主按会话创建 `dsh-tool-exec` 沙箱 Pod 执行。

## 渲染出的对象

`kind`/名字/命名空间由 `values.names.*` 写死，不跟随 release 名：

| kind | name | 说明 |
|---|---|---|
| Deployment | `dsh-tenant-host` | 租户宿主，`replicas` 只能是 1 |
| Service | `dsh-tenant` | 默认 `ClusterIP:8788`，jeecg 后端按固定 DNS 引用 |
| PVC | `dsh-workspace` | RWX 工作区（30Gi），宿主与沙箱共用 |
| PVC | `shared-assets` | **只引用不创建**，由 middleware release 建（Python 运行时、字体、系统层） |
| SA/Role/RoleBinding | `dsh-host` | 沙箱 Pod 的 create/delete + `pods/exec` |
| Secret | `dsh-tenant-config` | 租户配置正文，键 `tenant.config.yaml` |

名字不可随便改：`dsh-tenant` 的 DNS 写在 `hermes-jeecg-ai` 的 values 里，`Deployment.spec.selector` 本身也不可变。

## 前置依赖

| 依赖 | 要求 |
|---|---|
| 命名空间 | `namespace` 留空即跟随 `-n/--namespace`（推荐）；宿主与沙箱同 ns（Role 是命名空间级的） |
| PostgreSQL | `middleware.database.*` 指向的库先可用 |
| 工作区 PVC | `persistence.workspace.enabled=true` 时由 chart 建，StorageClass 要支持 `ReadWriteMany`（默认 `rook-cephfs`）；chart 只建 PVC，目录要自己备：`.dsh/{tools,users,tenants,archive}` |
| 资产 PVC | `persistence.assets.enabled=true`（默认）时 `persistence.assets.name` 那块 RWX PVC 必须先存在，整块**只读**挂 `/opt/assets`，卷根下要有 `pyenv/`、`fonts/`。系统层默认不在卷里（落每套环境自己的 `/opt/dsh/.dsh/system`，启动时自建） |
| 镜像 | `image.tag`（如 `ai-icac-dsh-v1.0.23`），**留空回退 `Chart.appVersion`**（发版时程序侧已对齐，运维一般不用写）；`image.tenantTag` 只覆盖宿主镜像 |
| 凭据 | 不走 Secret：`credentials.data` 直接渲染成容器 env（键名即环境变量名）；配置正文渲染成 ConfigMap `dsh-tenant-config` |

`DSH_TENANT_OIDC_SECRET` 缺失表现为第一次管理面调用 `INVALID_TOKEN`。

## 安装

```bash
# 预演
helm template deepseek-harness ./deploy/helm/deepseek-harness -n dsh

helm upgrade --install deepseek-harness ./deploy/helm/deepseek-harness -n dsh --create-namespace \
  -f deploy/values/site-<站点>.yaml \
  --set middleware.database.password='<PG 密码>' \
  --timeout 10m
# 回滚或单独钉版本时才需要：--set image.tag=ai-icac-dsh-v1.0.23
```

**必填 2 项**：`middleware.database.password`、`dependencies.dshPublicBaseUrl`（另加模型通道与凭据，见下）。
缺了不影响渲染，只是运行到那条路径才暴露；生产建议 `validation.failOnMissing=true`。

`dshPublicBaseUrl` 的端口取决于 `service.tenant.type`：`ClusterIP` 填对外转发口，`NodePort` 用 `service.tenant.nodePort`（默认 30788）。

## 租户配置

正文是 chart 内的 `files/tenant-config.yaml`，`tpl` 渲染后落进 **ConfigMap** `dsh-tenant-config`
的 `tenant.config.yaml`，单文件 subPath 挂到 `/etc/dsh/tenant.config.yaml`。不来自 Nacos。

正文里需要站点取值的地方（监听端口、数据库串、沙箱镜像、模型通道、MCP 地址）全部走 values；
**站点不维护任何外部对象**，改 values 再 `helm upgrade` 即可（subPath 挂载不会热更新，需滚动重启，
`Recreate` 策略本来就是重建 Pod）。

## 关键取值

| 键 | 默认 | 说明 |
|---|---|---|
| `replicaCount.host` | `1` | schema 上限 1：多副本会互删对方正在用的沙箱 Pod |
| `strategy.type` | `Recreate` | 单副本不允许新旧并存，升级有秒级不可用窗口 |
| `service.tenant.type` | `ClusterIP` | 要浏览器直连改 `NodePort` |
| `dnsConfig.ndots` | `"1"` | **必须保留**，见下「排查」 |
| `persistence.workspace.accessMode` | `ReadWriteMany` | 宿主与沙箱同时挂，不支持 RWO |
| `sandbox.*` | 6Gi / 15min / 3min / 10min | 沙箱内存上界、空闲回收、启动超时、单次工具超时 |

## 排查

```bash
kubectl -n dsh rollout status deploy/dsh-tenant-host --timeout=300s
kubectl -n dsh logs -f deploy/dsh-tenant-host
kubectl -n dsh get pod -o wide
kubectl -n dsh get endpoints dsh-pg
kubectl -n dsh describe pod -l app=dsh-tenant-host
```

| 现象 | 先看 |
|---|---|
| 提问转圈不回复、日志无错 | `dnsConfig.ndots` 是否被改成集群默认 5（短名解析 6–31 秒） |
| Pod 卡 `ContainerCreating` | 租户配置卷 kind 与集群里那个对象是否一致（ConfigMap vs Secret） |
| 装载失败 `invalid config: $.xxx missing` | 部署机维护的正文缺本版本新增必填段 |
| 第一次跑工具失败 | 资产卷 `pyenv/` 是否存在解释器；灌过内容后是否 `rollout restart` 过 |
| `SASL: client password must be a string` | 渲染正文时没给 `middleware.database.password` |

改模板后手动跑 `helm lint ./deploy/helm/deepseek-harness --strict` 与 `helm template`（本 chart 无 CI 校验）。

## 凭据与模型通道

凭据**只写在站点 values**：`credentials.data.<环境变量名>`（渲染成容器 env），技能入库令牌走
`credentials.skillIngestToken`。本 chart 不建任何 Secret。

租户配置里 provider 的 `apiKeyEnv` 只是「指路牌」，名字按约定由 provider 推导，站点不用写：

| 站点 values 写什么 | 渲染出来的 `apiKeyEnv` |
|---|---|
| `tenantConfig.model.provider: newapi` | `NEWAPI_API_KEY` |
| `tenantConfig.extraProviders.dmxapi.baseUrl: …` | `DMXAPI_API_KEY` |
| `tenantConfig.extraProviders.deepseek-official.apiKeyEnv: DEEPSEEK_API_KEY` | `DEEPSEEK_API_KEY`（命名不合约定时才显式写） |

`validation.failOnMissing=true` 时做交叉校验：provider（含 `extraProviders`、`llmDeepseek`）指向的
环境变量名必须在 `credentials.data` 里存在，否则渲染期点名（否则要等运行期才暴露成
`no credential for provider route "xxx"`）。

对象存储**不用**：`plugins.object-store` 在 spine 里默认 disabled，附件与产物走文件面 `/files`（工作区 PVC）。
