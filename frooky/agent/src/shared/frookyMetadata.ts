/**
 * Target platform for hooks.
 *
 * @public
 */
export type Platform = "Android" | "iOS";

/**
 * Version of a hook file: a whole number, e.g. `1`.
 *
 * @asType integer
 * @public
 */
export type MetadataVersion = number;

/**
 * Identifier of a hook file, e.g. `weak-ciphers`: letters, digits, `.`, `_` and `-`.
 *
 * @pattern ^[A-Za-z0-9._-]+$
 * @public
 */
export type HookFileId = string;

/**
 * How severe the risk is that a hook file tests for, as its author rates it.
 *
 * @public
 */
export type Severity = "info" | "low" | "medium" | "high" | "critical";

/**
 * Descriptive information about a hook file. Informational: it doesn't change the hooks. The output names the `id` in
 * every recorded call, and has the whole block in the `session-start` record. Own fields go into `custom`.
 *
 * @public
 */
export interface FrookyMetadata {
  /**
   * Identifier of the hook file. The `hookFiles` of a recorded call name it. Hook files of one run need different
   * identifiers. Default: the path of the file.
   */
  id?: HookFileId;

  /**
   * Name of the hook file.
   */
  name?: string;

  /**
   * Short description of what the hooks capture.
   */
  description?: string;

  /**
   * Platform the hook file is written for.
   */
  platform?: Platform;

  /**
   * Tags of the hook file, e.g. `[MASVS-CRYPTO-1, CWE-327]`.
   */
  tags?: string[];

  /**
   * Version of the hook file, a whole number.
   */
  version?: MetadataVersion;

  /**
   * Author or organization that maintains the hook file.
   */
  author?: string;

  /**
   * Severity of the risk the hook file tests for. frooky passes it on and doesn't use it.
   */
  severity?: Severity;

  /**
   * Where to read more, e.g. a URL or the name of a test.
   */
  references?: string[];

  /**
   * Own fields of any form. frooky passes them on and doesn't check them.
   */
  custom?: Record<string, unknown>;
}
