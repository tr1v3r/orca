import {
  isAiVaultSessionRecoverableEmpty,
  isAiVaultSessionResumableContent,
  type AiVaultSession
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import type { FileWithMtime, SessionFileDiscovery } from '../session-scanner-types'
import { sessionSortTime } from '../parsing/session-scanner-accumulator'
import { dedupeScannedSessions, sessionAliasKey } from '../parsing/session-root-dedup'
import { parsedSessionCacheRows } from '../parsing/session-scanner-candidate-parse'
import { codexSessionRootRank } from '../scanners/codex/codex-session-root-dedup'
import {
  peekSessionParseCacheEntry,
  sessionParseCacheInvalidationListeners,
  sessionParseCacheTranscriptPath
} from '../parse-cache/session-parse-cache-store'
import { withAntigravityArtifactPaths } from '../scanners/antigravity/antigravity-session-artifacts'
import { throwIfAiVaultScanCancelled } from '../scan-lifecycle/ai-vault-scan-cancellation'
import { yieldToEventLoop } from '../../../shared/concurrency/event-loop-yield'

const FILL_BATCH_FILES = 500

// The full row lives in the parse cache; `patch` holds what the scan changed after the cache (host, enrichment).
type UnlimitedSessionRecord = {
  key: string
  sortMs: number
  group: number
  patch?: Partial<AiVaultSession>
  row?: AiVaultSession
}

export type UnlimitedOverflowSink = {
  add(file: FileWithMtime): void
  settle(): Promise<void>
}

type PendingRoot = { agent: SessionFileDiscovery['agent']; rootDir: string; files: FileWithMtime[] }

/**
 * One Unlimited scan's index: discovery streams files here in batches, each batch is parsed through the
 * cache and dropped, and only a small record per session stays until the list has been paged out.
 */
export class UnlimitedSessionIndex {
  private records: UnlimitedSessionRecord[] = []
  private readonly pending = new Map<string, PendingRoot>()
  private pendingFiles = 0
  private running: Promise<void> = Promise.resolve()
  private failure: { error: unknown } | null = null
  private discoveredPaths: Map<string, string[]> | null
  // A transcript invalidated while the index lives keeps its last row, as a whole-list result would.
  private readonly pinned = new Map<string, AiVaultSession>()
  readonly dispose: () => void

  constructor(
    private readonly parseBatch: (discoveries: SessionFileDiscovery[]) => Promise<AiVaultSession[]>,
    keepDiscoveredPaths: boolean
  ) {
    this.discoveredPaths = keepDiscoveredPaths ? new Map() : null
    const pin = (key: string): void => {
      const session = this.pinned.has(key) ? undefined : peekSessionParseCacheEntry(key)?.session
      if (session) {
        this.pinned.set(key, session)
      }
    }
    sessionParseCacheInvalidationListeners.add(pin)
    this.dispose = () => {
      sessionParseCacheInvalidationListeners.delete(pin)
      this.pinned.clear()
      this.records = []
    }
  }

  sink(agent: SessionFileDiscovery['agent'], rootDir: string): UnlimitedOverflowSink {
    const id = `${agent}\0${rootDir}`
    return {
      add: (file) => {
        let root = this.pending.get(id)
        if (!root) {
          root = { agent, rootDir, files: [] }
          this.pending.set(id, root)
        }
        root.files.push(file)
        this.pendingFiles++
        const paths = this.discoveredPaths
        if (paths) {
          const list = paths.get(agent)
          if (list) {
            list.push(file.path)
          } else {
            paths.set(agent, [file.path])
          }
        }
      },
      settle: () => this.settle(false)
    }
  }

  /** Waits for every streamed file, then hands over their paths for the journal's native-coverage check. */
  async finishDiscovery(): Promise<ReadonlyMap<string, readonly string[]>> {
    await this.settle(true)
    await this.running
    this.throwIfFailed()
    const paths = this.discoveredPaths ?? new Map<string, string[]>()
    this.discoveredPaths = null
    return paths
  }

  // One batch parses while the next fills, so discovery never queues the whole tree.
  private async settle(force: boolean): Promise<void> {
    while (this.pendingFiles >= FILL_BATCH_FILES || (force && this.pendingFiles > 0)) {
      await this.running
      this.throwIfFailed()
      if (this.pendingFiles >= FILL_BATCH_FILES || (force && this.pendingFiles > 0)) {
        const batch = [...this.pending.values()]
        this.pending.clear()
        this.pendingFiles = 0
        this.running = this.parseBatch(batch.map((root) => ({ ...root }))).then(
          (sessions) => this.addSessions(sessions, batch),
          (error: unknown) => {
            this.failure ??= { error }
          }
        )
      }
    }
  }

  private throwIfFailed(): void {
    if (this.failure) {
      throw this.failure.error
    }
  }

  addSessions(sessions: readonly AiVaultSession[], roots: readonly PendingRoot[] = []): void {
    // Keep the discovery's path string rather than a warm row's decoded copy.
    const pathStrings =
      roots.length > 0
        ? new Map(roots.flatMap((root) => root.files.map((file) => [file.path, file.path])))
        : null
    for (const session of sessions) {
      const origin = parsedSessionCacheRows.get(session)
      const key = origin?.key ?? session.filePath
      const cached = origin?.cached
      const record: UnlimitedSessionRecord = {
        key: pathStrings?.get(key) ?? key,
        sortMs: sessionSortTime(session),
        group: hashGroup(sessionAliasKey(session) ?? session.id)
      }
      if (cached && this.pinned.has(record.key)) {
        // Invalidated before this parse: the fresh row replaces the pinned older one.
        this.pinned.set(record.key, cached)
      }
      if (!cached) {
        record.row = session
      } else if (cached !== session) {
        const patch = shallowPatch(cached, session)
        if (patch) {
          record.patch = patch
        }
      }
      this.records.push(record)
    }
  }

  get size(): number {
    return this.records.length
  }

  filePaths(): Set<string> {
    return new Set(
      this.records.map(
        (record) => record.row?.filePath ?? sessionParseCacheTranscriptPath(record.key)
      )
    )
  }

  /** Settle alias groups across batches, then order the list as one sorted array. */
  async finish(signal?: AbortSignal): Promise<void> {
    const byGroup = this.records.map((_, index) => index)
    byGroup.sort((left, right) => this.records[left].group - this.records[right].group)
    const dropped = new Set<number>()
    let loads = 0
    for (let start = 0; start < byGroup.length;) {
      let end = start + 1
      while (
        end < byGroup.length &&
        this.records[byGroup[end]].group === this.records[byGroup[start]].group
      ) {
        end++
      }
      if (end - start > 1) {
        throwIfAiVaultScanCancelled(signal)
        const members = byGroup.slice(start, end).sort((left, right) => left - right)
        for (const index of losingMembers(
          members.map((index) => [index, this.load(this.records[index])])
        )) {
          dropped.add(index)
        }
        loads += members.length
        if (loads >= 1024) {
          loads = 0
          await yieldToEventLoop()
        }
      }
      start = end
    }
    this.records = this.records.filter((_, index) => !dropped.has(index))
    this.records.sort(
      (left, right) =>
        right.sortMs - left.sortMs || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    )
  }

  async *pages(
    pageSize: number,
    discoveries: readonly SessionFileDiscovery[],
    signal?: AbortSignal
  ): AsyncGenerator<AiVaultSession[]> {
    const artifactDiscoveries = discoveries
      .filter((discovery) => discovery.antigravityArtifactPaths?.size)
      .map((discovery) => ({ ...discovery, files: [], scopeFiles: undefined }))
    const records = this.records
    this.records = []
    try {
      for (let start = 0; start < records.length; start += pageSize) {
        throwIfAiVaultScanCancelled(signal)
        const page: AiVaultSession[] = []
        for (const record of records.slice(start, start + pageSize)) {
          const session = this.load(record)
          if (!session) {
            // Fail rather than send a list that silently lacks a row.
            throw new Error('History cache row unavailable; refresh to rescan.')
          }
          page.push(session)
        }
        yield withAntigravityArtifactPaths(page, artifactDiscoveries)
      }
    } finally {
      this.dispose()
    }
  }

  private load(record: UnlimitedSessionRecord): AiVaultSession | null {
    if (record.row) {
      return record.row
    }
    // Writes were confirmed before paging and invalidated rows are pinned, so a miss is a read failure.
    const cached = this.pinned.get(record.key) ?? peekSessionParseCacheEntry(record.key)?.session
    if (!cached) {
      return null
    }
    return record.patch ? { ...cached, ...record.patch } : cached
  }
}

function losingMembers(members: readonly [number, AiVaultSession | null][]): number[] {
  const byId = new Map<string, number>()
  const losers: number[] = []
  for (const [index, session] of members) {
    if (!session) {
      continue
    }
    const previous = byId.get(session.id)
    if (previous !== undefined) {
      losers.push(previous)
    }
    byId.set(session.id, index)
  }
  const sessions = new Map<AiVaultSession, number>()
  for (const [index, session] of members) {
    if (session && byId.get(session.id) === index) {
      sessions.set(session, index)
    }
  }
  // A batch parsed each Codex copy alone; pick among copies of one rollout as its single candidate would.
  const codexCopies = new Map<string, AiVaultSession[]>()
  const contenders: AiVaultSession[] = []
  for (const session of sessions.keys()) {
    const alias = session.agent === 'codex' ? sessionAliasKey(session) : null
    const copies = alias ? codexCopies.get(alias) : undefined
    if (copies) {
      copies.push(session)
    } else if (alias) {
      codexCopies.set(alias, [session])
    } else {
      contenders.push(session)
    }
  }
  for (const copies of codexCopies.values()) {
    copies.sort(
      (a, b) =>
        codexSessionRootRank(a.codexHome) - codexSessionRootRank(b.codexHome) ||
        Number(a.filePath.endsWith('.zst')) - Number(b.filePath.endsWith('.zst')) ||
        (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0)
    )
    contenders.push(copies.find(isReadable) ?? copies[0])
  }
  const kept = new Set(dedupeScannedSessions(contenders))
  for (const [session, index] of sessions) {
    if (!kept.has(session)) {
      losers.push(index)
    }
  }
  return losers
}

function isReadable(session: AiVaultSession): boolean {
  return isAiVaultSessionResumableContent(session) || isAiVaultSessionRecoverableEmpty(session)
}

function shallowPatch(
  cached: AiVaultSession,
  session: AiVaultSession
): Partial<AiVaultSession> | undefined {
  let patch: Record<string, unknown> | undefined
  const target = session as unknown as Record<string, unknown>
  const source = cached as unknown as Record<string, unknown>
  for (const key of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if (source[key] !== target[key]) {
      patch ??= {}
      patch[key] = target[key]
    }
  }
  return patch as Partial<AiVaultSession> | undefined
}

// Groups only need to bring alias rows together; a rare collision just dedupes a few unrelated rows by their real keys.
function hashGroup(value: string): number {
  let low = 0x811c9dc5
  let high = 0x01000193
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    low = Math.imul(low ^ code, 0x01000193)
    high = Math.imul(high ^ code, 0x5bd1e995)
  }
  // Small-integer range keeps the record free of a boxed number.
  return (high ^ (low >>> 7)) & 0x3fffffff
}
