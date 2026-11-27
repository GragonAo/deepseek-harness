/**
 * 多租户文件面（`ctx.tenantFsHttp`）：把当前 (租户, 用户) 的五个宿主目录合成一个字节通道。
 *
 * 上层业务按「作用域 + 路径」读写服务器上的真实文件，不必知道 DSH 把它们放在哪个目录、更不必变成
 * 沙箱里的进程；模型下一轮读同一个路径时看到的正是业务侧刚写进去的那份字节。
 *
 * 它注入 `tenantAuth` 与 `tenants`：每个请求先认证凭据、再按成员身份解析出 (租户, 用户)，然后才解析
 * 路径。存在 `webServer` 时它注册一条 `prefix` 路由（默认 `/files`）；不存在时（headless、测试）
 * 仍然以 `fetch` 形式为进程内调用者服务。整个请求跑在 `@deepseek-ai/dsh-tenant` 的共享入口观察器里，
 * 与业务面 `/api` 同一条日志链路。
 *
 * 方法：`GET` 读字节，`HEAD` 只读头部（里面有 ETag），`PUT` 写字节，`DELETE` 删一个文件，
 * `GET /{prefix}/{scope}?path=<dir>` 列目录。ETag 由文件的大小与修改时间推出，任何写入都会改变它：
 * 客户端读出、编辑、带 `If-Match` 写回，并发的写入方会让那次写答 `412` 而不是悄悄赢。本面不存状态，
 * 文件系统就是唯一的记录。
 *
 * 按模块分工：`config` 是配置默认值与可写作用域校验，`roots` 是作用域根与路径解析，`representation`
 * 是 HTTP 表示层。服务类声明在本文件：仓库的配置目录生成器只从包的入口文件里认插件类与它的
 * `static Config`。读写被限制在请求自己的作用域根内：根与目标最近的已存在祖先都取 `realpath`，
 * 所以 `..` 与可写目录里的符号链接都到不了根外。
 *
 * @module @deepseek-ai/dsh-tenant-fs-http
 */

import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import { bridgeFetchRequest } from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { enterTenantCaller, observeFetchRequest, TenantError, sandboxSessionDirOf } from '@deepseek-ai/dsh-tenant'
import type { RequestTrace } from '@deepseek-ai/dsh-tenant'
import { TenantAuthError } from '@deepseek-ai/dsh-tenant-auth'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_PATH, DEFAULT_MAX_BYTES, resolveWritableScopes } from './config.ts'
import {
  contentTypeOf,
  describe,
  etagOf,
  failureResponse,
  json,
  jsonError,
  matches,
  precondition,
  statOrUndefined,
} from './representation.ts'
import type { DirectoryEntry } from './representation.ts'
import { DEFAULT_WRITABLE_SCOPES, decodeSegments, plainSegments, resolveTarget, scopeRoots } from './roots.ts'
import type { FileScope, ScopeRoot } from './roots.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tenantFsHttp: TenantFsHttp
  }
}

/** 文件面配置。 */
export interface Config {
  /** 应答前缀。 */
  path?: string
  /** 跨案件工作目录的部署根；缺省时 `global` 作用域不可用。 */
  usersRoot?: string
  /** 系统树的部署根；缺省时 `system` 作用域不可用。 */
  systemRoot?: string
  /** 接受的 `PUT` 请求体上限（字节）。 */
  maxBytes?: number
  /**
   * 本部署接受写入与删除的作用域名，默认 `session` 与 `user`。
   *
   * 点名别的作用域（通常是 `global`，其目录存放主体维护的跨案件资产）是让它可写的唯一方式；
   * 写了不认识的域名则拒绝加载。
   */
  writableScopes?: string[]
  /**
   * `session` 作用域的 `PUT` 是否可以创建它点名的会话目录，默认 `false`。
   *
   * 默认由会话自己的第一条命令创建那个目录，所以写一个从未运行过的会话会答
   * `404 file-session-unknown`。业务侧在模型跑第一条命令之前就往会话里传文件的部署（用户把文档
   * 附在开场消息上）把它设为 `true`：目录改由宿主建出来，沙箱随后对同一路径的 `mkdir -p` 仍然
   * 幂等，两个写入方因此认同一个目录。会话 id 必须是会话目录名的形状
   * （`/sessions/<id>` 正是沙箱会挂载的那一层），目标路径仍然照常解析在该作用域根之内。
   */
  createSessionDirs?: boolean
}

