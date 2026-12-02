/**
 * 租约接线下的 reconcile 行为：孤儿收养、终态清理、租约挂空清理、以及"别人持有就不碰"。
 *
 * 这些路径都是「答错时只会悄悄出错」的那种：多副本里一个副本把另一个的沙箱删掉，
 * 表现只是某人的会话突然断了。所以每条都在这里用假的 kubectl 与假的租约端口钉死。
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { ContainerCommandResult, ContainerExecOptions } from '@deepseek-ai/dsh-container'
import type { ContainerCliRunner } from '@deepseek-ai/dsh-container-transport'
import K8sContainerRuntime from '../src/index.ts'
import type { Config, SandboxLeaseKey, SandboxLeasePort, SandboxLeaseRecord } from '../src/index.ts'

const TENANT = 'sunce-1028'
const SUBJECT = 'investigator-1'
const HOST = 'host-a'

type ConfigOverrides = { [K in keyof Config]?: Config[K] | undefined }

const config = (overrides: ConfigOverrides = {}): Config => ({
  namespace: 'dsh',
  image: 'dsh-tool-exec:latest',
  kubectlBinary: 'kubectl',
  imagePullPolicy: 'IfNotPresent',
  toolExecPort: 8642,
  usersRoot: '/opt/dsh/.dsh/users',
  systemRoot: '/opt/dsh/.dsh/system',
  toolsRoot: '/opt/dsh/tools',
  pythonRoot: '/opt/dsh/.dsh/pyenv',
  workspaceClaim: 'dsh-workspace',
  claimRoot: '/opt/dsh',
  command: ['node', 'entry.mjs'],
  env: {},
  cliTimeoutMs: 300,
  startTimeoutMs: 5_000,
  statusPollMs: 5,
  readyTimeoutMs: 1_000,
  readyPollMs: 5,
  transportTimeoutMs: 5_000,
  sandboxCacheTtlMs: 5_000,
  ...overrides,
}) as Config

/** 假 kubectl：`get pods -l ... -o json` 返回预置 Pod 列表，`delete pod` 记下来。 */
class FakeCluster implements ContainerCliRunner {
  readonly calls: string[][] = []
  pods: Array<{ name: string; phase: string }> = []

