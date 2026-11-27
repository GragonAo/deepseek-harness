/**
 * 配置读取的原语：一个按路径下钻的读取器，以及「有这个值就带上这个键」的展开辅助。
 *
 * 每个取值都真检查并给出中文诊断：拼错字段名、类型不符都在这一层被点名，而不是静默取默认值——
 * 静默忽略会让部署以为某项已生效，而实际跑的是默认值。
 * @module @deepseek-ai/dsh-tenant-app/config/reader
 * @param message - 诊断前缀。
 */
/** 配置有误时抛出的错误；消息里指明是哪个字段、期望什么。 */
export class TenantAppConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TenantAppConfigError'
  }
}

/** 一段配置的取值器：把“缺了”与“给错了”讲清楚，并拒绝拼错的字段名。 */
export class Reader {
  constructor(
    private readonly path: string,
    private readonly source: Record<string, unknown>,
  ) {}

  /**
   * 子配置的取值器。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  child(key: string): Reader {
    const value = this.source[key]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是对象`)
    }
    return new Reader(this.full(key), value as Record<string, unknown>)
  }

  /**
   * 可选的子配置；给了就按对象校验，没给返回 `undefined`。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalChild(key: string): Reader | undefined {
    return this.source[key] === undefined ? undefined : this.child(key)
  }

  /**
   * 必填的非空字符串。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  string(key: string): string {
    const value = this.source[key]
    if (typeof value !== 'string' || value.length === 0) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是非空字符串`)
    }
    return value
  }

  /**
   * 可选的非空字符串。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalString(key: string): string | undefined {
    return this.source[key] === undefined ? undefined : this.string(key)
  }

  /**
   * 必填的有限数字。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  number(key: string): number {
    const value = this.source[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是数字`)
    }
    return value
  }

  /**
   * 可选的有限数字。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalNumber(key: string): number | undefined {
    return this.source[key] === undefined ? undefined : this.number(key)
  }

  /**
   * 可选的正整数；并发上限这类取值用它，`0` 与小数都在这里被拒。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalPositiveInteger(key: string): number | undefined {
    if (this.source[key] === undefined) return undefined
    const value = this.number(key)
    if (!Number.isInteger(value) || value < 1) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是正整数`)
    }
    return value
  }

  /**
   * 可选的非负整数；`retryAttempts` 这类「零是有效取值」的项用它。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalNonNegativeInteger(key: string): number | undefined {
    if (this.source[key] === undefined) return undefined
    const value = this.number(key)
    if (!Number.isInteger(value) || value < 0) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是非负整数`)
    }
    return value
  }

  /**
   * 可选的 0..1 比例（两端含）；`decreaseFactor` / `retryJitterRatio` 这类比例取值用它。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalRatio(key: string): number | undefined {
    if (this.source[key] === undefined) return undefined
    const value = this.number(key)
    if (value < 0 || value > 1) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是 0 到 1 之间的数字`)
    }
    return value
  }

  /**
   * 必填的布尔。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  boolean(key: string): boolean {
    const value = this.source[key]
    if (typeof value !== 'boolean') throw new TenantAppConfigError(`${this.full(key)} 必须是布尔值`)
    return value
  }

  /**
   * 可选的布尔。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalBoolean(key: string): boolean | undefined {
    return this.source[key] === undefined ? undefined : this.boolean(key)
  }

  /**
   * 必填的枚举值。
   * @param key - 键名。
   * @param allowed - 允许的取值。
   * @returns 该键的取值。
   */
  oneOf<T extends string>(key: string, allowed: readonly T[]): T {
    const value = this.string(key)
    if (!allowed.includes(value as T)) {
      throw new TenantAppConfigError(`${this.full(key)} 只能是 ${allowed.join(' / ')}，收到 ${value}`)
    }
    return value as T
  }

  /**
   * 可选的枚举值。
   * @param key - 键名。
   * @param allowed - 允许的取值。
   * @returns 该键的取值；没给时为 `undefined`。
   */
  optionalOneOf<T extends string>(key: string, allowed: readonly T[]): T | undefined {
    return this.source[key] === undefined ? undefined : this.oneOf(key, allowed)
  }

