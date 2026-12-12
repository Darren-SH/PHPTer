/** A URL under the hub's base path (/sso/ or /sso-test/), whatever page is open. */
export function hubUrl(path: string): string {
  return new URL(path, document.baseURI).href;
}
