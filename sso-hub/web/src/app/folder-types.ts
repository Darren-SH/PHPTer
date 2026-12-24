// What a My Data folder may hold. 'any' is an ordinary folder. The others accept one kind of item only.
// The choice is stored inside the folder's encrypted metadata, so the server never sees it. The web app enforces it.

export const CONTAINS = ['any', 'password', 'apikey', 'otp', 'ssh', 'txt', 'md', 'software'] as const;
export type Contains = (typeof CONTAINS)[number];

/** What is being placed: a folder, a password, a code, an SSH key, a software key, or a file of a given type. */
export type Placed =
  | { kind: 'folder' }
  | { kind: 'password' }
  | { kind: 'apikey' }
  | { kind: 'otp' }
  | { kind: 'ssh' }
  | { kind: 'software' }
  | { kind: 'file'; type: 'txt' | 'md' | 'other' };

/** Older folders have no stored choice; they are ordinary folders. Anything unknown is treated the same way. */
export function parseContains(value: unknown): Contains {
  return (CONTAINS as readonly unknown[]).includes(value) ? (value as Contains) : 'any';
}

/** True when a folder with this choice may hold the item. Typed folders never hold folders. */
export function placedFits(contains: Contains, what: Placed): boolean {
  switch (contains) {
    case 'any': return true;
    case 'password': return what.kind === 'password';
    case 'apikey': return what.kind === 'apikey';
    case 'otp': return what.kind === 'otp';
    case 'ssh': return what.kind === 'ssh';
    case 'software': return what.kind === 'software';
    case 'txt': return what.kind === 'file' && what.type === 'txt';
    case 'md': return what.kind === 'file' && what.type === 'md';
  }
}
