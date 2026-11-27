/**
 * 把页面骨架、样式与浏览器脚本拼成那份自包含的控制台页面。
 *
 * 三份内容各自成模块，这里只按原样拼接：段与段之间正好一个换行，末尾补一个换行，因此生成的文本与
 * 拆分前逐字节相同。
 * @module @deepseek-ai/dsh-agent-http/console/page
 */

import { CONSOLE_SCRIPT } from './script.ts'
import { CONSOLE_STYLES } from './styles.ts'

/** 文档头，到 <title> 为止。 */
const HEAD = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DSH 多租户控制台</title>`

/** 样式与脚本之间的正文标记。 */
const BODY = `</head>
<body>
<header>
  <h1>DSH 多租户控制台</h1>
  <input id="token" type="password" placeholder="Bearer JWT（粘贴后回车）" autocomplete="off">
  <button id="connect" class="primary">连接</button>
  <button id="forget">清除</button>
  <span id="claims" class="muted"></span>
  <span class="grow"></span>
  <span id="conn" class="pill">未连接</span>
</header>

<nav>
  <button data-tab="sessions" class="active">会话</button>
  <button data-tab="models">模型</button>
  <button data-tab="tenants">租户</button>
  <button data-tab="credentials">凭据</button>
</nav>
<div id="identities" class="row" style="padding:0 16px 10px;gap:6px"></div>

