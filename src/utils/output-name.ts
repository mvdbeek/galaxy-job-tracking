// Galaxy names datasets discovered at runtime after the declared output.
export const DISCOVERED_OUTPUT_PREFIX = '__new_primary_file_';
const COLLECTION_PART = '|__part__|';

/**
 * The tool's declared output a job output belongs to, so outputs can be
 * compared across jobs: `__new_primary_file_out|sample__` (a discovered
 * dataset) and `out|__part__|forward` (an element of a fixed collection)
 * both belong to `out`.
 */
export function declaredOutputName(name: string): string {
  if (name.startsWith(DISCOVERED_OUTPUT_PREFIX)) {
    return name.slice(DISCOVERED_OUTPUT_PREFIX.length).split('|')[0];
  }
  return name.split(COLLECTION_PART)[0];
}
