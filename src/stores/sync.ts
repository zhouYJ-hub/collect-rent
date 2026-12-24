import { computed, nextTick, ref, watch } from 'vue'
import { defineStore } from 'pinia'

import { useRentStore, isRentRecord } from '@/stores/rent'
import type { RentRecord } from '@/types'
import { base64ToUtf8, utf8ToBase64 } from '@/utils/base64'

const SYNC_CONFIG_KEY = 'zyj-collect-rent:sync:v1'
const AUTO_PUSH_DELAY_MS = 3000
/** 回到页面时自动拉取的最小间隔 */
const VISIBILITY_PULL_INTERVAL_MS = 5 * 60 * 1000

/** GitHub 云同步配置（Token 仅保存在本机浏览器，不会打进构建产物） */
export interface SyncConfig {
  /** GitHub 用户名 */
  owner: string
  /** 存数据的仓库名（建议私有仓库） */
  repo: string
  /** 分支名，默认 main */
  branch: string
  /** 仓库内的 JSON 文件路径 */
  path: string
  /** Fine-grained Personal Access Token（仅需该仓库 Contents 读写权限） */
  token: string
  /** 修改记录后自动上传 */
  autoPush: boolean
  lastSyncAt?: number | null
}

interface GitHubContentResponse {
  sha?: unknown
  content?: unknown
}

const DEFAULT_CONFIG: SyncConfig = {
  // 本项目专属默认值：数据存独立私有仓库 rent-data，新设备打开即预填
  owner: 'zhouYJ-hub',
  repo: 'rent-data',
  branch: 'main',
  path: 'data/records.json',
  token: '',
  // 新设备默认开启「修改后自动同步」；旧设备沿用各自保存的开关状态
  autoPush: true,
  lastSyncAt: null
}

