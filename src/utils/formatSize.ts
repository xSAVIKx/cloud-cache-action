/**
 * The one formatter for a byte size in a log line, a summary, or a CLI report. It has no imports,
 * so any CI front end can use it.
 */

const SIZE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

/**
 * Formats a byte count for people. The units are binary (1 KiB is 1024 B). A value in bytes has
 * no decimal. Any other unit has one decimal. A missing or invalid value gives `0 B`.
 */
export function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  let unitIndex = Math.min(Math.floor(Math.log2(bytes) / 10), SIZE_UNITS.length - 1);
  let value = bytes / Math.pow(1024, unitIndex);
  // A value such as 1023.97 KiB rounds to 1024.0. Use the next unit in that case.
  if (value.toFixed(1) === '1024.0' && unitIndex < SIZE_UNITS.length - 1) {
    unitIndex += 1;
    value = bytes / Math.pow(1024, unitIndex);
  }
  return `${value.toFixed(1)} ${SIZE_UNITS[unitIndex]}`;
}
