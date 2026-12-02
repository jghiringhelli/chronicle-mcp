/**
 * SessionService — application-layer orchestration for session operations.
 */

import type { SessionRepository } from '../ports/repositories/session-repository.js';
import type { IdGenerator } from '../ports/gateways/id-generator.js';
import type { Clock } from '../ports/gateways/clock.js';
import type { Session } from '../domain/entities/session.js';
import { endSession as endSessionEntity } from '../domain/entities/session.js';
import { NotFoundError } from '../shared/exceptions/index.js';

/**
 * How many abandoned sessions one start will close before giving up.
 *
 * A bound, not a policy. `findActiveByProject` returns one row at a time, so closing all of them
 * means asking repeatedly — and a repository (or a test double) whose `update` did not actually
 * clear the active state would make that loop run forever. Ten is far above any real backlog,
 * and the eleventh is picked up by the next start.
 */
const MAX_SUPERSEDED_PER_START = 10;

/** What a superseded session's summary records, so the row says why it closed. */
const SUPERSEDED_SUMMARY = 'superseded: a new session started for this project';

export class SessionService {
  constructor(
    private repo: SessionRepository,
    private idGen: IdGenerator,
    private clock: Clock,
  ) {}

  /**
   * Start a new session, closing any this project left open.
   *
   * ## Why starting also closes
   *
   * A session row is only closed by an explicit `end`, and nothing guarantees one arrives: the
   * editor is killed, the machine sleeps, the hook times out. Each of those leaves a row active
   * forever, and `findActiveByProject` returns exactly one — so a later `end` closes whichever
   * it finds and the rest are unreachable. Measured on the real store on 2026-12-01: three
   * non-smoke sessions, **all three with `ended_at` NULL**, going back to September.
   *
   * That is not only untidy. Ending a session is what runs the decay pass and the tier
   * promotions (ADR-012), so a store whose sessions never close is a store where nothing ever
   * decays and nothing is ever promoted — the whole tier model is then a design rather than a
   * behaviour. Superseding on start makes the common failure self-healing: the work still
   * happens, one session late, without anyone having to notice.
   *
   * @param project - Project identifier
   * @param device - Optional device name
   * @returns Created session
   */
  startSession(project: string, device?: string): Session {
    for (let closed = 0; closed < MAX_SUPERSEDED_PER_START; closed++) {
      const abandoned = this.repo.findActiveByProject(project);
      if (!abandoned) break;
      this.repo.update(endSessionEntity(abandoned, SUPERSEDED_SUMMARY));
    }
    const id = this.idGen.sessionId();
    const now = this.clock.now();
    return this.repo.create(id, { project, device, startedAt: now } as Parameters<SessionRepository['create']>[1]);
  }

  /**
   * End a session normally.
   *
   * @param id - Session identifier
   * @param summary - Optional summary of what was done
   * @returns Updated session
   * @throws {NotFoundError} If session not found
   */
  endSession(id: string, summary?: string): Session {
    const session = this.repo.findById(id);
    if (!session) throw new NotFoundError('Session', id);
    const ended = endSessionEntity(session, summary);
    this.repo.update(ended);
    return ended;
  }

  /**
   * Recover a session by ID.
   *
   * @param id - Session identifier
   * @returns Session or null if not found
   */
  recoverSession(id: string): Session | null {
    return this.repo.findById(id) ?? null;
  }

  /**
   * Get the active session for a project.
   *
   * @param project - Project identifier
   * @returns Active session or null
   */
  getActiveSession(project: string): Session | null {
    return this.repo.findActiveByProject(project) ?? null;
  }
}
