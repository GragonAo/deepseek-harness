{{/*
名称与标签。

资源名不跟随 release 名 —— dsh-tenant 被 hermes-jeecg-ai 按固定 DNS 引用，
dsh-tenant-host 是 Service 的 selector 值，Deployment.spec.selector 不可变。
所以这里只提供标签与镜像拼装，不提供 fullname / nameOverride。
*/}}

{{/* Chart 名（供 app.kubernetes.io/name 用）*/}}
{{- define "dsh.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
目标命名空间：values.namespace 留空就跟随 helm 的 -n/--namespace。
files/tenant-config.yaml 里也用它（那里是 tpl 渲染，上下文同为 root）。
*/}}
{{- define "dsh.namespace" -}}
{{- default .Release.Namespace .Values.namespace -}}
{{- end -}}

{{/*
标准标签。
用法：{{ include "dsh.labels" (dict "root" . "component" .Values.names.tenantHost) }}

`app: <component>` 是 selector 用的键，不可改；app.kubernetes.io/* 与 helm.sh/chart 是
通用规范要求的标签。
*/}}
{{- define "dsh.labels" -}}
{{- $root := .root -}}
{{- $component := .component -}}
app: {{ $component }}
app.kubernetes.io/name: {{ include "dsh.name" $root }}
app.kubernetes.io/instance: {{ $root.Release.Name }}
app.kubernetes.io/version: {{ default $root.Chart.AppVersion $root.Values.releaseVersion | quote }}
app.kubernetes.io/part-of: {{ include "dsh.name" $root }}
app.kubernetes.io/managed-by: {{ $root.Release.Service }}
app.kubernetes.io/component: {{ $component }}
helm.sh/chart: {{ printf "%s-%s" $root.Chart.Name $root.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{/* 只用 selector 的那一套标签（必须与历史 Deployment / Service 完全一致）*/}}
{{- define "dsh.selectorLabels" -}}
app: {{ .component }}
{{- end -}}

{{/*
镜像引用。
用法：{{ include "dsh.image" (dict "root" . "repo" .Values.image.tenant "tag" .Values.image.tenantTag) }}
tag 省略时跟随 image.tag，再为空则用 Chart.appVersion。
*/}}
{{- define "dsh.image" -}}
{{- $tag := .tag | default (default .root.Chart.AppVersion .root.Values.image.tag) -}}
{{- printf "%s:%s" .repo $tag -}}
{{- end -}}

{{/*
租户配置正文。

files/tenant-config.yaml 里用 `{{ .Values.* }}` 引值，所以必须过 tpl；
正文本身不含其它 `{{`，tpl 不会吃掉 YAML 内容（曾核对：原文仅 9 个 __TOKEN__ 占位符，
已全部改写为 values 引用）。
*/}}
{{- define "dsh.tenantConfigBody" -}}
{{- tpl (.Files.Get "files/tenant-config.yaml") . -}}
{{- end -}}

{{/*
租户配置卷的来源：恒定 ConfigMap（名字取 values.credentials.tenantConfigName）。

不再提供 Secret 变体：Secret 只是 base64，与 ConfigMap 可见性相同，双轨只会多一处配置点。
*/}}
{{- define "dsh.tenantConfigVolumeSource" -}}
configMap:
  name: {{ .Values.credentials.tenantConfigName }}
  defaultMode: 420
{{- end -}}

{{/*
必填项清单。

刻意不 fail：helm-standard.md §三-1 要求「不带任何 -f 也能渲染成功」，否则 helm lint 与 CI
没法在无凭据环境里跑。缺项由 NOTES.txt 在装完后点名，validation.failOnMissing 置 true 时
改成渲染期硬失败（生产流水线建议开）。
*/}}
{{- define "dsh.missingRequired" -}}
{{- $missing := list -}}
{{- if not .Values.middleware.database.password -}}
{{- $missing = append $missing "middleware.database.password（PG 密码，站点 env 的 DSH_PG_PASSWORD）" -}}
{{- end -}}
{{- if not .Values.dependencies.dshPublicBaseUrl -}}
{{- $missing = append $missing "dependencies.dshPublicBaseUrl（浏览器可达的宿主地址，形如 http://<SITE_HOST>:<NP_TENANT>）" -}}
{{- end -}}
{{- /* 模型通道是站点事实：一个通道一块，key 与端点同行，chart 里没有默认值。 */}}
{{- $channels := (.Values.models.channels | default dict) }}
{{- $default := .Values.models.default }}
{{- if not $default -}}
{{- $missing = append $missing "models.default（默认通道名，须出现在 models.channels 里）" -}}
{{- else if not (hasKey $channels $default) -}}
{{- $missing = append $missing (printf "models.channels.%s（models.default 指向的通道不存在）" $default) -}}
{{- else if not (index $channels $default).models -}}
{{- $missing = append $missing (printf "models.channels.%s.models（默认通道至少要一个模型）" $default) -}}
{{- end -}}
{{- range $name, $channel := $channels -}}
{{- if not $channel.apiKey -}}
{{- $missing = append $missing (printf "models.channels.%s.apiKey（该通道的 key，和它的 baseUrl 写在一起）" $name) -}}
{{- end -}}
{{- if and (eq ($channel.plugin | default "llm-pi-ai") "llm-pi-ai") (not $channel.models) -}}
{{- $missing = append $missing (printf "models.channels.%s.models（llm-pi-ai 通道至少一个模型；llm-deepseek 通道可留空用插件目录）" $name) -}}
{{- end -}}
{{- end -}}
{{- if not .Values.credentials.tenantOidcSecret -}}
{{- $missing = append $missing "credentials.tenantOidcSecret（租户 OIDC 密钥，缺了管理面调用报 INVALID_TOKEN）" -}}
{{- end -}}
{{- if not .Values.credentials.skillIngestToken -}}
{{- $missing = append $missing "credentials.skillIngestToken（技能入库令牌，tool-skill-publish 缺它拒绝启动）" -}}
{{- end -}}
{{- if .Values.validation.failOnMissing -}}
{{- if $missing -}}
{{- fail (printf "以下必填项为空，拒绝渲染：%s" (join "、" $missing)) -}}
{{- end -}}
{{- end -}}
{{- join "、" $missing -}}
{{- end -}}

{{/*
provider 对应的凭据环境变量名。

租户配置里的 apiKeyEnv 只说明「去读哪个环境变量」，值本身在 credentials.data 里（渲染成
Secret 后 envFrom 进容器）。名字不必每处各写一遍：按约定 `provider` 大写 + 非字母数字转下划线 +
`_API_KEY`，站点只在命名不合约定时用 apiKeyEnv 覆盖（例如官方通道 deepseek-official 读的是
DEEPSEEK_API_KEY，而不是推导出来的 DEEPSEEK_OFFICIAL_API_KEY）。

用法：{{ include "dsh.apiKeyEnvName" (dict "provider" "newapi" "explicit" "") }} → NEWAPI_API_KEY
*/}}
{{- define "dsh.apiKeyEnvName" -}}
{{- if .explicit -}}
{{- .explicit -}}
{{- else -}}
{{- $name := .provider | toString | upper | regexReplaceAll "[^A-Z0-9]+" "_" | trimAll "_" -}}
{{- printf "%s_API_KEY" $name -}}
{{- end -}}
{{- end -}}
