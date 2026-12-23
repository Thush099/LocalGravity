/**
 * The Mac app sends ordinary web links to the browser, but drops clicks on files and on
 * servers running on this Mac. Name the native action that opens such a link, or null when
 * the web view can be left to handle it. A file is shown in Finder, never opened: the link
 * may come from a web page the model read.
 */
export function localLinkAction(href) {
  try {
    const url = new URL(href);
    if (url.protocol === 'file:') return { type: 'revealInFinder', path: decodeURIComponent(url.pathname) };
    if (/^https?:$/.test(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname)) {
      return { type: 'openExternal', url: url.href };
    }
  } catch {
    // Not a link this can improve on.
  }
  return null;
}
