/** Preserve JavaScript's locale-independent UTF-16 ordering for workspace paths. */
export function compareWorkspaceNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
