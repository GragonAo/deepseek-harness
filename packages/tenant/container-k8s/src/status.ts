/**
 * 沙箱 Pod 的状态：观测结果、它的渲染，以及 \kubectl\ 输出的解析。
 * @module @deepseek-ai/dsh-container-k8s/status
 */
/** 运行中的沙箱 Pod 暴露给 host 的事实。 */
export interface SandboxStatus {
  /** Kubernetes 阶段；Pod 不存在时为 `Missing`。 */
  phase: string
  /** 沙箱运行起来后的 Pod IP。 */
  podIP?: string
  /** 是否所有容器都报告就绪。 */
  ready: boolean
  /** 创建 Pod 时记录下的 spec 指纹。 */
  fingerprint?: string
  /** 非运行状态的人可读说明（等待原因、init 失败、事件）。 */
  detail?: string
}

/** 沙箱一旦进入这些阶段就不会再自己走出来，只能重建。 */
export const terminalPhases = new Set(['Failed', 'Succeeded', 'Missing'])

/**
 * 把状态渲染成一句可据以行动的话。
 * @param status - 最后一次观测到的状态。
 * @returns 单行说明。
 */
export function describeStatus(status: SandboxStatus): string {
  const parts = [`phase=${status.phase}`, `ready=${status.ready}`]
  if (status.detail) parts.push(status.detail)
  return parts.join(' ')
}

/**
 * 从 `kubectl get pod -o json` 的输出推导状态。
 * @param json - Pod 文档。
 * @returns 阶段、就绪状态、IP、指纹，以及任何 waiting/terminated 原因。
 */
export function parsePodStatus(json: string): SandboxStatus {
  const pod = JSON.parse(json) as {
    status?: {
      phase?: string
      podIP?: string
      conditions?: { type: string; status: string }[]
      initContainerStatuses?: { state?: Record<string, { reason?: string; message?: string }> }[]
      containerStatuses?: { state?: Record<string, { reason?: string; message?: string }> }[]
    }
    metadata?: { annotations?: Record<string, string> }
  }
  const phase = pod.status?.phase ?? 'Unknown'
  const ready = (pod.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True')
  const detail: string[] = []
  for (const group of [pod.status?.initContainerStatuses, pod.status?.containerStatuses]) {
    for (const container of group ?? []) {
      const state = container.state ?? {}
      for (const [kind, value] of Object.entries(state)) {
        if (kind === 'running' || kind === 'terminated' && !value.reason) continue
        if (value.reason || value.message) detail.push(`${kind}: ${value.reason ?? ''}${value.message ? ` (${value.message})` : ''}`.trim())
      }
    }
  }
  return {
    phase,
    ready,
    ...(pod.status?.podIP ? { podIP: pod.status.podIP } : {}),
    ...(pod.metadata?.annotations?.['dsh.dev/spec-fingerprint'] ? { fingerprint: pod.metadata.annotations['dsh.dev/spec-fingerprint'] } : {}),
    ...(detail.length > 0 ? { detail: detail.join('; ') } : {}),
  }
}