<main>
  <section id="tab-models" class="tab">
    <div class="row toolbar">
      <span class="muted">当前默认模型：</span>
      <span id="m-current" class="pill">—</span>
      <span class="grow"></span>
      <button id="m-reload">重新读取</button>
    </div>

    <div class="panel">
      <div class="muted" style="margin-bottom:6px">已注册的供应商路由（来自 llm.providers）：</div>
      <table>
        <thead><tr><th>路由</th><th>名称</th><th>状态</th><th>模型数</th><th>设为默认</th></tr></thead>
        <tbody id="m-routes"></tbody>
      </table>
      <div id="m-empty" class="empty">连接后自动读取。</div>
    </div>

    <div class="panel" style="margin-top:10px">
      <div class="muted" style="margin-bottom:8px">配置一条 OpenAI 兼容路由（写入 <span class="pill">llm-pi-ai</span> 设置，按租户隔离，立即生效无需重启）：</div>
      <dl class="kv">
        <dt>路由名</dt>
        <dd><input id="m-route" list="m-route-presets" size="26" value="openai">
          <datalist id="m-route-presets">
            <option value="openai"></option>
            <option value="openrouter"></option>
            <option value="deepseek"></option>
            <option value="anthropic"></option>
          </datalist>
          <span class="muted" style="margin-left:6px">内置目录里的名字（如 openai）会自动继承端点与模型目录</span></dd>

        <dt>baseURL</dt>
        <dd><input id="m-baseurl" size="46" placeholder="留空 = 用目录默认端点；自建网关必填，如 http://10.0.0.5:8000/v1"></dd>

        <dt>协议 api</dt>
        <dd><select id="m-api">
          <option value="">（留空 = 由目录决定）</option>
          <option value="openai-completions">openai-completions</option>
          <option value="openai-responses">openai-responses</option>
          <option value="anthropic-messages">anthropic-messages</option>
        </select>
          <span class="muted" style="margin-left:6px">目录里没有的路由必填</span></dd>

        <dt>凭据引用</dt>
        <dd><input id="m-keyref" size="26" value="OPENAI_API_KEY">
          <span class="muted" style="margin-left:6px">存进这个引用名；写入的值不会回显</span></dd>

        <dt>API Key</dt>
        <dd><input id="m-key" type="password" size="46" placeholder="粘贴 key，点「写入凭据」保存" autocomplete="off"></dd>

        <dt>模型列表</dt>
        <dd><textarea id="m-models" rows="5" cols="46" placeholder="每行一个模型 id。留空 = 用目录自带目录（目录里没有的路由必须填）"></textarea></dd>

        <dt>默认模型</dt>
        <dd><select id="m-defaultmodel"></select>
          <button id="m-setdefault" style="margin-left:6px">设为默认</button>
          <span class="muted" style="margin-left:6px">需先「保存路由」，否则新会话无法选择它</span></dd>
      </dl>

      <div class="row" style="margin-top:8px">
        <button id="m-writekey">写入凭据</button>
        <button id="m-discover">探测模型</button>
        <button id="m-save" class="primary">保存路由</button>
        <button id="m-clear" class="danger">删除该路由</button>
      </div>
      <div id="m-hint" class="muted" style="margin-top:8px"></div>
    </div>
  </section>

  <section id="tab-tenants" class="tab">
    <div class="row toolbar">
      <button id="t-refresh">刷新</button>
      <button id="t-new">新建租户</button>
      <span id="t-count" class="muted"></span>
    </div>
    <form id="t-form" class="inline" hidden>
      <input id="t-id" placeholder="id（必填，如 case-1001）" size="20">
      <input id="t-name" placeholder="name（必填）" size="16">
      <input id="t-data" placeholder="dataRoot（必填，宿主绝对路径）" size="28">
      <input id="t-ws" placeholder="workspaceRoot（必填，宿主绝对路径）" size="28">
      <input id="t-tools" placeholder="toolsRoot（可选）" size="22">
      <select id="t-net">
        <option value="">network: 默认</option>
        <option value="none">network: none</option>
        <option value="internal">network: internal</option>
      </select>
      <input id="t-members" placeholder="members（逗号分隔，可选）" size="24">
      <button type="submit" class="primary">创建</button>
      <button type="button" id="t-cancel">取消</button>
    </form>
    <div class="panel">
      <table>
        <thead><tr>
          <th>id</th><th>name</th><th>enabled</th><th>network</th>
          <th>dataRoot</th><th>workspaceRoot</th><th>members</th><th></th>
        </tr></thead>
        <tbody id="t-rows"></tbody>
      </table>
      <div id="t-empty" class="empty">尚未加载。填入 token 后点「连接」。</div>
    </div>
  </section>

  <section id="tab-sessions" class="tab active">
    <div class="split">
      <div>
        <div class="row toolbar">
          <button id="s-refresh">刷新</button>
          <button id="s-new">新建会话</button>
          <span id="s-count" class="muted"></span>
        </div>
        <form id="s-form" class="inline" hidden>
          <input id="s-cwd" placeholder="cwd（可选，容器内路径）" size="24">
          <button type="submit" class="primary">创建</button>
          <button type="button" id="s-cancel">取消</button>
        </form>
        <div class="panel" id="sessions-pane">
          <div id="s-empty" class="empty">尚无会话。</div>
          <div id="s-rows"></div>
        </div>
      </div>
      <div class="conv">
        <div class="panel" id="s-head" style="margin-bottom:10px">
          <div class="muted">未选择会话。</div>
        </div>
        <div id="conv"><div class="empty">选择一个会话，或新建一个。</div></div>
        <div class="composer">
          <textarea id="prompt" placeholder="输入消息…（Enter 发送，Shift+Enter 换行）" disabled></textarea>
          <div style="display:flex;flex-direction:column;gap:6px">
            <button id="send" class="primary" disabled>发送</button>
            <button id="stop" disabled>停止</button>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="tab-credentials" class="tab">
    <div class="row toolbar">
      <form id="c-form" class="inline" style="margin:0">
        <input id="c-ref" list="c-presets" placeholder="凭据引用名，如 DEEPSEEK_API_KEY" size="30" value="DEEPSEEK_API_KEY">
        <button type="submit" class="primary">查询</button>
      </form>
      <span id="c-scope" class="muted"></span>
    </div>
    <datalist id="c-presets">
      <option value="DEEPSEEK_API_KEY"></option>
      <option value="OPENAI_API_KEY"></option>
      <option value="ANTHROPIC_API_KEY"></option>
    </datalist>
    <div class="panel">
      <table>
        <thead><tr>
          <th>ref</th><th>configured</th><th>source</th><th>writable</th><th></th>
        </tr></thead>
        <tbody id="c-rows"></tbody>
      </table>
      <div id="c-empty" class="empty">输入引用名后点「查询」。读取永远不回显凭据值。</div>
    </div>
    <form id="c-set" class="inline" hidden>
      <span id="c-set-ref" class="muted"></span>
      <input id="c-value" type="password" placeholder="凭据值（写入后不再回显）" size="46" autocomplete="off">
      <button type="submit" class="primary">写入</button>
      <button type="button" id="c-set-cancel">取消</button>
    </form>
    <div class="panel" id="c-help" style="margin-top:10px">
      <div class="muted" style="margin-bottom:6px">本部署挂载的是 Postgres 凭据提供者：可写的凭据表存放在 <span class="pill">(租户, 用户)</span> 分区下——租户由 token 的 tenant 声明决定，用户由 sub 决定。换租户或换 sub 就是另一份凭据。</div>
      <div class="muted" style="margin-bottom:6px">解析优先级（上层胜出）：</div>
      <dl class="kv">
        <dt><span class="pill">env</span></dt>
        <dd class="muted">继承的进程环境变量 —— <b>只读，永远胜出</b>。source 显示为它时写入会被拒（credential-rejected），只能改启动环境后重启。</dd>
        <dt><span class="pill">postgres</span></dt>
        <dd class="muted">本页写入的 (租户, 用户) 凭据表 —— 可写，立即生效，无需重启。</dd>
        <dt><span class="pill">project-env</span></dt>
        <dd class="muted">&lt;启动 cwd&gt;/.env 回退层。</dd>
        <dt><span class="pill">user-env</span></dt>
        <dd class="muted">$DSH_HOME/.env 回退层。source 显示为它时仍可写：存入的值会取代它成为生效来源。</dd>
      </dl>
      <div class="muted" style="margin-top:6px">读取永远不回显值；写入后只能靠「查询」确认 configured 状态与生效来源。</div>
    </div>
  </section>
</main>

<div id="log" style="margin:0 14px 14px"></div>
`

/** 文档尾：</body> 与 </html>。 */
const TAIL = `</body>
</html>`

/**
 * 控制台页面。
 *
 * 顺序即原样内容：文档头、内联样式、正文标记、内联脚本、文档尾。
 */
export const CONSOLE_HTML = [HEAD, '<style>', CONSOLE_STYLES, '</style>', BODY, '<script>', CONSOLE_SCRIPT, '</script>', TAIL].join('\n') + '\n'
