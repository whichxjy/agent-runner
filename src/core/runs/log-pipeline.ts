import {
  appendLog,
  maxSeq,
  totalLogBytes,
} from "../../storage/repositories/run-log-repository.js";
import type { Db } from "../../storage/db.js";
import type { LogStream } from "../../storage/schema.js";
import type { Redactor } from "../secrets/redactor.js";

/**
 * Per-run log pipeline (docs/design/data-model.md §3.2, security §2.2).
 *
 * The single write path for a run's logs: every chunk is redacted **before**
 * it is persisted ("redaction by construction"), assigned the next monotonic
 * `seq`, and appended — until the per-run volume cap is hit, after which one
 * `system` "logs truncated" event is written and further chunks are dropped.
 *
 * `seq` and the running byte total are held in memory but seeded from the DB on
 * construction, so a pipeline resumed after a restart continues both counters
 * correctly (§3.2: recompute on demand rather than persist a counter).
 */

/** Default per-run log volume cap (§3.2). */
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;

const TRUNCATION_NOTICE = "[logs truncated: per-run volume cap reached]";

export interface LogPipelineOptions {
  /** Per-run byte cap; defaults to {@link DEFAULT_MAX_LOG_BYTES}. */
  maxBytes?: number;
}

export class LogPipeline {
  private nextSeq: number;
  private totalBytes: number;
  private truncated = false;

  private constructor(
    private readonly db: Db,
    private readonly runId: string,
    private readonly redactor: Redactor,
    private readonly maxBytes: number,
    seedSeq: number,
    seedBytes: number,
  ) {
    this.nextSeq = seedSeq;
    this.totalBytes = seedBytes;
  }

  /**
   * Build a pipeline for `runId`, seeding `seq` and the byte total from any
   * logs already persisted (so it is restart-safe).
   */
  static forRun(
    db: Db,
    runId: string,
    redactor: Redactor,
    options: LogPipelineOptions = {},
  ): LogPipeline {
    return new LogPipeline(
      db,
      runId,
      redactor,
      options.maxBytes ?? DEFAULT_MAX_LOG_BYTES,
      maxSeq(db, runId) + 1,
      totalLogBytes(db, runId),
    );
  }

  /** True once the cap has been hit and further chunks are being dropped. */
  get isTruncated(): boolean {
    return this.truncated;
  }

  /** Bytes persisted so far (character count, matching the DB recompute). */
  get bytesWritten(): number {
    return this.totalBytes;
  }

  /**
   * Redact and append a log chunk. Returns the assigned `seq`, or `undefined`
   * if the chunk was dropped because the volume cap had already been reached.
   *
   * When appending would cross the cap, a single `system` truncation notice is
   * written first (counted against the total), the pipeline is marked
   * truncated, and this and all subsequent chunks are dropped.
   */
  append(
    stream: LogStream,
    content: string,
    timestamp = new Date(),
  ): number | undefined {
    if (this.truncated) return undefined;

    const redacted = this.redactor.redact(content);
    if (this.totalBytes + redacted.length > this.maxBytes) {
      this.writeTruncationNotice(timestamp);
      return undefined;
    }

    const seq = this.nextSeq++;
    appendLog(this.db, {
      runId: this.runId,
      seq,
      timestamp,
      stream,
      content: redacted,
    });
    this.totalBytes += redacted.length;
    return seq;
  }

  private writeTruncationNotice(timestamp: Date): void {
    const seq = this.nextSeq++;
    appendLog(this.db, {
      runId: this.runId,
      seq,
      timestamp,
      stream: "system",
      content: TRUNCATION_NOTICE,
    });
    this.totalBytes += TRUNCATION_NOTICE.length;
    this.truncated = true;
  }
}
