import { describe, expect, it, vi } from 'vitest'
import type { WslMoveDriverDeps } from './execution/wsl-move-driver-ports'
import type { WslMoveProgressEvent } from '../../../shared/wsl-move/wsl-move-driver-types'

const calls = vi.hoisted((): string[] => [])
const journalSleptWslMove = vi.hoisted(() => vi.fn())

vi.mock('./execution/wsl-move-driver-plan', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareWslMove: async () => ({
    host: { environmentId: 'env-1', name: 'Ubuntu' },
    plan: { distro: 'Ubuntu', mappedDrives: [] },
    exported: {},
    scope: {
      workspaceIds: ['repo-1::\\\\wsl.localhost\\Ubuntu\\home\\u\\p'],
      workspaceKeys: new Set()
    },
    blockers: []
  })
}))
vi.mock('./execution/wsl-move-driver-pause', () => ({
  pauseWslMoveScope: async () => {
    calls.push('pause')
    return { panes: [] }
  }
}))
vi.mock('./terminal-state/wsl-move-slept-scrollback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readSleptScrollback: async () => ({ buffers: new Map(), problems: [], dispose: () => {} })
}))
vi.mock('./execution/wsl-move-driver-journal', () => ({ journalSleptWslMove }))

const { moveProjectsToWslHost } = await import('./wsl-move-driver')

const FOCUS = {
  activeWorktreeId: 'repo-1::\\\\wsl.localhost\\Ubuntu\\home\\u\\p',
  activeWorkspaceKey: null,
  activeWorkspaceExecutionHostId: null
}

describe("the move's focus before its pause", () => {
  it('is read before the pause clears it, and journaled with the move', async () => {
    journalSleptWslMove.mockResolvedValue({ outcome: 'refused', code: 'wsl_move_cancelled' })
    const events: WslMoveProgressEvent[] = []
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the run reads only these before its journal.
    const deps = {
      newMigrationId: () => 'move-1',
      now: () => new Date(0),
      progress: (event: WslMoveProgressEvent) => events.push(event),
      sessionFocus: () => {
        calls.push('focus')
        return FOCUS
      }
    } as unknown as WslMoveDriverDeps
    await moveProjectsToWslHost(deps, { distro: 'Ubuntu' })
    expect(calls).toEqual(['focus', 'pause'])
    expect(journalSleptWslMove.mock.calls[0]?.[5]).toEqual(FOCUS)
    // Refused after the pause: the run's end hands the window back the focus it cleared.
    expect(events.at(-1)).toMatchObject({
      result: { outcome: 'refused' },
      focusBeforePause: FOCUS
    })
  })
})