  /**
   * 必填的字符串数组。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  stringArray(key: string): string[] {
    const value = this.source[key]
    if (!Array.isArray(value)) throw new TenantAppConfigError(`${this.full(key)} 必须是数组`)
    return value.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw new TenantAppConfigError(`${this.full(key)}[${index}] 必须是非空字符串`)
      }
      return entry
    })
  }

  /**
   * 可选的字符串数组。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalStringArray(key: string): string[] | undefined {
    return this.source[key] === undefined ? undefined : this.stringArray(key)
  }

  /**
   * 可选的字符串字典；`env` 这类环境变量表用它。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalStringMap(key: string): Record<string, string> | undefined {
    const value = this.source[key]
    if (value === undefined) return undefined
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是对象`)
    }
    const map: Record<string, string> = {}
    for (const [name, entry] of Object.entries(value)) {
      if (typeof entry !== 'string') throw new TenantAppConfigError(`${this.full(key)}.${name} 必须是字符串`)
      map[name] = entry
    }
    return map
  }

  /**
   * 配置里的全部字段名。
   * @returns 该键对应的取值。
   */
  keys(): string[] {
    return Object.keys(this.source)
  }

  /**
   * 本层的原始内容，交给需要整体转交的字段（如逐行的插件配置）。
   * @returns 该键对应的取值。
   */
  raw(): Record<string, unknown> {
    return this.source
  }

  /**
   * 必填的数组。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  array(key: string): unknown[] {
    const value = this.source[key]
    if (!Array.isArray(value)) throw new TenantAppConfigError(`${this.full(key)} 必须是数组`)
    return value
  }

  /**
   * 可选的对象数组，元素原样返回。
   *
   * 沙箱的 `tolerations` 用它：每一项的形状由 k8s 定义（`key`/`operator`/`value`/`effect`/
   * `tolerationSeconds`，除 `operator` 外都可省略），逐字段建模只会让两种定义慢慢漂开，
   * 因此这里只校验「是数组」「元素是对象」。
   * @param key - 字段名。
   * @returns 对象数组；字段缺失时为 `undefined`。
   */
  optionalObjectArray(key: string): Record<string, unknown>[] | undefined {
    const value = this.source[key]
    if (value === undefined) return undefined
    if (!Array.isArray(value)) throw new TenantAppConfigError(`${this.full(key)} 必须是数组`)
    return value.map((entry, index) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new TenantAppConfigError(`${this.full(key)}[${index}] 必须是对象`)
      }
      return entry as Record<string, unknown>
    })
  }

  /**
   * 可选的对象（原样返回），沙箱的 `affinity` 用它。
   * @param key - 字段名。
   * @returns 对象；字段缺失时为 `undefined`。
   */
  optionalObject(key: string): Record<string, unknown> | undefined {
    const value = this.source[key]
    if (value === undefined) return undefined
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TenantAppConfigError(`${this.full(key)} 必须是对象`)
    }
    return value as Record<string, unknown>
  }

  /**
   * 可选的数组。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  optionalArray(key: string): unknown[] | undefined {
    return this.source[key] === undefined ? undefined : this.array(key)
  }

  /**
   * 字段的全名，用于诊断。
   * @param key - 键名。
   * @returns 该键对应的取值。
   */
  full(key: string): string {
    return `${this.path}.${key}`
  }

  /**
   * 拒绝本层不认识的字段。拼错字段名必须响亮失败：静默忽略会让部署以为某项已生效，
   * 而实际跑的是默认值。
 * @param allowed - 允许出现的键名。
 * @returns 无；取值不合法时抛错。
   */
  rejectUnknown(allowed: readonly string[]): void {
    const unknown = this.keys().filter(key => !allowed.includes(key))
    if (unknown.length > 0) {
      throw new TenantAppConfigError(`${this.path} 有未知字段：${unknown.join(', ')}；可用字段：${allowed.join(', ')}`)
    }
  }
}

/**
 *
 * 把“读到就带上”写成一处，省掉每个可选字段的三目。
 * @param key - 键名。
 * @param value - 该键的取值。
 * @returns 有值就带上这个键的对象，否则为空对象。
 */
export function present<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : { [key]: value }
}
