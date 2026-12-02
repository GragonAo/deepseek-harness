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
| Secret | 见下 |

| Secret | 键 | 谁创建 |
|---|---|---|
| `dsh-tenant-secret` | `DSH_TENANT_OIDC_SECRET`、`NEWAPI_API_KEY`、`DSH_OBJECT_ACCESS_KEY`、`DSH_OBJECT_SECRET_KEY` | 集群，或 `secrets.tenant.create=true` |
| `dsh-llm-secret` | `DEEPSEEK_API_KEY` | 集群，或 `secrets.llm.create=true` |
| `dsh-tenant-config` | `tenant.config.yaml` | 本 chart（生产置 `secrets.tenantConfig.create=false`，见下） |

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

**必填 3 项**：`middleware.database.password`、`dependencies.dshPublicBaseUrl`、`config.cephRgwEndpoint`。
缺了不影响渲染，只是运行到那条路径才暴露；生产建议 `validation.failOnMissing=true`。

`dshPublicBaseUrl` 的端口取决于 `service.tenant.type`：`ClusterIP` 填对外转发口，`NodePort` 用 `service.tenant.nodePort`（默认 30788）。

## 租户配置

正文是 chart 内的 `files/tenant-config.yaml`，`tpl` 渲染后落进 Secret `dsh-tenant-config` 的 `tenant.config.yaml`，
单文件挂到 `/etc/dsh/tenant.config.yaml`。不来自 Nacos。`mcpServers` 段要填真 token，且 `applyEnvOverrides` 不覆盖它。

**生产必须把正文换成部署机维护的一份**，否则每次 `helm upgrade` 都会用仓库占位内容盖掉真 token：

```yaml
config:
  tenantConfig:
    volumeKind: secret
secrets:
  tenantConfig:
    create: false
    existingSecret: dsh-tenant-config-live
```

该 Secret 手工建一次，之后 helm 既不创建也不更新。**版本新增必填段时要把新结构合并进这份正文，不能整份替换**
（旧正文缺段会装载失败：`invalid config: $.xxx missing required value`）：

```bash
# 1) 渲染本版本应然正文（create=true 只为取值；PG 口令必须一起给，否则连接串是空密码 → SASL 报错）
helm template dsh ./deploy/helm/deepseek-harness -n dsh -f <站点 values> \
  --set secrets.tenantConfig.create=true \
  --set middleware.database.password="$PG_PASSWORD" \
  --show-only templates/secret-tenant-config.yaml > /tmp/new-secret.yaml
# 2) 取 stringData["tenant.config.yaml"]
# 3) 与新正文按键合并（结构以新为准，真 token 沿用旧值）
# 4) 写回并滚动（subPath 挂载不自动更新）
kubectl -n dsh create secret generic dsh-tenant-config-live \
  --from-file=tenant.config.yaml=/tmp/merged.yaml --dry-run=client -o yaml | kubectl apply -f -
kubectl -n dsh rollout restart deploy/dsh-tenant-host
```

> `volumeKind` 默认曾是 `configMap`（chart 建的却是 Secret），新环境不显式设会卡在
> `MountVolume.SetUp failed ... configmap "dsh-tenant-config" not found`。现已默认 `secret`。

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

## 凭据清单

`secrets.tenant.create=true` 时，下列键**必填**（渲染期缺失即 fail，不会等到启动）：

| 键 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | 模型通道 key（**必填非空**） |
| `NEWAPI_API_KEY` | NEWAPI 网关 key（可为空） |
| `DSH_OBJECT_ACCESS_KEY` | 对象存储 access key（可为空） |
| `DSH_OBJECT_SECRET_KEY` | 对象存储 secret key（可为空） |
| `DSH_TENANT_OIDC_SECRET` | 租户 OIDC 密钥（可为空） |

这些值每个环境都不同，只写在站点 values 里，不进仓库。`secrets.llm.key` 与
`skillIngest.key` 同理由站点注入；`skillIngest` 缺席时 `tool-skill-publish` 拒绝启动（设计如此）。

### 模型通道与凭据：一个 key 只配一处

租户配置里每个 provider 的 `apiKeyEnv` 只是**指路牌**（告诉插件去读哪个环境变量），值本身
只放在 `secrets.tenant.data.<变量名>`（渲染成 Secret 后 `envFrom` 进容器）。指路牌的名字按约定
由 provider 推导，**站点不需要再写一遍**：

| 站点 values 写什么 | 渲染出来的 `apiKeyEnv` |
|---|---|
| `tenantConfig.model.provider: newapi` | `NEWAPI_API_KEY` |
| `tenantConfig.extraProviders.dmxapi.baseUrl: …` | `DMXAPI_API_KEY` |
| `tenantConfig.extraProviders.deepseek-official.apiKeyEnv: DEEPSEEK_API_KEY` | `DEEPSEEK_API_KEY`（命名不合约定时才显式写） |

`validation.failOnMissing=true` 时还会做交叉校验：provider（含 `extraProviders`、
`llmDeepseek`）指向的环境变量名必须在 `secrets.tenant.data` 里存在，否则渲染期点名
（以前这类错要等运行期才暴露成 `no credential for provider route "xxx"`）。
`secrets.tenant.create=false`（Secret 由部署机维护）时 chart 看不到内容，该项检查跳过。
