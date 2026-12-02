# deepseek-harness 部署

DSH 租户宿主（`dsh-tenant` 进程 + 按会话起的 `dsh-tool-exec` 沙箱）在 Kubernetes 上的部署单元。生产只走 Helm：

```
deploy/helm/deepseek-harness/   chart（唯一部署来源）
deploy/values/site.example.yaml 站点取值样例
```

## 两层 values

| 层 | 文件 | 谁维护 | 放什么 |
|---|---|---|---|
| 内层 | `deploy/helm/deepseek-harness/values.yaml` | **程序**（随 chart 版本发布） | 镜像仓库、端口、资源、探针、卷、沙箱预算、租户配置正文模板、`image.tag` 留空跟随 `Chart.appVersion` |
| 外层 | `deploy/values/site.example.yaml`（复制成 `site-<站点>.yaml`） | **运维**（`helm -f`） | 命名空间（可留空跟 `-n`）、PG 连接与口令、存储类、对外地址、租户默认模型（各环境接的通道不同） |

内层的默认值外层都可以不写，写了才算覆盖。`site-*.yaml` 已被 `.gitignore` 排除，
`site.example.yaml` 入库当模板。

## 前置依赖

| 依赖 | 要求 |
| --- | --- |
| 命名空间 | `namespace` 留空即跟随 `-n`（推荐），沙箱 Pod 也落在这个 ns（Role 是命名空间级的） |
| PostgreSQL | 同命名空间可达，默认 `dsh-pg:5432`，库/用户 `dsh`；或置 `middleware.database.provision.create=true` 由 chart 建 `dsh-pg` + PVC `dsh-pgdata` |
| 工作区 PVC | 必须支持 `ReadWriteMany`（默认存储类 `rook-cephfs`，30Gi）；PVC 里的目录树不随 chart 创建：`.dsh/tools`、`.dsh/users`、`.dsh/tenants`、`.dsh/archive` |
| 资产 PVC | `persistence.assets.name`（默认 `shared-assets`，由中间件发布建在 `dsh` 命名空间）整块**只读**挂在 `persistence.assets.mountPath`（默认 `/opt/assets`）：卷里放 Python 运行时、系统层与字体（参考布局 `pyenv/`、`system/`、`fonts/`）。卷内布局由程序配置（`files/tenant-config.yaml` 的 `pythonRoot` / `systemRoot`）解释，chart 不切子目录。唯一可写例外是宿主的 `<mountPath>/system/skills`——平台启用系统技战法时往那里装技能。置 `persistence.assets.enabled=false` 则运行时与系统层退回工作区 PVC |
| 凭据 | 不走 Secret：`values.credentials.data` 直接渲染成容器 env（键名即变量名） |
| 镜像 tag | `image.tag`，形如 `ai-icac-dsh-v1.0.23`；**留空回退 `Chart.appVersion`**（发版时程序侧已对齐，运维一般不用写）。宿主与沙箱分开升级时用 `image.tenantTag` |
| 对象存储 | **本部署不用**：`plugins.object-store` 在 spine 里默认 disabled，附件与产物走文件面 `/files`（工作区 PVC） |

## 安装

```bash
cp deploy/values/site.example.yaml deploy/values/site-130.yaml   # 填 namespace / 数据库 / 存储类 / 模型通道

# 预演，不碰集群
helm template deepseek-harness ./deploy/helm/deepseek-harness -n dsh \
  -f deploy/values/site-130.yaml

# 部署；密钥与密码走命令行，不写进值文件
helm upgrade --install deepseek-harness ./deploy/helm/deepseek-harness -n dsh \
  --create-namespace \
  -f deploy/values/site-130.yaml \
    --set middleware.database.password='<PG 密码>' \
  --timeout 10m
```


凭据不走 Secret：全部写进站点 values 的 `credentials.data`（键名即容器环境变量名），
配置正文渲染成 ConfigMap `dsh-tenant-config`。集群里不需要预先建任何 Secret。

## 必填 values

