/**
 * Per-run sensitive-string registry and scan/replace redaction
 * (docs/design/security-and-observability.md §2.2).
 *
 * "Redaction by construction": every log/artifact write path passes its text
 * through {@link Redactor.redact} before persisting, so no unredacted secret
 * value is ever stored. The registry is per-run — each run resolves its own
 * secret values and registers them here at execution time.
 */

/** Placeholder written in place of any registered secret value. */
export const REDACTION_PLACEHOLDER = "[REDACTED]";

/** Default minimum length below which a value is not registered (§2.4). */
export const DEFAULT_REDACTION_MIN_LENGTH = 6;

export class Redactor {
  /**
   * Registered values, longest first. Redacting longest-first prevents a short
   * secret that is a substring of a longer one from leaving the longer one
   * partially exposed.
   */
  private readonly values: string[] = [];

  /**
   * @param minLength Only values at least this long are registered, to avoid
   *   over-redacting short common substrings (§2.4). Values below the threshold
   *   are silently ignored.
   */
  constructor(
    private readonly minLength: number = DEFAULT_REDACTION_MIN_LENGTH,
  ) {}

  /** Number of currently registered values (for tests/inspection). */
  get size(): number {
    return this.values.length;
  }

  /**
   * Register a secret value for redaction. No-op for values shorter than
   * `minLength` or already registered. Keeps the internal list sorted
   * longest-first.
   */
  register(value: string): void {
    if (value.length < this.minLength) return;
    if (this.values.includes(value)) return;
    this.values.push(value);
    this.values.sort((a, b) => b.length - a.length);
  }

  /** Register many values at once. */
  registerAll(values: Iterable<string>): void {
    for (const value of values) this.register(value);
  }

  /**
   * Replace every occurrence of every registered value in `text` with
   * {@link REDACTION_PLACEHOLDER}. Returns `text` unchanged when nothing is
   * registered. Uses literal substring replacement (no regex), so secret
   * values containing regex metacharacters are handled safely.
   */
  redact(text: string): string {
    let out = text;
    for (const value of this.values) {
      if (out.includes(value)) {
        out = out.split(value).join(REDACTION_PLACEHOLDER);
      }
    }
    return out;
  }
}

/** Convenience factory mirroring the config-driven construction site. */
export function createRedactor(minLength?: number): Redactor {
  return new Redactor(minLength);
}
