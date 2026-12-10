import { describe, expect, it } from 'vitest'
import type { WslMoveFocusBeforePause } from '../../../../shared/wsl-move/wsl-move-cutover'
import type {
  WslMoveProgressEvent,
  WslMoveResult
} from '../../../../shared/wsl-move/wsl-move-driver-types'
import type { WslMoveDriverDeps } from './wsl-move-driver-ports'
import { reportWslMoveRunEnd } from './wsl-move-driver-run-end'

const FOCUS: WslMoveFocusBeforePause = {
  activeWorktreeId: 'repo-1::\\\\wsl.localhost\\Ubuntu\\home\\u\\p',
  activeWorkspaceKey: null,
  activeWorkspaceExecutionHostId: null
}

async function lastEvent(result: WslMoveResult, focus: WslMoveFocusBeforePause | null = FOCUS) {
  const events: WslMoveProgressEvent[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the run end reads only progress.
  const deps = {
    progress: (event: WslMoveProgressEvent) => events.push(event)
  } as unknown as WslMoveDriverDeps
  await reportWslMoveRunEnd(
    deps,
    'Ubuntu',
    async () => result,
    () => focus
  )
  return events.at(-1)
}

describe("a move's end after its pause", () => {
  it.each<WslMoveResult>([
    { outcome: 'refused', code: 'wsl_move_pause_failed' },
    { outcome: 'reset', migrationId: 'move-1', detail: 'put back' }
  ])('gives back the focus the pause cleared when nothing moved ($outcome)', async (result) => {
    expect(await lastEvent(result)).toMatchObject({ result, focusBeforePause: FOCUS })
  })

  it('gives nothing back when the move may have reached the host', async () => {
    const event = await lastEvent({
      outcome: 'waiting-for-host',
      migrationId: 'move-1',
      detail: 'host silent'
    })
    expect(event).not.toHaveProperty('focusBeforePause')
  })

  it('gives nothing back before the pause or with no workspace focused', async () => {
    const refused: WslMoveResult = { outcome: 'refused', code: 'wsl_move_host_unavailable' }
    expect(await lastEvent(refused, null)).not.toHaveProperty('focusBeforePause')
    expect(await lastEvent(refused, { ...FOCUS, activeWorktreeId: null })).not.toHaveProperty(
      'focusBeforePause'
    )
  })
})