/** 写入时先落到的临时文件名后缀；列表会跳过带它的条目。 */
const TEMP_SUFFIX = '.dsh-tmp.'

/**
 * 把一条已由 `resolveTarget` 校验过的相对路径切成段。
 * @param relative - `/` 连接的相对路径。
 * @returns 各段。
 */
function splitRelative(relative: string): string[] {
  return relative.length === 0 ? [] : relative.split('/')
}

/** 多租户文件面，注册为 `ctx.tenantFsHttp`。 */
export class TenantFsHttp extends Service {
  static inject = ['tenantAuth', 'tenants']
  static Config: z<Config> = z.object({
    path: z.string().default(DEFAULT_PATH),
    usersRoot: z.string(),
    systemRoot: z.string(),
    maxBytes: z.natural().min(1).default(DEFAULT_MAX_BYTES),
    writableScopes: z.array(z.string()).default([...DEFAULT_WRITABLE_SCOPES]),
    createSessionDirs: z.boolean().default(false),
  })

  /** 本部署接受写入与删除的作用域。 */
  private readonly writableScopes: ReadonlySet<FileScope>

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'tenantFsHttp')
    this.writableScopes = resolveWritableScopes(config.writableScopes ?? [...DEFAULT_WRITABLE_SCOPES])
    // 路由是一项可选服务端贡献：headless 上下文仍然为进程内调用者提供 `fetch`，
    // 而带 `webServer` 的上下文在同一前缀上一并应答 HTTP。
    ctx.inject(['webServer'], (webCtx) => {
      const route: WebRoute = {
        kind: 'prefix',
        path: this.prefix,
        handler: (req, res) => bridgeFetchRequest(req, res, { fetch: request => this.fetch(request) }, this.limit),
      }
      webCtx.effect(() => webCtx.webServer.register(route), 'tenant-fs-http: file route')
    })
  }

  /** 本面应答的前缀，不带尾斜杠。 */
  get prefix(): string {
    const configured = (this.config.path ?? DEFAULT_PATH).trim()
    const trimmed = configured.endsWith('/') ? configured.slice(0, -1) : configured
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  }

  /** 接受的请求体上限。 */
  private get limit(): number {
    return this.config.maxBytes ?? DEFAULT_MAX_BYTES
  }

  /**
   * 认证一次请求、解析出它充当的租户与主体，再从该主体自己的作用域根应答。
   *
   * 整个交换跑在共享入口观察器里，所以一次文件请求与它的 `/api` 同级请求用同一个相关性 id 记日志，
   * 并且 id 会回写在响应的 `x-request-id` 头上。
   * @param request - 入站请求；`authorization` 头携带 bearer 令牌。
   * @returns 文件应答，或失败关闭的 401/403/500。
   */
  async fetch(request: Request): Promise<Response> {
    return await observeFetchRequest(this.ctx.logger, 'files', request, trace => this.answer(request, trace))
  }

  /**
   * 应答一次已被观察的请求，把凭据证明的身份记到 trace 上，让访问日志报得出这次请求属于谁。
   * @param request - 入站请求。
   * @param trace - 这次请求的相关性 id 与身份。
   * @returns 本面拥有的响应。
   */
  private async answer(request: Request, trace: RequestTrace): Promise<Response> {
    try {
      const caller = await enterTenantCaller(
        { authenticate: authorization => this.ctx.tenantAuth.authenticate(authorization), tenants: this.ctx.tenants },
        request,
        trace,
      )
      // 平台凭据证明不了任何租户，因此也寻址不到任何文件：每个作用域都挂在租户记录与主体上。
      if (caller === undefined) {
        throw new TenantAuthError('INVALID_TOKEN', '文件面需要租户作用域的凭据')
      }
      const { tenant, subject } = caller
      const roots = scopeRoots({
        tenant,
        subject,
        usersRoot: this.config.usersRoot,
        systemRoot: this.config.systemRoot,
        writableScopes: this.writableScopes,
      })
      return await this.serve(request, roots)
    } catch (error: unknown) {
      if (error instanceof TenantAuthError) {
        trace.code = error.code
        return jsonError(401, error.code, error.message, { 'www-authenticate': 'Bearer' })
      }
      if (error instanceof TenantError) {
        trace.code = error.code
        return jsonError(403, error.code, error.message)
      }
      trace.code = 'internal'
      this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
      return jsonError(500, 'internal', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 把一次已认证请求分派到读取、写入或列目录。
   * @param request - 已认证的请求。
   * @param roots - 这次请求的 (租户, 主体) 的作用域表。
   * @returns 该操作的响应。
   */
  private async serve(request: Request, roots: ReadonlyMap<FileScope, ScopeRoot>): Promise<Response> {
    const url = new URL(request.url)
    const prefix = this.prefix
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      return jsonError(404, 'file-not-found', `不在 ${prefix} 之下：${url.pathname}`)
    }
    const method = request.method
    if (method !== 'GET' && method !== 'HEAD' && method !== 'PUT' && method !== 'DELETE') {
      return jsonError(405, 'method-not-allowed', `${method} 不支持：文件面只有 GET、HEAD、PUT 与 DELETE`, { allow: 'GET, HEAD, PUT, DELETE' })
    }
    const raw = url.pathname.slice(prefix.length).split('/').filter(segment => segment.length > 0)
    const scope = raw[0]
    if (scope === undefined) {
      return jsonError(400, 'file-path-invalid', `缺少作用域段：应形如 ${prefix}/<session|user|case|global|system>/<path>`)
    }
    // 只有一个作用域段就是列目录，再深就是点名一个条目。列目录的目录由 `?path=` 给出，到达时已解码。
    if (raw.length === 1) {
      // 整个作用域永远不是一次写入或删除的单位：调用方点名它要改的那一个文件，其余都不随之发生。
      if (method === 'PUT' || method === 'DELETE') {
        return jsonError(400, 'file-path-invalid', `要${method === 'PUT' ? '写' : '删'}的文件需要一个名字，不能整个作用域一起${method === 'PUT' ? '写' : '删'}`)
      }
      const requested = plainSegments((url.searchParams.get('path') ?? '').split('/'))
      return await this.list(roots, scope, requested)
    }
    const segments = decodeSegments(raw.slice(1))
    if (method === 'PUT') return await this.put(request, roots, scope, segments)
    if (method === 'DELETE') return await this.remove(roots, scope, segments)
    return await this.read(request, roots, scope, segments, method === 'HEAD')
  }

  /**
   * 列一个作用域里的某个目录。
   * @param roots - 这次请求的作用域表。
   * @param scope - URL 里的作用域名。
   * @param requested - 目录的各段；有一段不安全时为 `undefined`。
   * @returns JSON 列表，或该路径对应的失败。
   */
  private async list(
    roots: ReadonlyMap<FileScope, ScopeRoot>,
    scope: string,
    requested: readonly string[] | undefined,
  ): Promise<Response> {
    const target = await resolveTarget(roots, scope, requested)
    if (!target.ok) return failureResponse(target)
    const info = await statOrUndefined(target.hostPath)
    if (info === undefined) return jsonError(404, 'file-not-found', `${target.root.scope} 作用域里没有这个目录：${target.relative}`)
    if (!info.isDirectory()) {
      return jsonError(409, 'file-not-directory', `${target.relative} 是文件不是目录：直接 GET ${this.prefix}/${target.root.scope}/${target.relative} 读它`)
    }
    const entries: DirectoryEntry[] = []
    for (const dirent of await readdir(target.hostPath, { withFileTypes: true })) {
      // 正在写入的临时文件不是客户端该看到、也不该寻址的条目。
      if (dirent.name.includes(TEMP_SUFFIX)) continue
      const entryPath = join(target.hostPath, dirent.name)
      const entryStat = await statOrUndefined(entryPath)
      if (entryStat === undefined) continue
      entries.push(describe(dirent.name, entryStat, dirent.isDirectory()))
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    return json(200, {
      scope: target.root.scope,
      path: target.relative,
      writable: target.root.writable,
      entries,
    })
  }

  /**
   * 读一个文件；客户端已经有这一版时答 `304`。
   * @param request - 请求，它的 `if-none-match` 可能点名了缓存的那一版。
   * @param roots - 这次请求的作用域表。
   * @param scope - URL 里的作用域名。
   * @param segments - 文件的各段；有一段不安全时为 `undefined`。
   * @param headOnly - 只答头部，不带正文。
   * @returns 文件字节，或该路径对应的失败。
   */
  private async read(
    request: Request,
    roots: ReadonlyMap<FileScope, ScopeRoot>,
    scope: string,
    segments: readonly string[] | undefined,
    headOnly: boolean,
  ): Promise<Response> {
    const target = await resolveTarget(roots, scope, segments)
    if (!target.ok) return failureResponse(target)
    if (target.relative === '') {
      return jsonError(400, 'file-path-invalid', `要读的文件需要一个名字；列目录用 GET ${this.prefix}/${target.root.scope}`)
    }
    const info = await statOrUndefined(target.hostPath)
    if (info === undefined) return jsonError(404, 'file-not-found', `${target.root.scope} 作用域里没有这个文件：${target.relative}`)
    if (info.isDirectory()) {
      return jsonError(409, 'file-is-directory', `${target.relative} 是目录；列目录用 GET ${this.prefix}/${target.root.scope}?path=${target.relative}`)
    }
    const etag = etagOf(info)
    const headers: Record<string, string> = {
      etag,
      'last-modified': new Date(Number(info.mtimeMs)).toUTCString(),
      'cache-control': 'private, no-cache',
    }
    if (matches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers })
    }
    headers['content-type'] = contentTypeOf(target.relative)
    headers['content-length'] = info.size.toString()
    if (headOnly) return new Response(null, { status: 200, headers })
    const body = Readable.toWeb(createReadStream(target.hostPath)) as unknown as ReadableStream<Uint8Array>
    return new Response(body, { status: 200, headers })
  }

  /**
   * 在一个 `If-Match` 条件下写一个文件。
   * @param request - 正文即新内容的请求。
   * @param roots - 这次请求的作用域表。
   * @param scope - URL 里的作用域名。
   * @param segments - 文件的各段；有一段不安全时为 `undefined`。
   * @returns 新版本的大小与 ETag，或该路径对应的失败。
   */
  private async put(
    request: Request,
    roots: ReadonlyMap<FileScope, ScopeRoot>,
    scope: string,
    segments: readonly string[] | undefined,
  ): Promise<Response> {
    const target = await resolveTarget(roots, scope, segments)
    if (!target.ok) return failureResponse(target)
    const root = target.root
    if (!root.writable) {
      return jsonError(403, 'file-readonly', `${root.scope} 作用域是只读的：${root.dir} 由业务侧或运维写入，沙箱与前端都只读`)
    }
    const relative = splitRelative(target.relative)
    if (relative.length === 0) {
      return jsonError(400, 'file-path-invalid', `要写的文件需要一个名字；不能写整个 ${root.scope} 作用域`)
    }
    // 会话作用域只往已存在的会话里写。那些目录由平台建——会话第一条命令在同一个挂载上跑
    // `mkdir -p /sessions/<id>`——除非本部署允许业务侧在那条命令跑之前就传文件
    // （`createSessionDirs`）；那时写入自己把目录建出来，沙箱随后的 `mkdir -p` 看到的还是它。
    if (root.scope === 'session') {
      const [sessionId, ...rest] = relative
      if (sessionId === undefined || rest.length === 0) {
        return jsonError(400, 'file-path-invalid', '会话作用域要写成 <sessionId>/<文件路径>；会话目录本身不是文件')
      }
      const sessionDir = join(root.dir, sessionId)
      const existing = await statOrUndefined(sessionDir)
      if (existing === undefined && this.config.createSessionDirs === true) {
        // 一个永远当不成会话目录的名字（`sandboxSessionDirOf` 会答 undefined）会造出一个任何会话都
        // 写不进去的目录，所以它仍算未知会话，而不是变成一个新建的会话。
        if (sandboxSessionDirOf(sessionId) === undefined) {
          return jsonError(400, 'file-path-invalid', `不是合法的会话 id：${sessionId}（会话 id 直接成为它自己的目录名）`)
        }
        await mkdir(sessionDir, { recursive: true })
      } else if (existing === undefined || !existing.isDirectory()) {
        return jsonError(404, 'file-session-unknown', `没有这个会话目录：${sessionId}（会话目录由会话启动时创建）`)
      }
    }
    const current = await statOrUndefined(target.hostPath)
    if (current !== undefined && current.isDirectory()) {
      return jsonError(409, 'file-is-directory', `${target.relative} 是目录，不能当文件写`)
    }
    const conflict = precondition(request.headers.get('if-match'), current)
    if (conflict !== undefined) return conflict
    const bounded = await this.body(request)
    if (bounded instanceof Response) return bounded
    // 写到目标旁边再改名到位：读者看到的要么是旧文件、要么是新文件，不会是写了一半的；
    // 一次中断的写入也不留下任何会被列表暴露的残骸。
    await mkdir(dirname(target.hostPath), { recursive: true })
    const temp = join(dirname(target.hostPath), `.${basename(target.hostPath)}${TEMP_SUFFIX}${randomBytes(6).toString('hex')}`)
    try {
      await writeFile(temp, bounded)
      await rename(temp, target.hostPath)
    } catch (error: unknown) {
      await unlink(temp).catch(() => {
        // 写入本身失败时临时文件已经不在了，没有别的东西要清理。
      })
      throw error
    }
    const written = await stat(target.hostPath, { bigint: true })
    const etag = etagOf(written)
    return json(200, { scope: root.scope, path: target.relative, size: Number(written.size), etag }, { etag })
  }

  /**
   * 在一个可写作用域里删除一个文件。
   *
   * 部署没在 `writableScopes` 里点名的作用域答 `403`：写一个目录的权限就是从中删除的权限，
   * 把它们分开就等于允许调用方摧毁它无权替换的东西。目录一律拒绝：目录的内容是否随之而去是业务
   * 判断，这条字节通道替它做不了。
   * @param roots - 这次请求的作用域表。
   * @param scope - URL 里的作用域名。
   * @param segments - 文件的各段；有一段不安全时为 `undefined`。
   * @returns 删除确认，或该路径对应的失败。
   */
  private async remove(
    roots: ReadonlyMap<FileScope, ScopeRoot>,
    scope: string,
    segments: readonly string[] | undefined,
  ): Promise<Response> {
    const target = await resolveTarget(roots, scope, segments)
    if (!target.ok) return failureResponse(target)
    const root = target.root
    if (!root.writable) {
      return jsonError(403, 'file-readonly', `${root.scope} 作用域是只读的：${root.dir} 由业务侧或运维写入，沙箱与前端都只读`)
    }
    const info = await statOrUndefined(target.hostPath)
    if (info === undefined) {
      return jsonError(404, 'file-not-found', `${root.scope} 作用域里没有这个文件：${target.relative}`)
    }
    if (info.isDirectory()) {
      return jsonError(409, 'file-is-directory', `${target.relative} 是目录；文件面只删文件，删目录由业务侧决定`)
    }
    await unlink(target.hostPath)
    return json(200, { scope: root.scope, path: target.relative, removed: true })
  }

  /**
   * 在字节上限之内读取请求体。
   * @param request - 要读的请求。
   * @returns 请求体，或改答的 `413` 响应。
   */
  private async body(request: Request): Promise<Buffer | Response> {
    const declared = request.headers.get('content-length')
    if (declared !== null && Number(declared) > this.limit) {
      return jsonError(413, 'file-too-large', `请求体 ${declared} 字节超过上限 ${this.limit}（maxBytes）`)
    }
    const buffer = Buffer.from(await request.arrayBuffer())
    if (buffer.byteLength > this.limit) {
      return jsonError(413, 'file-too-large', `请求体 ${buffer.byteLength} 字节超过上限 ${this.limit}（maxBytes）`)
    }
    return buffer
  }
}

export default TenantFsHttp
export type { DirectoryEntry } from './representation.ts'