function loadConfig(): SyncConfig {
  try {
    const raw = localStorage.getItem(SYNC_CONFIG_KEY)
    if (!raw) return { ...DEFAULT_CONFIG }
    const parsed = JSON.parse(raw) as Partial<SyncConfig>
    return { ...DEFAULT_CONFIG, ...parsed }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

function persistConfig(config: SyncConfig): void {
  try {
    localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(config))
  } catch {
    // 存储不可用时忽略
  }
}

function isConfigValid(config: SyncConfig): boolean {
  return Boolean(
    config.owner.trim() &&
      config.repo.trim() &&
      config.branch.trim() &&
      config.path.trim() &&
      config.token.trim()
  )
}

function repoApiBase(config: SyncConfig): string {
  // 自动去掉误填的 .git 后缀（如 rent-data.git）
  const repo = config.repo.trim().replace(/\.git$/i, '')
  return `https://api.github.com/repos/${encodeURIComponent(
    config.owner.trim()
  )}/${encodeURIComponent(repo)}`
}

function apiUrl(config: SyncConfig): string {
  const path = config.path.trim().replace(/^\/+/, '')
  return `${repoApiBase(config)}/contents/${encodeURI(path)}`
}

function authHeaders(config: SyncConfig): Record<string, string> {
  return {
    Authorization: `Bearer ${config.token.trim()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  }
}

interface RemoteFile {
  sha: string | null
  content: string
}

/**
 * 404 自动诊断：区分三种情况
 * ① 仓库不存在 / Token 无权访问（GitHub 对无权仓库也返回 404）
 * ② 分支不存在（空仓库没有 main 分支）
 * ③ 文件路径不可写
 */
async function diagnose404(config: SyncConfig): Promise<string> {
  const headers = authHeaders(config)
  const repoRes = await fetch(repoApiBase(config), { headers, cache: 'no-store' })

  if (repoRes.status === 404) {
    return '404：仓库不存在或 Token 无权访问。请检查：① 用户名是否为 zhouYJ-hub（大小写一致）② 仓库名是否为 rent-data（不用带 .git 或网址）③ 创建 Token 时 Repository access 是否勾选了 rent-data'
  }
  if (repoRes.status === 401 || repoRes.status === 403) {
    return 'Token 无效或权限不足（需勾选该仓库 Contents: Read and write）'
  }
  if (!repoRes.ok) {
    return `无法访问仓库（HTTP ${repoRes.status}），请稍后重试`
  }

  const branchRes = await fetch(
    `${repoApiBase(config)}/branches/${encodeURIComponent(config.branch.trim())}`,
    { headers, cache: 'no-store' }
  )
  if (branchRes.status === 404) {
    return `404：分支「${config.branch.trim() || 'main'}」不存在。rent-data 可能是空仓库（创建时没勾选 README）——请打开 rent-data 仓库页面点击 “Add a README file” 自动创建 main 分支，或把配置里的分支改成仓库实际分支`
  }

  return '404：云端文件路径不可写，请检查文件路径配置'
}

/** 拉取云端 JSON 文件；不存在时返回 null */
async function fetchRemote(config: SyncConfig): Promise<RemoteFile | null> {
  const url = `${apiUrl(config)}?ref=${encodeURIComponent(config.branch.trim())}`
  const res = await fetch(url, { headers: authHeaders(config), cache: 'no-store' })

  if (res.status === 404) return null
  if (res.status === 401 || res.status === 403) {
    throw new Error('Token 无效或没有权限（需勾选该仓库的 Contents: Read and write）')
  }
  if (!res.ok) {
    throw new Error(`读取云端数据失败（HTTP ${res.status}）`)
  }

  const data = (await res.json()) as GitHubContentResponse
  const sha = typeof data.sha === 'string' ? data.sha : null
  let content = typeof data.content === 'string' ? base64ToUtf8(data.content) : ''

  // 文件超过 1MB 时 Contents API 不返回内容（content 为空、encoding 为 none），
  // 需改用 raw 媒体类型直接拉取原文件（GitHub 支持到 100MB）
  if (!content && sha) {
    const rawRes = await fetch(url, {
      headers: { ...authHeaders(config), Accept: 'application/vnd.github.raw' },
      cache: 'no-store'
    })
    if (!rawRes.ok) {
      throw new Error(`读取云端数据失败（HTTP ${rawRes.status}）`)
    }
    content = await rawRes.text()
  }

  // 空文件按「云端无数据」处理，避免 JSON.parse('') 误报格式错误
  return content ? { sha, content } : null
}

/** 只取云端文件的 sha（覆盖写用），不下载内容；文件不存在返回 null */
async function fetchRemoteSha(config: SyncConfig): Promise<string | null> {
  const url = `${apiUrl(config)}?ref=${encodeURIComponent(config.branch.trim())}`
  const res = await fetch(url, { headers: authHeaders(config), cache: 'no-store' })

  if (res.status === 404) return null
  if (res.status === 401 || res.status === 403) {
    throw new Error('Token 无效或没有权限（需勾选该仓库的 Contents: Read and write）')
  }
  if (!res.ok) {
    throw new Error(`读取云端数据失败（HTTP ${res.status}）`)
  }

  const data = (await res.json()) as GitHubContentResponse
  return typeof data.sha === 'string' ? data.sha : null
}

/** 解析云端 JSON，兼容 { records: [...] } 与纯数组两种格式 */
function parseRemotePayload(content: string): RentRecord[] {
  try {
    const parsed: unknown = JSON.parse(content)
    if (Array.isArray(parsed)) return parsed.filter(isRentRecord)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray((parsed as { records?: unknown }).records)
    ) {
      return ((parsed as { records: unknown[] }).records).filter(isRentRecord)
    }
    return []
  } catch {
    throw new Error('云端数据格式不正确，无法解析')
  }
}

async function pushRemote(
  config: SyncConfig,
  records: RentRecord[],
  sha: string | null
): Promise<void> {
  const payload = {
    version: 1,
    exportedAt: Date.now(),
    records
  }
  const body = JSON.stringify({
    message: `sync: 更新收房租数据 ${new Date().toISOString()}`,
    content: utf8ToBase64(JSON.stringify(payload, null, 2)),
    branch: config.branch.trim(),
    ...(sha ? { sha } : {})
  })

  const res = await fetch(apiUrl(config), {
    method: 'PUT',
    headers: authHeaders(config),
    body
  })

  if (res.status === 401 || res.status === 403) {
    throw new Error('Token 无效或没有权限（需勾选该仓库的 Contents: Read and write）')
  }
  if (res.status === 409) {
    throw new Error('云端刚被其他设备修改，请再同步一次合并后重试')
  }
  if (res.status === 404 || res.status === 422) {
    throw new Error(await diagnose404(config))
  }
  if (!res.ok) {
    throw new Error(`上传云端数据失败（HTTP ${res.status}）`)
  }
}

/**
 * 双向合并：按 id 对齐，updatedAt 新的一方胜出。
 * 删除通过墓碑记录（deleted=true）同步，最后操作的一方生效。
 */
function mergeRecords(local: RentRecord[], remote: RentRecord[]): RentRecord[] {
  const map = new Map<string, RentRecord>()
  for (const record of local) map.set(record.id, record)
  for (const record of remote) {
    const existing = map.get(record.id)
    if (!existing || record.updatedAt > existing.updatedAt) {
      map.set(record.id, record)
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 用于比较两份记录列表是否有差异（墓碑也参与比较） */
function serializeRecords(list: RentRecord[]): string {
  return JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)))
}

export const useSyncStore = defineStore('sync', () => {
  const rent = useRentStore()

  const config = ref<SyncConfig>(loadConfig())
  const syncing = ref(false)
  const lastError = ref<string | null>(null)

  const configured = computed(() => isConfigValid(config.value))
  const lastSyncAt = computed(() => config.value.lastSyncAt ?? null)

  let suppressEcho = false
  let pushTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 同步核心：拉取云端 → 与本地合并（含删除墓碑）→ 按需回写。
   * forcePush=true 时无论是否有差异都上传（手动同步/自动上传共用）。
   */
  async function syncCore(forcePush: boolean): Promise<boolean> {
    const remote = await fetchRemote(config.value)
    const remoteRecords = remote ? parseRemotePayload(remote.content) : []
    const merged = mergeRecords(rent.records, remoteRecords)

    const localChanged = serializeRecords(merged) !== serializeRecords(rent.records)
    const remoteChanged = serializeRecords(merged) !== serializeRecords(remoteRecords)

    if (localChanged) {
      suppressEcho = true
      rent.replaceAll(merged)
      await nextTick()
    }

    if (forcePush || remoteChanged) {
      await pushRemote(config.value, merged, remote?.sha ?? null)
    }

    config.value = { ...config.value, lastSyncAt: Date.now() }
    persistConfig(config.value)
    return localChanged || remoteChanged
  }

  /** 手动「立即同步」：双向合并 + 强制上传 */
  async function sync(): Promise<void> {
    if (syncing.value) return
    if (!configured.value) throw new Error('请先完整填写并保存同步配置')

    syncing.value = true
    lastError.value = null
    try {
      await syncCore(true)
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : '同步失败，请检查网络与配置'
      throw error
    } finally {
      suppressEcho = false
      syncing.value = false
    }
  }

  /** 后台静默拉取：启动时 / 回到页面时调用，失败不打扰用户 */
  async function backgroundPull(): Promise<void> {
    if (syncing.value || !configured.value) return
    syncing.value = true
    try {
      await syncCore(false)
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : '后台同步失败'
    } finally {
      suppressEcho = false
      syncing.value = false
    }
  }

  /** 记录变化（增/改/删/切换已收）后的自动上传：同样先合并，绝不覆盖其他设备 */
  async function autoPush(): Promise<void> {
    if (syncing.value || !configured.value) return
    syncing.value = true
    try {
      await syncCore(true)
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : '自动同步失败'
    } finally {
      suppressEcho = false
      syncing.value = false
    }
  }

  /**
   * 清空全部数据：把空记录数组直接写回云端并清空本机。
   * 这是全项目唯一允许「不先合并就覆盖云端」的路径：
   * 用户在双重确认后主动发起的全量重置，云端 git 历史保留每一版可找回。
   */
  async function resetAll(): Promise<void> {
    if (syncing.value) return
    if (!configured.value) throw new Error('请先完整填写并保存同步配置')

    syncing.value = true
    lastError.value = null
    try {
      const sha = await fetchRemoteSha(config.value)
      await pushRemote(config.value, [], sha)
      suppressEcho = true
      rent.replaceAll([])
      await nextTick()
      config.value = { ...config.value, lastSyncAt: Date.now() }
      persistConfig(config.value)
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : '清空失败，请检查网络与配置'
      throw error
    } finally {
      suppressEcho = false
      syncing.value = false
    }
  }

  function scheduleAutoPush(): void {
    if (pushTimer) clearTimeout(pushTimer)
    pushTimer = setTimeout(() => {
      pushTimer = null
      void autoPush()
    }, AUTO_PUSH_DELAY_MS)
  }

  // 监听本地记录变化，防抖后自动上传（开启「修改后自动同步」时生效）
  watch(
    () => rent.records,
    () => {
      if (suppressEcho || syncing.value) return
      if (!config.value.autoPush || !configured.value) return
      scheduleAutoPush()
    },
    { deep: true }
  )

  // 应用启动后自动从云端拉取最新数据（静默合并）
  setTimeout(() => {
    void backgroundPull()
  }, 800)

  // 从其他应用切回本页面时自动刷新云端数据（5 分钟内不重复拉取）
  function handleVisibilityChange(): void {
    if (document.visibilityState !== 'visible') return
    if (!configured.value) return
    const last = config.value.lastSyncAt ?? 0
    if (Date.now() - last < VISIBILITY_PULL_INTERVAL_MS) return
    void backgroundPull()
  }

  document.addEventListener('visibilitychange', handleVisibilityChange)

  function updateConfig(patch: Partial<Omit<SyncConfig, 'lastSyncAt'>>): void {
    config.value = { ...config.value, ...patch }
    persistConfig(config.value)
  }

  return {
    config,
    configured,
    syncing,
    lastSyncAt,
    lastError,
    sync,
    autoPush,
    resetAll,
    updateConfig
  }
})
