/**
 * Read the live Session's event snapshot through the async API when the host has it.
 *
 * DSH 0.2.3-alpha.4 introduced `Session.readEvents` as the non-deprecated
 * successor to `Session.eventAt` and `Session.snapshotEvents` (existing callers
 * may remain unmigrated, but new calls are prohibited). This package still
 * declares support down to 0.2.0-rc.2, where only the synchronous readers
 * exist, so those calls are kept solely as that compatibility fallback.
 *
 * @param session - the live session to read.
 * @returns the immutable event snapshot.
 */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

export async function readSessionSnapshot(session: Session): Promise<readonly SessionEvent[]> {
  const modern = session as unknown as { readEvents?: () => Promise<readonly SessionEvent[]> }
  if (typeof modern.readEvents === 'function') return await modern.readEvents()
  // oxlint-disable-next-line typescript/no-deprecated -- 0.2.0-rc.2 / 0.2.1-rc.2 hosts predate Session.readEvents; this is the compatibility fallback.
  return session.snapshotEvents()
}
