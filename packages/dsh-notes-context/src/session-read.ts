/** Read the event snapshot via `readEvents`, with the deprecated sync reader only for pre-0.2.3-alpha.4 hosts. */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

export async function readSessionSnapshot(session: Session): Promise<readonly SessionEvent[]> {
  const modern = session as unknown as { readEvents?: () => Promise<readonly SessionEvent[]> }
  if (typeof modern.readEvents === 'function') return await modern.readEvents()
  // oxlint-disable-next-line typescript/no-deprecated -- 0.2.0-rc.2 / 0.2.1-rc.2 hosts predate Session.readEvents; this is the compatibility fallback.
  return session.snapshotEvents()
}
