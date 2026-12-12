/** The parts of a tag that the hub verifies (design §5, plan §5.1). The secret is base64url. */
export interface TagProof {
  formatVersion: number;
  keyId: string;
  secret: string;
}

const FORMAT_PATH = /^1[0-9a-z]{2}$/;
const SECRET = /^[A-Za-z0-9_-]{1,1000}$/;

/** From the route /t/:fmt and the URL fragment. Returns null if either is malformed. */
export function proofFromRoute(fmt: string, secret: string): TagProof | null {
  if (!FORMAT_PATH.test(fmt) || !SECRET.test(secret)) {
    return null;
  }

  return { formatVersion: Number(fmt[0]), keyId: fmt.slice(1), secret };
}

/** From a full tag URL read by NFC. Only URLs on this hub's own origin are accepted. */
export function proofFromTagUrl(url: string, hubOrigin: string): TagProof | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== hubOrigin || parsed.search !== '') {
    return null;
  }
  // The path may start with the deployment's base path, such as /sso-test.
  const match = /\/t\/([^/]+)$/.exec(parsed.pathname);
  if (!match) {
    return null;
  }

  return proofFromRoute(match[1], parsed.hash.slice(1));
}
