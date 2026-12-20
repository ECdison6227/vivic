/** Core API paths are absolute within the Core base, which may itself have a path prefix. */
export function coreUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + path;
}
