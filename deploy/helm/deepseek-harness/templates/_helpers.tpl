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
租户配置卷的来源。

默认 configMap 是刻意保留的默认值，volumeKind=secret 才是设计意图。
见 values.yaml 的注释与 README。
*/}}
{{- define "dsh.tenantConfigVolumeSource" -}}
{{- if eq .Values.config.tenantConfig.volumeKind "secret" -}}
secret:
  secretName: {{ .Values.secrets.tenantConfig.existingSecret }}
  defaultMode: 420
{{- else -}}
configMap:
  name: {{ .Values.secrets.tenantConfig.existingSecret }}
  defaultMode: 420
{{- end -}}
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
{{- if not .Values.config.cephRgwEndpoint -}}
{{- $missing = append $missing "config.cephRgwEndpoint（对象存储端点；留空则上传与下载链接都不可用）" -}}
{{- end -}}
{{- /* 主模型通道是站点事实（网关地址、模型 id 每套环境不同），chart 里没有默认值。 */}}
{{- if not .Values.tenantConfig.model.provider -}}
{{- $missing = append $missing "tenantConfig.model.provider（主模型通道的 provider 名）" -}}
{{- else -}}
{{- if not .Values.tenantConfig.model.baseUrl -}}
{{- $missing = append $missing "tenantConfig.model.baseUrl（该 provider 的接口地址）" -}}
{{- end -}}
{{- if not .Values.tenantConfig.model.id -}}
{{- $missing = append $missing "tenantConfig.model.id（默认模型 id，须与租户配置里的 model.model 一致）" -}}
{{- end -}}
{{- end -}}
{{- /*
凭据交叉校验：租户配置里的 apiKeyEnv 是一块「指路牌」，只说明去读哪个环境变量；值在
secrets.tenant.data（chart 渲染成 Secret 后 envFrom 进容器）。名字按约定由 provider 推导，
写错或 Secret 里缺键时运行期才报 "no credential for provider route"——太晚，这里在渲染期点名。
secrets.tenant.create=false 时 Secret 由部署机维护，chart 看不到内容，跳过这项检查。
*/}}
{{- if or .Values.secrets.tenant.create (eq (.Values.secrets.tenant.mode | default "secret") "env") -}}
{{- $data := (.Values.secrets.tenant.data | default dict) -}}
{{- with .Values.tenantConfig.model.provider -}}
{{- $env := include "dsh.apiKeyEnvName" (dict "provider" . "explicit" $.Values.tenantConfig.model.apiKeyEnv) -}}
{{- if not (hasKey $data $env) -}}
{{- $missing = append $missing (printf "secrets.tenant.data.%s（%s 通道的 key）" $env .) -}}
{{- end -}}
{{- end -}}
{{- range $name, $p := (.Values.tenantConfig.extraProviders | default dict) -}}
{{- $env := include "dsh.apiKeyEnvName" (dict "provider" $name "explicit" $p.apiKeyEnv) -}}
{{- if not (hasKey $data $env) -}}
{{- $missing = append $missing (printf "secrets.tenant.data.%s（%s 通道的 key）" $env $name) -}}
{{- end -}}
{{- end -}}
{{- if .Values.tenantConfig.llmDeepseek.enabled -}}
{{- if not (hasKey $data "DEEPSEEK_API_KEY") -}}
{{- $missing = append $missing "secrets.tenant.data.DEEPSEEK_API_KEY（llm-deepseek 通道的 key）" -}}
{{- end -}}
{{- end -}}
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

租户配置里的 apiKeyEnv 只说明「去读哪个环境变量」，值本身在 secrets.tenant.data 里（渲染成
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
