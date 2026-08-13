import type { ParsedFile } from '../diff/types.ts';
import type { Finding } from '../findings/types.ts';

export interface Provider {
  readonly name: string;
  /**
   * Analyzes one chunk of files. Returns findings in any order — the caller
   * sorts, deduplicates and truncates.
   */
  analyze(files: readonly ParsedFile[], signal: AbortSignal): Promise<Finding[]>;
}
