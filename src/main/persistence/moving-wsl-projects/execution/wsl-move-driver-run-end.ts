/**
 * How a run ended, for a window that only follows its progress (it reloaded mid-move, or the move
 * started elsewhere). A committed run says so with `done`; without this, any other end left that
 * window's dialog on its last step until a reload.
 */
import type {
  WslMoveProgressStep,
  WslMoveResult
} from '../../../../shared/wsl-move/wsl-move-driver-types'
import type { WslMoveFocusBeforePause } from '../../../../shared/wsl-move/wsl-move-cutover'
import type { WslMoveDriverDeps } from './wsl-move-driver-ports'

export async function reportWslMoveRunEnd(
  deps: WslMoveDriverDeps,
  distro: string,
  run: (tracked: WslMoveDriverDeps) => Promise<WslMoveResult>,
  /** The focus the run's pause cleared, once it paused; null before. */
  pausedFocus: () => WslMoveFocusBeforePause | null = () => null
): Promise<WslMoveResult> {
  let lastStep: WslMoveProgressStep = 'preparing'
  const result = await run({
    ...deps,
    progress: (event) => {
      lastStep = event.step
      deps.progress(event)
    }
  })
  if (result.outcome !== 'moved') {
    // Nothing moved: the window may take back the focus the pause cleared.
    const focus = result.outcome === 'refused' || result.outcome === 'reset' ? pausedFocus() : null
    const named = focus?.activeWorktreeId ? focus : null
    deps.progress({ distro, step: lastStep, result, ...(named ? { focusBeforePause: named } : {}) })
  }
  return result
}
