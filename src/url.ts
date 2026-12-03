export function toUrl(prefix: string, relative: string): string {
  const left = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const right = relative.startsWith('/') ? relative.slice(1) : relative;

  return `${left}${right}`;
}

export function normalise(url: string): string {
  let value = url.split('#')[0] ?? '';
  value = value.split('?')[0] ?? '';

  const scheme = value.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i);
  if (scheme) value = value.slice(scheme[0].length);

  // `~/` is the conventional "wherever this is served from" prefix; it is not part of the path.
  if (value.startsWith('~')) value = value.slice(1);

  return value.startsWith('/') ? value : `/${value}`;
}
