import { nanoid } from "nanoid";

/**
 * Unguessable, prefixed identifiers (docs/design/data-model.md §2).
 *
 * A 21-char nanoid carries ~126 bits of entropy — enough that a deployment id
 * can double as the "URL as capability" credential (§5). Prefixes are for
 * legibility only and are never parsed for meaning.
 */

const ID_LENGTH = 21;

export function newRunId(): string {
  return `run_${nanoid(ID_LENGTH)}`;
}

export function newArtifactId(): string {
  return `art_${nanoid(ID_LENGTH)}`;
}

export function newDeploymentId(): string {
  return `dep_${nanoid(ID_LENGTH)}`;
}

export function newAuditLogId(): string {
  return `aud_${nanoid(ID_LENGTH)}`;
}