| values 路径 | 说明 | 填错的表现 |
| --- | --- | --- |
| `middleware.database.password` | PG 密码，或改指 `provision.existingSecret` | 连不上库，宿主反复重启 |
| `dependencies.dshPublicBaseUrl` | 浏览器可达的宿主地址 | 下载链接为空，取不到文件但不报错 |
| `credentials.data.DSH_TENANT_OIDC_SECRET` | 租户 OIDC 密钥 | 管理面调用报 `INVALID_TOKEN` |
| `persistence.workspace.storageClass` | 必须支持 RWX | PVC 一直 `Pending` |
| `replicaCount.host` | `1`（schema 上限 1） | 多副本互相删对方在用的沙箱 Pod |
| `tenantConfig.model.baseUrl` / `.id` | 集群内可达的模型通道 | 对话时 502 或 `model-unavailable` |

置 `validation.failOnMissing=true` 可把空值变成渲染期失败（生产流水线建议开）；默认不满时由 `helm upgrade` 结束打印的 NOTES 点名。

## 租户配置来源

租户配置正文（`http`、`database`、`sandbox`、`model`、`tools`、`files` 等）来自 chart 内的 `deploy/helm/deepseek-harness/files/tenant-config.yaml`，经 `tpl` 渲染后用 `values` 里的值替换端口、连接串、命名空间、镜像、模型通道等站点相关项，落进 Secret `dsh-tenant-config` 的 `tenant.config.yaml` 键，再以单文件挂到容器的 `/etc/dsh/tenant.config.yaml`（镜像 CMD 读的就是这个路径）。配置不来自 Nacos 或其它外部配置中心。

正文只由 values 驱动：模型通道、MCP 地址等真值都写在站点 values 里，`helm upgrade` 即生效。

## 升级、回滚、卸载

```bash
helm upgrade deepseek-harness ./deploy/helm/deepseek-harness -n dsh -f deploy/values/site-130.yaml
helm history deepseek-harness -n dsh
helm rollback deepseek-harness -n dsh [修订号]
helm uninstall deepseek-harness -n dsh        # 工作区 PVC 保留，需手动 kubectl delete pvc
```

密码与密钥用 `--set` 传的不写进值文件，升级时要重传一次。升级策略是 `Recreate`，单副本，升级期间有秒级不可用窗口（宿主重启时正在跑的沙箱会被收掉）。

## 排查

```bash
kubectl -n dsh rollout status deploy/dsh-tenant-host --timeout=300s
kubectl -n dsh logs -f deploy/dsh-tenant-host
kubectl -n dsh get pod -o wide
kubectl -n dsh get endpoints dsh-pg                  # 连库失败时先看这条
kubectl -n dsh describe pod -l app=dsh-tenant-host   # ContainerCreating 时看挂载与 Secret/ConfigMap
curl -s http://<站点IP>:30788/openapi.json | head -c 200   # Service 为 NodePort 时
```

- Pod 卡 `ContainerCreating` 且报 `references non-existent config key`：`config.mcpClientPatch.mount=true` 但 ConfigMap 缺 `index.js`。
- 沙箱 Pod 起不来：看 `kubectl -n dsh get events`，以及资产卷 `shared-assets` 根下的 `pyenv/` 是否齐全（沙箱镜像不含 Python；`assetsClaim` 指的名字与宿主挂的 PVC 不一致时，表现为目录空而不是报错）。
- 「提问转圈没有回复」且日志无错误：`dnsConfig.ndots` 必须是字符串 `"1"`，回落集群默认的 `5` 会让短名解析慢到 6–31 秒。

## 改 chart 之后

```bash
helm lint ./deploy/helm/deepseek-harness --strict
helm template deepseek-harness ./deploy/helm/deepseek-harness -n dsh
helm show values ./deploy/helm/deepseek-harness
```

本 chart 没有 CI 校验（`.github/workflows/` 下没有 helm 任务），改模板后请手动跑上面三条命令。模板、对象名、探针取值等细节见 `deploy/helm/deepseek-harness/README.md`。
