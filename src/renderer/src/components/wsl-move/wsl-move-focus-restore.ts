/**
 * A move's pause sleeps the active workspace, which clears the selection. A move that then ends
 * without committing (refused or put back) leaves that workspace here, so the window gives the
 * selection back, but only while nothing else is selected and only to this computer's copy.
 */
import { useAppStore } from '@/store'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { WslMoveProgressEvent } from '../../../../shared/wsl-move/wsl-move-driver-types'
import { activateAndRevealWorktree } from '@/lib/workspace/activation/worktree-activation'
import { findWorktreeById } from '@/store/github/refresh/worktree-refresh'
import { findWslMovedProjectForWorkspace } from '@/store/repos/wsl-moved-projects'

export function restoreWslMoveFocus(progress: WslMoveProgressEvent): void {
  const outcome = progress.result?.outcome
  const focus = progress.focusBeforePause
  const worktreeId = focus?.activeWorktreeId
  if ((outcome !== 'refused' && outcome !== 'reset') || !focus || !worktreeId) {
    return
  }
  const host = focus.activeWorkspaceExecutionHostId
  if (host && host !== LOCAL_EXECUTION_HOST_ID) {
    return
  }
  const state = useAppStore.getState()
  if (state.activeWorktreeId !== null || state.activeView !== 'terminal') {
    return
  }
  const row = findWorktreeById(state, worktreeId, LOCAL_EXECUTION_HOST_ID)
  if (!row || findWslMovedProjectForWorkspace(state, worktreeId)) {
    return
  }
  activateAndRevealWorktree(worktreeId, {
    revealInSidebar: false,
    executionHostId: LOCAL_EXECUTION_HOST_ID
  })
}
