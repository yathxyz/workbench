// The public entry document is served at the mount's directory URL or at its index.html.
// Daemon routes below this directory are written as logical root paths in the client.
export function appPath(path: string): string {
  const { pathname } = location;
  const mounted = pathname.slice(0, pathname.lastIndexOf('/')) + path;
  // Keep a leading double slash in the pathname, not in the URL's authority.
  return mounted.startsWith('//') ? '/.' + mounted : mounted;
}

export const appUrl = (path: string): string => location.origin + appPath(path);

export const appWsUrl = (path: string): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${appPath(path)}`;