  async run(args: readonly string[], _opts?: ContainerExecOptions): Promise<ContainerCommandResult> {
    this.calls.push([...args])
    // runKubectl 会在参数前面加 `-n <namespace>`，所以不能按位置第一个词判断动词。
    const verb = args.findIndex(a => a === 'get' || a === 'delete')
    if (verb >= 0 && args[verb] === 'get' && args[verb + 1] === 'pods') {
      const items = this.pods.map(pod => ({
        metadata: {
          name: pod.name,
          annotations: { 'dsh.dev/tenant': TENANT, 'dsh.dev/subject': SUBJECT },
        },
        status: { phase: pod.phase },
      }))
      return { exitCode: 0, stdout: JSON.stringify({ items }), stderr: '' }
    }
    if (verb >= 0 && args[verb] === 'delete') return { exitCode: 0, stdout: '', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  /** 逐个 Pod 的删除（不含 `-l` 批量收尸）。 */
  deletes(): string[][] {
    return this.calls.filter((c) => {
      const verb = c.findIndex(a => a === 'delete')
      return verb >= 0 && c[verb + 1] === 'pod' && c[verb + 2] !== undefined && !c[verb + 2]!.startsWith('-')
    })
  }
}

/** 假租约端口：记录调用，并可按需「被别人持有」。 */
class FakeLease implements SandboxLeasePort {
  readonly claims: Array<{ key: SandboxLeaseKey; ownerPod: string }> = []
  readonly releases: Array<{ key: SandboxLeaseKey; ownerPod: string; generation: number }> = []
  readonly renews: Array<{ key: SandboxLeaseKey; ownerPod: string; generation: number }> = []
  constructor(
    private readonly records: SandboxLeaseRecord[] = [],
    private readonly claimable = true,
    private readonly renewable = true,
  ) {}

  async claim(key: SandboxLeaseKey, ownerPod: string): Promise<{ generation: number } | undefined> {
    this.claims.push({ key, ownerPod })
    return this.claimable ? { generation: 2 } : undefined
  }

  async renew(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean> {
    this.renews.push({ key, ownerPod, generation })
    return this.renewable
  }

  async release(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean> {
    this.releases.push({ key, ownerPod, generation })
    return true
  }

  async listTenant(): Promise<readonly SandboxLeaseRecord[]> {
    return this.records
  }

  async listAll(): Promise<readonly SandboxLeaseRecord[]> {
    return this.records
  }
}

const FUTURE = new Date(Date.now() + 30_000).toISOString()
const PAST = new Date(Date.now() - 30_000).toISOString()

/** 启动 reconcile 是异步触发的（收尸之后），给它一点时间跑完。 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 60))
}

describe('container-k8s 租约 reconcile', () => {
  it('收养无租约的 Running 孤儿沙箱（Orphan adoption）', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-orphan', phase: 'Running' }]
    const lease = new FakeLease()

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(lease.claims).toHaveLength(1)
    expect(lease.claims[0]!.key).toEqual({ sandboxId: 'dsh-orphan', tenantId: TENANT, userId: SUBJECT })
    expect(lease.claims[0]!.ownerPod).toBe(HOST)
    expect(cluster.deletes()).toHaveLength(0)
  })

  it('终态沙箱：先删 Pod，再释放自己那一代租约', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-done', phase: 'Succeeded' }]
    const lease = new FakeLease([
      { sandboxId: 'dsh-done', tenantId: TENANT, userId: SUBJECT, ownerPod: HOST, generation: 3, expiresAt: PAST },
    ])

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(cluster.deletes().map(c => c[c.findIndex(a => a === 'delete') + 2])).toContain('dsh-done')
    expect(lease.releases).toHaveLength(1)
    expect(lease.releases[0]).toMatchObject({ ownerPod: HOST, generation: 3 })
  })

  it('租约还在但 Pod 已不存在：释放租约，不让它挂空', async () => {
    const cluster = new FakeCluster()
    cluster.pods = []
    const lease = new FakeLease([
      { sandboxId: 'dsh-gone', tenantId: TENANT, userId: SUBJECT, ownerPod: HOST, generation: 5, expiresAt: FUTURE },
    ])

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(lease.releases).toHaveLength(1)
    expect(lease.releases[0]!.key.sandboxId).toBe('dsh-gone')
    expect(lease.claims).toHaveLength(0)
  })

  it('租约被别人持有且未过期：不抢、不删（多副本互抢的根治）', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-theirs', phase: 'Running' }]
    const lease = new FakeLease([
      { sandboxId: 'dsh-theirs', tenantId: TENANT, userId: SUBJECT, ownerPod: 'host-b', generation: 7, expiresAt: FUTURE },
    ], false)

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(lease.claims).toHaveLength(0)
    expect(cluster.deletes()).toHaveLength(0)
    expect(lease.releases).toHaveLength(0)
  })

  it('租约已过期：接管（claim 被调用）', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-expired', phase: 'Running' }]
    const lease = new FakeLease([
      { sandboxId: 'dsh-expired', tenantId: TENANT, userId: SUBJECT, ownerPod: 'host-b', generation: 9, expiresAt: PAST },
    ])

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(lease.claims).toHaveLength(1)
    expect(lease.claims[0]!.key.sandboxId).toBe('dsh-expired')
    expect(cluster.deletes()).toHaveLength(0)
  })

  it('续约失败（所有权被接管）时丢掉本地引用，不再把它当自己的沙箱', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-mine', phase: 'Running' }]
    const lease = new FakeLease([
      { sandboxId: 'dsh-mine', tenantId: TENANT, userId: SUBJECT, ownerPod: HOST, generation: 4, expiresAt: FUTURE },
    ], true, false)

    new K8sContainerRuntime(new Context(), config({ lease, ownerPod: HOST }), cluster)
    await settle()

    expect(lease.renews).toHaveLength(1)
    expect(lease.renews[0]).toMatchObject({ ownerPod: HOST, generation: 4 })
    // 续约失败不该演变成删除动作（那会打断可能已经在别处继续的会话）
    expect(cluster.deletes()).toHaveLength(0)
  })

  it('未注入租约端口时完全退回单副本语义：不 claim、不额外删除', async () => {
    const cluster = new FakeCluster()
    cluster.pods = [{ name: 'dsh-orphan', phase: 'Running' }]

    new K8sContainerRuntime(new Context(), config(), cluster)
    await settle()

    expect(cluster.deletes()).toHaveLength(0)
    expect(cluster.calls.some(c => c.includes('get') && c.includes('pods'))).toBe(false)
  })
})
