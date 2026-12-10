import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WslMoveProgressEvent } from '../../../../shared/wsl-move/wsl-move-driver-types'

const { state, activateAndRevealWorktree, findWorktreeById, findWslMovedProjectForWorkspace } =
  vi.hoisted(() => {
    const state: { activeWorktreeId: string | null; activeView: string } = {
      activeWorktreeId: null,
      activeView: 'terminal'
    }
    return {
      state,
      activateAndRevealWorktree: vi.fn(),
      findWorktreeById: vi.fn((): object | null => ({ id: 'row' })),
      findWslMovedProjectForWorkspace: vi.fn((): object | null => null)
    }
  })

vi.mock('@/store', () => ({ useAppStore: { getState: () => state } }))
vi.mock('@/lib/workspace/activation/worktree-activation', () => ({ activateAndRevealWorktree }))
vi.mock('@/store/github/refresh/worktree-refresh', () => ({ findWorktreeById }))
vi.mock('@/store/repos/wsl-moved-projects', () => ({ findWslMovedProjectForWorkspace }))

const { restoreWslMoveFocus } = await import('./wsl-move-focus-restore')

const LOCAL_ID = 'repo-1::\\\\wsl.localhost\\Ubuntu\\home\\u\\p'
const refused: WslMoveProgressEvent = {
  distro: 'Ubuntu',
  step: 'pausing-terminals',
  result: { outcome: 'refused', code: 'wsl_move_pause_failed' },
  focusBeforePause: {
    activeWorktreeId: LOCAL_ID,
    activeWorkspaceKey: null,
    activeWorkspaceExecutionHostId: null
  }
}

describe("a refused move's focus", () => {
  beforeEach(() => {
    state.activeWorktreeId = null
    state.activeView = 'terminal'
    activateAndRevealWorktree.mockClear()
    findWorktreeById.mockReturnValue({ id: 'row' })
    findWslMovedProjectForWorkspace.mockReturnValue(null)
  })

  it("comes back to this computer's copy while nothing else is selected", () => {
    restoreWslMoveFocus(refused)
    expect(activateAndRevealWorktree).toHaveBeenCalledWith(LOCAL_ID, {
      revealInSidebar: false,
      executionHostId: 'local'
    })
  })

  it('leaves a selection the user made since', () => {
    state.activeWorktreeId = 'repo-2::C:\\src\\other'
    restoreWslMoveFocus(refused)
    expect(activateAndRevealWorktree).not.toHaveBeenCalled()
  })

  it('never selects a project the host owns, or a focus that named another host', () => {
    findWslMovedProjectForWorkspace.mockReturnValue({ id: 'repo-1' })
    restoreWslMoveFocus(refused)
    restoreWslMoveFocus({
      ...refused,
      focusBeforePause: {
        ...refused.focusBeforePause!,
        activeWorkspaceExecutionHostId: 'runtime:env'
      }
    })
    expect(activateAndRevealWorktree).not.toHaveBeenCalled()
  })

  it('does nothing for a move that committed or may have', () => {
    restoreWslMoveFocus({
      ...refused,
      result: { outcome: 'waiting-for-host', migrationId: 'm', detail: 'x' }
    })
    expect(activateAndRevealWorktree).not.toHaveBeenCalled()
  })
})
