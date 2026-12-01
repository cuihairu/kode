/**
 * Pure core of the file-top modification time (FILE-TIME-001, user order
 * 2026-11-17): "show the modification time, the hot-reload time, at the top
 * of the file". The hot-reload time is carried by the existing IDE-HOT-100
 * status lens (hotReloadFileStateLens.ts already includes the "last <time>"
 * delivery time); this core only adds the modification-time half — one stat
 * of the on-disk mtime, an explicit note when the edit is unsaved, never
 * passing buffer content off as the on-disk fact. Zero vscode, zero IO: time
 * and clock are injected by the caller.
 */

/** Local time HH:MM:SS (same formula as hotReloadStatus.formatHotReloadTime; the pure core keeps it to itself and does not import vscode-side files) */
export const formatLocalClock = (epochMs: number): string => {
  const date = new Date(epochMs);
  const pad = (value: number): string => `${value < 10 ? '0' : ''}${value}`;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

/** Same day shows only the clock time, another day adds month-day (compared against the most recent on-disk time; same-day reads shortest) */
export const formatModifiedStamp = (mtimeMs: number, nowMs: number): string => {
  const modified = new Date(mtimeMs);
  const now = new Date(nowMs);
  const sameDay =
    modified.getFullYear() === now.getFullYear() &&
    modified.getMonth() === now.getMonth() &&
    modified.getDate() === now.getDate();
  const pad = (value: number): string => `${value < 10 ? '0' : ''}${value}`;
  if (sameDay) {
    return formatLocalClock(mtimeMs);
  }
  return `${pad(modified.getMonth() + 1)}-${pad(modified.getDate())} ${formatLocalClock(mtimeMs)}`;
};

/** stat injection point (the provider passes the real fs.promises.stat; tests inject a fake) */
export type StatMtimeMs = (file: string) => Promise<{ mtimeMs: number }>;

/**
 * Lens text: `$(clock) modified <time>`, unsaved appends "(unsaved)" — mtime is
 * an on-disk fact; buffer changes not yet written cannot rewrite it, so only
 * the difference is noted, the time is not rearranged. mtime missing (stat
 * failed) -> null, the caller shows no lens (no invented time).
 */
export function formatModifiedTimeLens(
  mtimeMs: number | undefined,
  isDirty: boolean,
  nowMs: number
): string | null {
  if (mtimeMs === undefined) {
    return null;
  }
  const stamp = formatModifiedStamp(mtimeMs, nowMs);
  return isDirty ? `$(clock) 修改 ${stamp}(未保存)` : `$(clock) 修改 ${stamp}`;
}
