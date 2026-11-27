/**
 * 运维控制台的浏览器脚本：直接驱动载体自己暴露的 /api 线协议。
 *
 * 渲染一律建 DOM 节点并赋 	extContent，模型与租户提供的文本因此永远不会被当成标记解释。
 * @module @deepseek-ai/dsh-agent-http/console/script
 */

/** 控制台页面内联的浏览器脚本。 */
export const CONSOLE_SCRIPT = `(function () {
  'use strict'

  var TOKEN_KEY = 'dsh.console.token'
  var state = {
    token: '', tenants: [], sessions: [], selected: null,
    items: [], cursor: { assistant: null, reasoning: null },
    models: null, running: false, mux: null, raf: 0,
    routes: [], catalog: [], defaultModel: null, defaultRevision: 0
  }

  function $(id) { return document.getElementById(id) }
  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined && text !== null) n.textContent = String(text)
    return n
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild) }
  function show(node, visible) { node.hidden = !visible }

  function log(text, kind) {
    var box = $('log')
    var line = el('div', kind || '', new Date().toLocaleTimeString() + '  ' + text)
    box.insertBefore(line, box.firstChild)
    while (box.childNodes.length > 200) box.removeChild(box.lastChild)
  }

  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID()
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
    })
  }

  function rpc(method, payload) {
    var body = JSON.stringify({
      type: 'client-request', rpcId: uuid(), method: method, payload: payload || {}
    })
    return fetch('/api/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + state.token },
      body: body
    }).then(function (res) {
      return res.text().then(function (text) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 300))
        var parsed
        try { parsed = JSON.parse(text) } catch (e) { throw new Error('响应不是 JSON：' + text.slice(0, 200)) }
        if (!parsed.result) throw new Error('响应缺少 result：' + text.slice(0, 200))
        if (parsed.result.ok !== true) {
          var err = parsed.result.error || {}
          var failure = new Error((err.code || 'error') + '：' + (err.message || ''))
          failure.code = err.code
          failure.details = err.details
          throw failure
        }
        return parsed.result.value
      })
    })
  }

  // The tenant tab talks to the management surface, not this carrier's own
  // gateway: /admin/<method> takes the payload as its body and answers one
  // { ok, value | error } envelope, and it is gated on the administrative scope
  // alone, so the operator's token needs no tenant membership.
  function admin(method, payload) {
    return fetch('/admin/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + state.token },
      body: JSON.stringify(payload || {})
    }).then(function (res) {
      return res.text().then(function (text) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 300))
        var parsed
        try { parsed = JSON.parse(text) } catch (e) { throw new Error('响应不是 JSON：' + text.slice(0, 200)) }
        if (parsed.ok !== true) {
          var err = parsed.error || {}
          var failure = new Error((err.code || 'error') + '：' + (err.message || ''))
          failure.code = err.code
          failure.details = err.details
          throw failure
        }
        return parsed.value
      })
    })
  }

  function b64url(text) {
    var pad = text.replace(/-/g, '+').replace(/_/g, '/')
    while (pad.length % 4) pad += '='
    var bin = atob(pad)
    var bytes = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }

  function describeToken(token) {
    var parts = token.split('.')
    if (parts.length < 2) return null
    try { return JSON.parse(b64url(parts[1])) } catch (e) { return null }
  }

  function setConn(text, kind) {
    var node = $('conn')
    node.textContent = text
    node.className = 'pill' + (kind ? ' ' + kind : '')
  }

  // ---------- tabs ----------
  var navButtons = document.querySelectorAll('nav button')
  Array.prototype.forEach.call(navButtons, function (button) {
    button.addEventListener('click', function () {
      Array.prototype.forEach.call(navButtons, function (other) {
        other.classList.toggle('active', other === button)
      })
      var name = button.getAttribute('data-tab')
      $('tab-sessions').classList.toggle('active', name === 'sessions')
      $('tab-models').classList.toggle('active', name === 'models')
      $('tab-tenants').classList.toggle('active', name === 'tenants')
      $('tab-credentials').classList.toggle('active', name === 'credentials')
    })
  })

  // ---------- connection ----------
  function connect() {
    var token = $('token').value.trim()
    if (!token) { log('请先填入 token', 'err'); return }
    state.token = token
    try { window.localStorage.setItem(TOKEN_KEY, token) } catch (e) { /* private mode: token stays in memory */ }
    // Sessions and credentials are tenant-scoped: a new identity starts from a clean view.
    closeMux()
    state.selected = null
    state.items = []
    state.models = null
    state.running = false
    renderConversation()
    var claims = describeToken(token)
    var tenant = claims ? (claims.tenantId || claims.tenant_id || claims.tenant || '?') : '?'
    $('claims').textContent = claims
      ? 'sub=' + (claims.sub || '?') + ' tenant=' + tenant +
        ' scope=' + (claims.scope || '-') + ' exp=' + (claims.exp ? new Date(claims.exp * 1000).toLocaleString() : '-')
      : 'token 不是 JWT（无法解析声明）'
    $('c-scope').textContent = '当前租户：' + tenant
    rememberIdentity(token)
    setConn('连接中…')
    rpc('host.describe', {}).then(function (value) {
      setConn('已连接', 'ok')
      log('连接成功 host.describe → ' + JSON.stringify(value).slice(0, 160), 'ok')
      loadTenants()
      loadSessions()
      loadModels()
      openMux()
    }).catch(function (error) {
      setConn('失败', 'err')
      log('连接失败：' + error.message, 'err')
    })
  }

  $('connect').addEventListener('click', connect)
  $('token').addEventListener('keydown', function (event) {
    if (event.key === 'Enter') connect()
  })
  $('forget').addEventListener('click', function () {
    try { window.localStorage.removeItem(TOKEN_KEY) } catch (e) { /* nothing persisted */ }
    writeIdentities([])
    renderIdentities()
    $('token').value = ''
    state.token = ''
    state.selected = null
    state.items = []
    renderConversation()
    $('claims').textContent = ''
    $('c-scope').textContent = ''
    setConn('未连接')
    closeMux()
    log('已清除 token')
  })

  // ---------- saved identities ----------
  var IDENTITIES_KEY = 'dsh.console.identities'

  function readIdentities() {
    try {
      var parsed = JSON.parse(window.localStorage.getItem(IDENTITIES_KEY) || '[]')
      return Array.isArray(parsed) ? parsed : []
    } catch (e) { return [] }
  }

  function writeIdentities(list) {
    try { window.localStorage.setItem(IDENTITIES_KEY, JSON.stringify(list)) } catch (e) { /* private mode: chips live for this page only */ }
  }

  function identityLabel(token) {
    var claims = describeToken(token)
    if (!claims) return 'token'
    var tenant = claims.tenantId || claims.tenant_id || claims.tenant || '?'
    return tenant + ' / ' + (claims.sub || '?')
  }

  function rememberIdentity(token) {
    var label = identityLabel(token)
    var list = readIdentities().filter(function (entry) { return entry.label !== label })
    list.unshift({ label: label, token: token })
    writeIdentities(list.slice(0, 8))
    renderIdentities()
  }

  function renderIdentities() {
    var box = $('identities')
    clear(box)
    var list = readIdentities()
    if (!list.length) return
    box.appendChild(el('span', 'muted', '已保存身份（点一下即切换租户）：'))
    list.forEach(function (entry) {
      var chip = el('span', 'chip')
      var pick = el('button', 'chip-pick', entry.label)
      if (entry.token === state.token) pick.classList.add('active')
      pick.addEventListener('click', function () {
        $('token').value = entry.token
        connect()
      })
      chip.appendChild(pick)
      var drop = el('button', 'chip-drop', '×')
      drop.title = '移除这个已保存身份'
      drop.addEventListener('click', function () {
        writeIdentities(readIdentities().filter(function (other) { return other.label !== entry.label }))
        renderIdentities()
      })
      chip.appendChild(drop)
      box.appendChild(chip)
    })
  }

  // ---------- models / providers ----------
  function loadModels() {
    return rpc('llm.providers', {}).then(function (value) {
      state.routes = value.providers || []
      return rpc('llm.models', {})
    }).then(function (value) {
      state.catalog = value.ok ? value.groups : []
      return loadDefaultModel()
    }).then(function () {
      renderRoutes()
      log('已读取 ' + state.routes.length + ' 条供应商路由')
    }).catch(function (error) {
      log('读取供应商失败：' + error.message, 'err')
    })
  }

  function loadDefaultModel() {
    return rpc('settings.describe', {}).then(function (value) {
      if (!value.ok) return
      var ns = (value.namespaces || []).filter(function (n) { return n.ns === 'agent-default-model' })[0]
      if (!ns) return
      state.defaultModel = ns.value || null
      state.defaultRevision = ns.revision
      $('m-current').textContent = ns.value
        ? ns.value.provider + ' / ' + ns.value.model
        : '（未设置）'
    }).catch(function (error) {
      log('读取默认模型失败：' + error.message, 'err')
    })
  }

  function renderRoutes() {
    var body = $('m-routes')
    clear(body)
    var rows = state.routes || []
    show($('m-empty'), rows.length === 0)
    rows.forEach(function (route) {
      var tr = el('tr')
      tr.appendChild(el('td', '', route.provider))

      var name = el('td')
      name.appendChild(el('span', 'muted', route.displayName || ''))
      if (route.declared) name.appendChild(el('span', 'pill', '自建'))
      tr.appendChild(name)

      var status = el('td')
      status.appendChild(el('span', 'pill ' + (route.active ? 'ok' : 'warn'),
        route.active ? '已启用' : '未启用'))
      tr.appendChild(status)

      var group = (state.catalog || []).filter(function (g) { return g.id === route.provider })[0]
      tr.appendChild(el('td', 'muted', group ? String((group.models || []).length) : '—'))

      var actions = el('td')
      var row = el('div', 'row')
      var edit = el('button', '', '编辑')
      edit.addEventListener('click', function () { fillRouteForm(route) })
      row.appendChild(edit)
      var pick = el('button', '', '设为默认')
      pick.disabled = !route.active
      pick.title = route.active ? '' : '该路由尚未启用：先在下方「保存路由」写入 llm-pi-ai'
      pick.addEventListener('click', function () {
        var ids = group ? (group.models || []).map(function (m) { return m.id }) : []
        fillDefaultModelOptions(ids, state.defaultModel && state.defaultModel.provider === route.provider
          ? state.defaultModel.model : null)
        setDefaultModel(route.provider, $('m-defaultmodel').value)
      })
      row.appendChild(pick)
      actions.appendChild(row)
      tr.appendChild(actions)

      body.appendChild(tr)
    })
  }

  function routeHint(route) {
    var known = (state.routes || []).filter(function (r) { return r.provider === route })[0]
    if (!known) {
      $('m-hint').textContent = '“' + route + '”不在内置目录里，属于自建路由：必须填 baseURL、协议 api 和非空模型列表，'
        + '否则保存会被拒。建议先点「探测模型」自动填列表。'
      return
    }
    $('m-hint').textContent = known.active
      ? '路由已启用（settingsNs=' + known.settingsNs + '）。改完点「保存路由」立即生效。'
      : '路由尚未启用：填好 baseURL/凭据后点「保存路由」，它才会出现在会话可选的模型里。'
  }

  function fillRouteForm(route) {
    $('m-route').value = route.provider
    routeHint(route.provider)
    rpc('settings.describe', {}).then(function (value) {
      if (!value.ok) return
      var ns = (value.namespaces || []).filter(function (n) { return n.ns === 'llm-pi-ai' })[0]
      var stored = ns && ns.user && ns.user.providers ? ns.user.providers[route.provider] : null
      if (!stored) { log('路由 ' + route.provider + ' 尚无已保存的配置'); return }
      if (stored.apiKeyEnv) $('m-keyref').value = stored.apiKeyEnv
      if (stored.baseURL) $('m-baseurl').value = stored.baseURL
      $('m-api').value = stored.api || ''
      if (stored.models && stored.models.length) {
        $('m-models').value = stored.models.map(function (m) { return m.id }).join('\\n')
        fillDefaultModelOptions(stored.models.map(function (m) { return m.id }), null)
      }
      log('已载入路由 ' + route.provider + ' 的已保存配置')
    }).catch(function (error) {
      log('读取已保存配置失败：' + error.message, 'err')
    })
  }

  function routeProfileFromForm() {
    var profile = { apiKeyEnv: $('m-keyref').value.trim() }
    var baseURL = $('m-baseurl').value.trim()
    var api = $('m-api').value
    var models = $('m-models').value.split('\\n').map(function (line) { return line.trim() })
      .filter(function (line) { return line !== '' })
      .map(function (id) { return { id: id } })
    if (baseURL) profile.baseURL = baseURL
    if (api) profile.api = api
    if (models.length) profile.models = models
    return profile
  }

  function settingsRevision(ns) {
    return rpc('settings.describe', {}).then(function (value) {
      if (!value.ok) return undefined
      var found = (value.namespaces || []).filter(function (n) { return n.ns === ns })[0]
      return found ? found.revision : undefined
    })
  }

  $('m-reload').addEventListener('click', loadModels)

  $('m-route').addEventListener('change', function () { routeHint($('m-route').value.trim()) })

  $('m-writekey').addEventListener('click', function () {
    var ref = $('m-keyref').value.trim()
    var key = $('m-key').value
    if (!ref) { log('请填写凭据引用名', 'err'); return }
    if (!key) { log('请填写 API Key', 'err'); return }
    rpc('credentials.set', { ref: ref, value: key }).then(function () {
      $('m-key').value = ''
      log('凭据 ' + ref + ' 已写入', 'ok')
      return rpc('credentials.describe', { refs: [ref] })
    }).then(function (value) {
      var view = value.ok ? (value.credentials || {})[ref] : null
      log('凭据状态：' + JSON.stringify(view), 'ok')
    }).catch(function (error) {
      log('写入凭据失败：' + error.message, 'err')
      if (error.code === 'credential-rejected') {
        log('该引用被只读层遮蔽（source=env）：改启动环境后重启，页面无法覆盖。', 'err')
      }
    })
  })

  $('m-discover').addEventListener('click', function () {
    var route = $('m-route').value.trim()
    if (!route) { log('请填写路由名', 'err'); return }
    var payload = { settingsNs: 'llm-pi-ai', provider: route }
    var baseURL = $('m-baseurl').value.trim()
    var api = $('m-api').value
    var key = $('m-key').value
    if (baseURL) payload.baseURL = baseURL
    if (api) payload.api = api
    if (key) payload.apiKey = key
    $('m-hint').textContent = '探测中…'
    rpc('llm.discoverModels', payload).then(function (value) {
      var models = value.models || []
      $('m-models').value = models.map(function (m) { return m.id }).join('\\n')
      fillDefaultModelOptions(models.map(function (m) { return m.id }), null)
      $('m-hint').textContent = '探测到 ' + models.length + ' 个模型，已填入列表和默认模型选择框。'
        + '确认后点「保存路由」——保存后这条路由才启用，新会话也才能选它。'
      log('探测到 ' + models.length + ' 个模型', 'ok')
    }).catch(function (error) {
      $('m-hint').textContent = '探测失败：' + error.message
      log('探测失败：' + error.message, 'err')
    })
  })

  $('m-save').addEventListener('click', function () {
    var route = $('m-route').value.trim()
    if (!route) { log('请填写路由名', 'err'); return }
    var profile = routeProfileFromForm()
    if (!profile.apiKeyEnv) { log('请填写凭据引用名', 'err'); return }
    var patch = { providers: {} }
    patch.providers[route] = profile
    settingsRevision('llm-pi-ai').then(function (revision) {
      return rpc('settings.update', { ns: 'llm-pi-ai', patch: patch, expectedRevision: revision })
    }).then(function () {
      log('路由 ' + route + ' 已保存并启用', 'ok')
      return loadModels()
    }).then(function () {
      var group = (state.catalog || []).filter(function (g) { return g.id === route })[0]
      fillDefaultModelOptions(group ? (group.models || []).map(function (m) { return m.id }) : [], null)
      $('m-hint').textContent = '路由已保存并启用。现在可以点上面的「设为默认」让新会话使用它。'
    }).catch(function (error) {
      log('保存路由失败：' + error.message, 'err')
      if (error.code === 'settings-rejected') {
        log('设置被拒：该路由不在内置目录里，必须同时给出「协议 api」「baseURL」和非空模型列表。', 'err')
        $('m-hint').textContent = '保存被拒：' + error.message
      }
    })
  })

  $('m-clear').addEventListener('click', function () {
    var route = $('m-route').value.trim()
    if (!route) { log('请填写路由名', 'err'); return }
    settingsRevision('llm-pi-ai').then(function (revision) {
      return rpc('settings.mutate', {
        ns: 'llm-pi-ai',
        ops: [{ op: 'unset', path: ['providers', route] }],
        expectedRevision: revision,
      })
    }).then(function () {
      log('路由 ' + route + ' 已从用户层删除', 'ok')
      return loadModels()
    }).catch(function (error) {
      log('删除路由失败：' + error.message, 'err')
    })
  })

  function fillDefaultModelOptions(ids, preferred) {
    var select = $('m-defaultmodel')
    clear(select)
    if (!ids.length) {
      select.appendChild(el('option', '', '（还没有模型，先探测或保存路由）'))
      return
    }
    ids.forEach(function (id) {
      var option = el('option', '', id)
      option.value = id
      select.appendChild(option)
    })
    if (preferred && ids.indexOf(preferred) !== -1) select.value = preferred
  }

  function setDefaultModel(provider, model) {
    if (!provider) { log('请填写路由名', 'err'); return }
    if (!model) { log('请先选择一个模型', 'err'); return }
    settingsRevision('agent-default-model').then(function (revision) {
      return rpc('settings.update', {
        ns: 'agent-default-model',
        patch: { provider: provider, model: model },
        expectedRevision: revision,
      })
    }).then(function () {
      log('默认模型已设为 ' + provider + ' / ' + model, 'ok')
      return loadDefaultModel()
    }).catch(function (error) {
      log('设置默认模型失败：' + error.message, 'err')
    })
  }

  $('m-setdefault').addEventListener('click', function () {
    var route = $('m-route').value.trim()
    var active = (state.routes || []).filter(function (r) { return r.provider === route && r.active })[0]
    if (!active) {
      log('路由 ' + route + ' 尚未启用：先点「保存路由」把它写进 llm-pi-ai，再设为默认。', 'err')
      return
    }
    setDefaultModel(route, $('m-defaultmodel').value)
  })

  // ---------- tenants ----------
  function loadTenants() {
    return admin('tenants.list', {}).then(function (value) {
      state.tenants = value.items || []
      renderTenants()
      $('t-count').textContent = state.tenants.length + ' 个租户'
      show($('t-empty'), state.tenants.length === 0)
      log('tenants.list → ' + state.tenants.length + ' 条')
    }).catch(function (error) {
      show($('t-empty'), true)
      $('t-empty').textContent = '读取租户失败：' + error.message
      log('tenants.list 失败：' + error.message, 'err')
    })
  }

  function tenantAction(label, promise) {
    return promise.then(function () {
      log(label + ' 成功', 'ok')
      return loadTenants()
    }).catch(function (error) {
      log(label + ' 失败：' + error.message, 'err')
    })
  }

  function renderTenants() {
    var body = $('t-rows')
    clear(body)
    state.tenants.forEach(function (tenant) {
      var tr = el('tr')

      tr.appendChild(el('td', '', tenant.id))
      tr.appendChild(el('td', '', tenant.name))

      var enabled = el('td')
      enabled.appendChild(el('span', 'pill ' + (tenant.enabled ? 'ok' : 'warn'),
        tenant.enabled ? 'enabled' : 'disabled'))
      tr.appendChild(enabled)

      tr.appendChild(el('td', 'muted', tenant.network || '-'))
      tr.appendChild(el('td', 'muted', tenant.dataRoot))
      tr.appendChild(el('td', 'muted', tenant.workspaceRoot))

      var members = el('td')
      var list = el('div', 'members')
      var names = tenant.members || []
      if (names.length === 0) list.appendChild(el('span', 'muted', '—'))
      names.forEach(function (subject) {
        var chip = el('span', '', subject)
        var remove = el('button', '', '×')
        remove.title = '移除成员 ' + subject
        remove.addEventListener('click', function (event) {
          event.stopPropagation()
          tenantAction('移除成员 ' + subject,
            admin('members.remove', { id: tenant.id, subject: subject }))
        })
        chip.appendChild(remove)
        list.appendChild(chip)
      })
      var addSubject = el('input')
      addSubject.placeholder = '加成员'
      addSubject.size = 10
      addSubject.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter') return
        event.preventDefault()
        var subject = addSubject.value.trim()
        if (!subject) return
        tenantAction('添加成员 ' + subject,
          admin('members.add', { id: tenant.id, subject: subject }))
      })
      list.appendChild(addSubject)
      members.appendChild(list)
      tr.appendChild(members)

      var actions = el('td')
      var row = el('div', 'row')
      var toggle = el('button', '', tenant.enabled ? '禁用' : '启用')
      toggle.addEventListener('click', function (event) {
        event.stopPropagation()
        tenantAction((tenant.enabled ? '禁用 ' : '启用 ') + tenant.id,
          admin(tenant.enabled ? 'tenants.disable' : 'tenants.enable', { id: tenant.id }))
      })
      row.appendChild(toggle)

      var ensure = el('button', '', '建目录')
      ensure.title = 'users.ensure：预建该 subject 的 /global 目录'
      ensure.addEventListener('click', function (event) {
        event.stopPropagation()
        var subject = window.prompt('为哪个 subject 预建 /global 目录？')
        if (!subject) return
        admin('users.ensure', { subject: subject })
          .then(function (value) { log('users.ensure ' + subject + ' → ' + value.root, 'ok') })
          .catch(function (error) { log('users.ensure 失败：' + error.message, 'err') })
      })
      row.appendChild(ensure)

      var remove = el('button', 'danger', '删除')
      remove.addEventListener('click', function (event) {
        event.stopPropagation()
        var purge = window.confirm('删除 ' + tenant.id + '？\\n\\n确定 = 同时清除分区（purge）\\n取消 = 仅删除注册记录')
        tenantAction('删除 ' + tenant.id,
          admin('tenants.remove', { id: tenant.id, purge: purge }))
      })
      row.appendChild(remove)
      actions.appendChild(row)
      tr.appendChild(actions)

      body.appendChild(tr)
    })
  }

  $('t-refresh').addEventListener('click', loadTenants)
  $('t-new').addEventListener('click', function () { show($('t-form'), $('t-form').hidden) })
  $('t-cancel').addEventListener('click', function () { show($('t-form'), false) })
  $('t-form').addEventListener('submit', function (event) {
    event.preventDefault()
    var payload = {
      id: $('t-id').value.trim(),
      name: $('t-name').value.trim(),
      dataRoot: $('t-data').value.trim(),
      workspaceRoot: $('t-ws').value.trim()
    }
    var tools = $('t-tools').value.trim()
    if (tools) payload.toolsRoot = tools
    var network = $('t-net').value
    if (network) payload.network = network
    var members = $('t-members').value.split(',').map(function (s) { return s.trim() }).filter(Boolean)
    if (members.length) payload.members = members
    if (!payload.id || !payload.name || !payload.dataRoot || !payload.workspaceRoot) {
      log('id / name / dataRoot / workspaceRoot 都是必填', 'err')
      return
    }
    tenantAction('创建租户 ' + payload.id, admin('tenants.create', payload)).then(function () {
      show($('t-form'), false)
      $('t-form').reset()
    })
  })

  // ---------- sessions ----------
  function loadSessions() {
    return rpc('session.list', {}).then(function (value) {
      state.sessions = value.items || []
      renderSessions()
      $('s-count').textContent = state.sessions.length + ' 个会话'
      show($('s-empty'), state.sessions.length === 0)
      log('session.list → ' + state.sessions.length + ' 条')
    }).catch(function (error) {
      show($('s-empty'), true)
      $('s-empty').textContent = '读取会话失败：' + error.message
      log('session.list 失败：' + error.message, 'err')
    })
  }

  function titleOf(summary) {
    var values = summary.projections && summary.projections.values
    var title = values && values.title
    return typeof title === 'string' && title.length > 0 ? title : '(无标题)'
  }

  function renderSessions() {
    var box = $('s-rows')
    clear(box)
    state.sessions.forEach(function (summary) {
      var card = el('div')
      card.style.cssText = 'padding:6px 8px;border-bottom:1px solid var(--line);cursor:pointer'
      if (summary.sessionId === state.selected) card.style.background = '#1b2130'
      card.appendChild(el('div', '', titleOf(summary)))
      var meta = el('div', 'muted')
      meta.style.fontSize = '11px'
      meta.textContent = summary.sessionId.slice(0, 8) + ' · ' +
        new Date(summary.updatedAt).toLocaleString() +
        (summary.running ? ' · 运行中' : '') +
        (summary.blank ? ' · 空' : '')
      card.appendChild(meta)
      card.addEventListener('click', function () { openSession(summary.sessionId) })
      box.appendChild(card)
    })
  }

  function openSession(sessionId) {
    state.selected = sessionId
    state.items = []
    state.cursor = { assistant: null, reasoning: null }
    state.models = null
    state.running = false
    renderSessions()
    renderConversation()
    $('prompt').disabled = false
    $('send').disabled = false
    renderHead()
    rpc('session.models', { sessionId: sessionId }).then(function (models) {
      state.models = models
      renderHead()
      log('session.models → ' + models.current.provider + '/' + models.current.model +
        ' routable=' + models.routable + (models.routable ? '' : '（不可路由，发送会失败）'),
        models.routable ? 'ok' : 'err')
    }).catch(function (error) {
      log('session.models 失败：' + error.message, 'err')
    })
    rpc('session.history', { sessionId: sessionId }).then(function (value) {
      (value.events || []).forEach(function (entry) { applyEvent(entry.event) })
      if (value.projections && value.projections.values && value.projections.values.title) {
        state.title = value.projections.values.title
        renderHead()
      }
      renderConversation()
      log('session.history → ' + (value.events || []).length + ' 个事件，hasMore=' + value.hasMore)
    }).catch(function (error) {
      log('session.history 失败：' + error.message, 'err')
    })
  }

  function renderHead() {
    var head = $('s-head')
    clear(head)
    if (!state.selected) { head.appendChild(el('div', 'muted', '未选择会话。')); return }
    var title = el('div', '', state.title || '(无标题)')
    title.style.fontWeight = '600'
    head.appendChild(title)
    var grid = el('dl', 'kv')
    grid.style.marginTop = '6px'
    grid.appendChild(el('dt', '', 'sessionId'))
    grid.appendChild(el('dd', 'muted', state.selected))
    if (state.models) {
      grid.appendChild(el('dt', '', '模型'))
      grid.appendChild(el('dd', 'muted',
        state.models.current.provider + ' / ' + state.models.current.model))
      grid.appendChild(el('dt', '', 'routable'))
      var ok = el('dd', state.models.routable ? 'pill ok' : 'pill err',
        String(state.models.routable))
      grid.appendChild(ok)
      if (state.models.failures && state.models.failures.length) {
        grid.appendChild(el('dt', '', 'provider 失败'))
        grid.appendChild(el('dd', 'muted', state.models.failures.map(function (f) {
          return f.id + ': ' + f.message
        }).join(' | ')))
      }
    }
    head.appendChild(grid)
    var row = el('div', 'row')
    row.style.marginTop = '8px'
    var rename = el('button', '', '重命名')
    rename.addEventListener('click', function () {
      var next = window.prompt('新标题', state.title || '')
      if (next === null) return
      rpc('session.rename', { sessionId: state.selected, title: next }).then(function (value) {
        state.title = value.title
        renderHead()
        loadSessions()
        log('session.rename → ' + value.title, 'ok')
      }).catch(function (error) { log('session.rename 失败：' + error.message, 'err') })
    })
    row.appendChild(rename)
    head.appendChild(row)
  }

  $('s-refresh').addEventListener('click', loadSessions)
  $('s-new').addEventListener('click', function () { show($('s-form'), $('s-form').hidden) })
  $('s-cancel').addEventListener('click', function () { show($('s-form'), false) })
  $('s-form').addEventListener('submit', function (event) {
    event.preventDefault()
    var payload = {}
    var cwd = $('s-cwd').value.trim()
    if (cwd) payload.cwd = cwd
    rpc('session.create', payload).then(function (value) {
      log('session.create → ' + value.sessionId, 'ok')
      show($('s-form'), false)
      $('s-form').reset()
      return loadSessions().then(function () { openSession(value.sessionId) })
    }).catch(function (error) {
      log('session.create 失败：' + error.message, 'err')
    })
  })

  // ---------- conversation ----------
  function textOf(blocks) {
    if (!Array.isArray(blocks)) return ''
    var out = []
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i]
      if (block && block.type === 'text') out.push(block.text)
    }
    return out.join('')
  }

  function pushItem(item) {
    state.items.push(item)
    return item
  }

  function ensureAssistant() {
    if (!state.cursor.assistant) state.cursor.assistant = pushItem({ kind: 'assistant', text: '' })
    return state.cursor.assistant
  }

  function ensureReasoning() {
    if (!state.cursor.reasoning) state.cursor.reasoning = pushItem({ kind: 'reasoning', text: '' })
    return state.cursor.reasoning
  }

  function findTool(callId) {
    for (var i = state.items.length - 1; i >= 0; i--) {
      if (state.items[i].kind === 'tool' && state.items[i].callId === callId) return state.items[i]
    }
    return null
  }

  function applyEvent(event) {
    if (!event || !event.type) return
    var data = event.data || {}
    switch (event.type) {
      case 'turn/start':
        state.running = true
        state.cursor = { assistant: null, reasoning: null }
        pushItem({ kind: 'sys', text: '── turn ' + data.turn + ' 开始 ──' })
        break
      case 'turn/end': {
        state.running = false
        state.cursor = { assistant: null, reasoning: null }
        var reason = data.reason || {}
        var failed = reason.kind === 'error'
        var detail = ''
        if (failed && reason.error) detail = '：' + reason.error.message
        pushItem({
          kind: 'sys' + (failed ? ' err' : ''),
          text: '── turn ' + data.turn + ' 结束（' + reason.kind + '）' + detail + ' ──'
        })
        break
      }
      case 'step/start':
        state.cursor = { assistant: null, reasoning: null }
        break
      case 'user/message': {
        var text = textOf(data.content)
        if (!text) break
        var source = data.source || {}
        pushItem({ kind: source.kind === 'user' ? 'user' : 'context', text: text })
        break
      }
      case 'assistant/chunk': {
        var chunk = data.chunk || {}
        if (chunk.type === 'text-delta') ensureAssistant().text += chunk.text
        else if (chunk.type === 'reasoning-delta') ensureReasoning().text += chunk.text
        break
      }
      case 'assistant/message': {
        var item = ensureAssistant()
        var final = textOf((data.message || {}).content)
        if (final) item.text = final
        item.done = true
        if (data.usage) item.usage = data.usage
        state.cursor = { assistant: null, reasoning: null }
        break
      }
      case 'tool/call': {
        pushItem({
          kind: 'tool', callId: data.callId, name: data.name,
          args: data.arguments, status: 'running'
        })
        state.cursor = { assistant: null, reasoning: null }
        break
      }
      case 'tool/result': {
        var message = data.message || {}
        var block = (message.content || [])[0] || {}
        var target = findTool(block.toolCallId)
        if (!target) target = pushItem({ kind: 'tool', callId: block.toolCallId, name: '(未知工具)' })
        target.result = textOf(block.content)
        target.status = data.error ? 'error' : 'done'
        if (data.error) target.errorText = data.error.name + '/' + data.error.code
        state.cursor = { assistant: null, reasoning: null }
        break
      }
      case 'session/title':
        state.title = data.title
        renderHead()
        break
      default:
        break
    }
    scheduleRender()
  }

  function scheduleRender() {
    if (state.raf) return
    state.raf = window.requestAnimationFrame(function () {
      state.raf = 0
      renderConversation()
      $('stop').disabled = !state.running
    })
  }

  function renderConversation() {
    var box = $('conv')
    clear(box)
    if (state.items.length === 0) {
      box.appendChild(el('div', 'empty', '暂无消息。'))
      return
    }
    var stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40
    state.items.forEach(function (item) {
      if (item.kind === 'user' || item.kind === 'context') {
        var wrapper = el('div', 'msg ' + item.kind)
        wrapper.appendChild(el('div', 'who', item.kind === 'user' ? '用户' : '上下文注入'))
        wrapper.appendChild(el('div', 'body', item.text))
        box.appendChild(wrapper)
        return
      }
      if (item.kind === 'reasoning') {
        var reasoning = el('div', 'msg reasoning')
        reasoning.appendChild(el('div', 'who', '推理'))
        reasoning.appendChild(el('div', 'body', item.text))
        box.appendChild(reasoning)
        return
      }
      if (item.kind === 'assistant') {
        var assistant = el('div', 'msg')
        assistant.appendChild(el('div', 'who', '助手' +
          (item.done ? '' : '（流式中…）') +
          (item.usage ? ' · in ' + item.usage.inputTokens + ' / out ' + item.usage.outputTokens : '')))
        assistant.appendChild(el('div', 'body', item.text))
        box.appendChild(assistant)
        return
      }
      if (item.kind === 'tool') {
        var tool = el('div', 'msg tool' + (item.status === 'error' ? ' err' : ''))
        tool.appendChild(el('div', 'who', '工具 ' + item.name + ' · ' +
          (item.status === 'running' ? '执行中…' : item.status === 'error' ? '失败' : '完成') +
          (item.errorText ? ' · ' + item.errorText : '')))
        if (item.args) tool.appendChild(el('pre', '', item.args))
        if (item.result) tool.appendChild(el('pre', '', item.result))
        box.appendChild(tool)
        return
      }
      box.appendChild(el('div', 'msg ' + item.kind, item.text))
    })
    if (stick) box.scrollTop = box.scrollHeight
  }

  function sendPrompt() {
    var text = $('prompt').value
    if (!text.trim() || !state.selected) return
    $('prompt').value = ''
    state.running = true
    scheduleRender()
    rpc('session.prompt', {
      sessionId: state.selected,
      mode: 'queue',
      content: [{ type: 'text', text: text }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
    }).then(function (value) {
      log('session.prompt accepted' + (value.command ? ' command=' + JSON.stringify(value.command) : ''), 'ok')
      if (value.command && value.command.text) pushItem({ kind: 'sys', text: value.command.text })
      scheduleRender()
    }).catch(function (error) {
      state.running = false
      scheduleRender()
      log('session.prompt 失败：' + error.message, 'err')
      pushItem({ kind: 'sys err', text: '发送失败：' + error.message })
      scheduleRender()
    })
  }

  $('send').addEventListener('click', sendPrompt)
  $('prompt').addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendPrompt() }
  })
  $('stop').addEventListener('click', function () {
    if (!state.selected) return
    rpc('session.cancel', { sessionId: state.selected }).then(function () {
      log('session.cancel accepted', 'ok')
    }).catch(function (error) { log('session.cancel 失败：' + error.message, 'err') })
  })

  // ---------- mux stream ----------
  function closeMux() {
    if (state.mux) { state.mux.abort(); state.mux = null }
  }

  function openMux() {
    closeMux()
    var controller = new AbortController()
    state.mux = controller
    fetch('/api/events.mux', {
      headers: { authorization: 'Bearer ' + state.token },
      signal: controller.signal
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status)
      log('events.mux 已打开', 'ok')
      var reader = res.body.getReader()
      var decoder = new TextDecoder()
      var buffer = ''
      function pump() {
        return reader.read().then(function (result) {
          if (result.done) { log('events.mux 已关闭'); return }
          buffer += decoder.decode(result.value, { stream: true })
          var index
          while ((index = buffer.indexOf('\\n\\n')) >= 0) {
            var unit = buffer.slice(0, index)
            buffer = buffer.slice(index + 2)
            var line = null
            var lines = unit.split('\\n')
            for (var i = 0; i < lines.length; i++) {
              if (lines[i].indexOf('data: ') === 0) line = lines[i].slice(6)
            }
            if (line === null) continue
            try { handleFrame(JSON.parse(line)) } catch (e) { log('帧解析失败：' + e.message, 'err') }
          }
          return pump()
        })
      }
      return pump()
    }).catch(function (error) {
      if (controller.signal.aborted) return
      log('events.mux 失败：' + error.message, 'err')
    })
  }

  function handleFrame(frame) {
    if (!frame || !frame.payload) return
    var payload = frame.payload
    switch (payload.type) {
      case 'session/event':
        if (payload.sessionId === state.selected) applyEvent(payload.event)
        if (payload.event && payload.event.type === 'session/title' && payload.sessionId === state.selected) {
          state.title = payload.event.data.title
          renderHead()
        }
        break
      case 'session/projection':
        if (payload.sessionId === state.selected && payload.key === 'title') {
          state.title = payload.value
          renderHead()
        }
        break
      case 'session/subscribed':
        log('订阅会话 ' + String(payload.sessionId).slice(0, 8) + ' lastSeq=' + payload.lastSeq)
        break
      case 'stream/error':
        log('流错误：' + JSON.stringify(payload.error), 'err')
        break
      default:
        break
    }
  }

  // ---------- credentials ----------
  var credentialRef = ''

  function describeCredentials(ref) {
    credentialRef = ref
    return rpc('credentials.describe', { refs: [ref] }).then(function (value) {
      var view = (value.credentials || {})[ref] || {}
      renderCredential(ref, view)
      log('credentials.describe ' + ref + ' → configured=' + view.configured +
        ' source=' + (view.source || '-') + ' writable=' + view.writable)
    }).catch(function (error) {
      show($('c-empty'), true)
      $('c-empty').textContent = '查询失败：' + error.message
      log('credentials.describe 失败：' + error.message, 'err')
    })
  }

  function renderCredential(ref, view) {
    var body = $('c-rows')
    clear(body)
    show($('c-empty'), false)
    var tr = el('tr')

    tr.appendChild(el('td', '', ref))

    var configured = el('td')
    configured.appendChild(el('span', 'pill ' + (view.configured ? 'ok' : 'warn'),
      view.configured ? '已配置' : '未配置'))
    tr.appendChild(configured)

    var source = el('td')
    if (view.source) source.appendChild(el('span', 'pill', view.source))
    else source.appendChild(el('span', 'muted', '—'))
    tr.appendChild(source)

    var writable = el('td')
    writable.appendChild(el('span', 'pill ' + (view.writable ? 'ok' : 'err'),
      view.writable ? '可写' : '只读'))
    tr.appendChild(writable)

    var actions = el('td')
    var row = el('div', 'row')
    var write = el('button', '', '写入')
    write.disabled = !view.writable
    write.addEventListener('click', function () { openSetForm(ref) })
    row.appendChild(write)

    var clearButton = el('button', 'danger', '清除')
    clearButton.disabled = !view.writable
    clearButton.addEventListener('click', function () {
      rpc('credentials.unset', { ref: ref }).then(function () {
        log('credentials.unset ' + ref + ' 成功', 'ok')
        return describeCredentials(ref)
      }).catch(function (error) {
        log('credentials.unset 失败：' + error.message, 'err')
      })
    })
    row.appendChild(clearButton)
    actions.appendChild(row)
    tr.appendChild(actions)

    body.appendChild(tr)
  }

  function openSetForm(ref) {
    $('c-set-ref').textContent = ref + ' ='
    $('c-value').value = ''
    show($('c-set'), true)
    $('c-value').focus()
  }

  $('c-form').addEventListener('submit', function (event) {
    event.preventDefault()
    var ref = $('c-ref').value.trim()
    if (!ref) { log('请填写凭据引用名', 'err'); return }
    describeCredentials(ref)
  })

  $('c-set-cancel').addEventListener('click', function () {
    show($('c-set'), false)
    $('c-value').value = ''
  })

  $('c-set').addEventListener('submit', function (event) {
    event.preventDefault()
    var value = $('c-value').value
    if (!value) { log('凭据值不能为空（清空请用「清除」）', 'err'); return }
    rpc('credentials.set', { ref: credentialRef, value: value }).then(function () {
      $('c-value').value = ''
      show($('c-set'), false)
      log('credentials.set ' + credentialRef + ' 成功', 'ok')
      return describeCredentials(credentialRef)
    }).catch(function (error) {
      log('credentials.set 失败：' + error.message, 'err')
      if (error.code === 'credential-rejected') {
        log('该引用被只读层遮蔽（source=env）：改启动环境后重启，页面无法覆盖。', 'err')
      }
    })
  })

  // ---------- boot ----------
  var stored = ''
  try { stored = window.localStorage.getItem(TOKEN_KEY) || '' } catch (e) { stored = '' }
  if (stored) {
    $('token').value = stored
    log('已载入上次的 token，点「连接」继续')
  } else {
    log('填入 bearer token 后点「连接」。租户标签页需要 dsh:tenant-admin 作用域，会话与凭据标签页需要一个租户内的成员身份。')
  }
})()`
