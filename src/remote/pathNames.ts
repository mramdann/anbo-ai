/** The computer's paths, written its way: a page may run on another system. */
export function joinPath(folder: string, name: string): string {
  if (/[\\/]$/.test(folder)) return folder + name;
  const windows = /^[A-Za-z]:|^\\\\/.test(folder);
  return `${folder}${windows ? "\\" : "/"}${name}`;
}

/** Its last part, or the whole of a drive or "/". */
export function pathName(path: string): string {
  const windows = /^[A-Za-z]:|^\\\\/.test(path);
  const parts = path.split(windows ? /[\\/]/ : "/").filter(Boolean);
  return parts.length > (windows ? 1 : 0) ? parts[parts.length - 1] : path;
}
