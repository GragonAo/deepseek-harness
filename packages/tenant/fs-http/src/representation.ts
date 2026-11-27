/**
 * 文件面的 HTTP 表示层：一条目录条目、类型名、ETag 与条件请求的判定，以及应答的构造。
 *
 * 这一层不碰作用域表，也不碰租户：进来的只有路径、stat 与请求头，出去的是 `Response`。
 * @module @deepseek-ai/dsh-tenant-fs-http/representation
 */

import { extname } from 'node:path'
import { stat } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import type { Target } from './roots.ts'

/** 目录列表里的一条。 */
export interface DirectoryEntry {
  /** 目录内的条目名。 */
  name: string
  /** 条目是什么。 */
  type: 'file' | 'dir' | 'other'
  /** 文件的字节数。 */
  size?: number
  /** 修改时间（epoch 毫秒）。 */
  modifiedAt?: number
  /** 文件的当前 ETag：`PUT` 用它回给 `If-Match`。 */
  etag?: string
}

/** 文件面会点名的内容类型；其余一律按字节流应答。 */
const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.pdf', 'application/pdf'],
  ['.zip', 'application/zip'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.yaml', 'application/yaml; charset=utf-8'],
  ['.yml', 'application/yaml; charset=utf-8'],
])

/**
 * 按扩展名给出内容类型。
 * @param relative - 文件的相对路径。
 * @returns 内容类型；认不出来时是 `application/octet-stream`。
 */
export function contentTypeOf(relative: string): string {
  return CONTENT_TYPES.get(extname(relative).toLowerCase()) ?? 'application/octet-stream'
}

/**
 * 由文件的大小与修改时间推出这一版内容的 ETag。
 *
 * 两者每次写入都会变，而「写临时文件再改名到位」会改变修改时间，所以客户端读回的值正是它下一次
 * `If-Match` 必须重复的值。内容摘要能回答同一个问题，代价是每个 `GET` 都要把文件读两遍。
 * @param info - 文件的 stat。
 * @returns 带引号的 ETag。
 */
export function etagOf(info: BigIntStats): string {
  return `"${info.size.toString(16)}-${info.mtimeNs.toString(16)}"`
}

/**
 * 一个 `If-None-Match` 头是否点中了当前版本。
 * @param header - 头值；没有时为 null。
 * @param etag - 当前 ETag。
 * @returns 客户端手里的副本是否就是当前版本。
 */
export function matches(header: string | null, etag: string): boolean {
  if (header === null) return false
  return header.split(',').some((candidate) => {
    const value = candidate.trim()
    return value === '*' || value.replace(/^W\//, '') === etag
  })
}

/**
 * 用当前的 `If-Match` 条件比对一次写入。
 * @param header - `If-Match` 头；客户端没给时为 null。
 * @param current - 文件现在的 stat；不存在时为 `undefined`。
 * @returns 要应答的 `412`；可以继续写时为 `undefined`。
 */
export function precondition(header: string | null, current: BigIntStats | undefined): Response | undefined {
  if (header === null) return undefined
  if (header.trim() === '*') {
    if (current === undefined) return jsonError(412, 'file-conflict', 'If-Match: * 要求这个文件已经存在')
    return undefined
  }
  const wanted = header.trim().replace(/^W\//, '')
  const actual = current === undefined ? undefined : etagOf(current)
  if (actual === wanted) return undefined
  return jsonError(412, 'file-conflict', `文件已被改动：If-Match 是 ${wanted}，当前是 ${actual ?? '（不存在）'}；重新读取后再写`)
}

/**
 * 把一条目录条目描述成响应里的形态。
 * @param name - 条目名。
 * @param info - 它的 stat。
 * @param isDir - 它是不是目录。
 * @returns 该条目。
 */
export function describe(name: string, info: BigIntStats, isDir: boolean): DirectoryEntry {
  if (isDir) return { name, type: 'dir' }
  if (!info.isFile()) return { name, type: 'other' }
  return { name, type: 'file', size: Number(info.size), modifiedAt: Number(info.mtimeMs), etag: etagOf(info) }
}

/**
 * 取一条路径的 stat，把「这里什么都没有」当成正常答案。
 * @param path - 要 stat 的路径。
 * @returns 它的 stat；什么都没有时为 `undefined`。
 */
export async function statOrUndefined(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true })
  } catch (error: unknown) {
    // 只有「这里什么都没有」是正常答案。权限或 I/O 错误属于这次操作自己的失败，
    // 不能报成文件不存在。
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

/**
 * 把一次路径解析失败映射成它的应答。
 * @param target - 解析失败的目标。
 * @returns 要应答的响应。
 */
export function failureResponse(target: Extract<Target, { ok: false }>): Response {
  switch (target.code) {
    case 'file-path-invalid':
      return jsonError(400, target.code, target.message)
    case 'file-scope-unknown':
      return jsonError(404, target.code, target.message)
    case 'file-scope-unavailable':
    case 'file-root-missing':
      // 配置了却不在磁盘上的根是部署错误：答 404 会把一个部署从未建过的空作用域报出来。
      return jsonError(503, target.code, target.message)
    default:
      return jsonError(500, 'internal', '未知的路径解析结果')
  }
}

/**
 * 构造一条 JSON 应答。
 * @param status - HTTP 状态。
 * @param body - JSON 正文。
 * @param headers - 追加的头。
 * @returns 该响应。
 */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

/**
 * 构造一条错误应答。
 * @param status - HTTP 状态。
 * @param code - 稳定的机器可读错误码。
 * @param message - 面向人的说明。
 * @param headers - 追加的头。
 * @returns 该响应。
 */
export function jsonError(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message } }, headers)
}
