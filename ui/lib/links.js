/**
 * The Mac app opens web links in the browser by itself, but drops clicks on files. Name the
 * native action for such a link, or null when the web view can be left to handle it. A file
 * is shown in Finder, never opened: the link may come from a web page the model read.
 */
export function localLinkAction(href) {
  try {
    const url = new URL(href);
    if (url.protocol === 'file:') return { type: 'revealInFinder', path: decodeURIComponent(url.pathname) };
  } catch {
    // Not a link this can improve on.
  }
  return null;
}
