import { t } from './i18n';

/** Web NFC is available only in Chrome on Android, on HTTPS or localhost (plan §2). */
export function nfcSupported(): boolean {
  return typeof window !== 'undefined' && 'NDEFReader' in window;
}

interface NdefRecordLike {
  recordType: string;
  data?: DataView | string;
  mediaType?: string;
  id?: string;
  encoding?: string;
  lang?: string;
}

interface NdefReaderLike {
  scan(options: { signal: AbortSignal }): Promise<void>;
  write(message: { records: { recordType: string; data: string }[] }): Promise<void>;
  addEventListener(type: 'reading', listener: (event: { message: { records: NdefRecordLike[] }; serialNumber?: string }) => void): void;
  addEventListener(type: 'readingerror', listener: () => void): void;
}

export class NfcCancelled extends Error {}
export class NfcNoUrl extends Error {}
/** The tag already holds a sign-in link for someone, so it is not overwritten. */
/** The tag already holds a sign-in link. `url` is that link, so the caller can link the account it belongs to. */
export class NfcOccupied extends Error {
  constructor(message: string, readonly url: string) {
    super(message);
  }
}

/**
 * Waits for one tap and writes the first of `urls` that the tag accepts, in the same tap. Each candidate is a
 * sign-in URL with a different key size, largest first, so a tag of any size gets the most it can hold.
 * Refuses a tag that already holds a sign-in link (a /t/ path) unless `overwrite` is set, so the caller must confirm first.
 * Resolves with the index of the candidate that was written.
 */
export function writeLargestTagUrl(urls: string[], signal: AbortSignal, overwrite = false): Promise<number> {
  const NdefReader = (window as unknown as { NDEFReader: new () => NdefReaderLike }).NDEFReader;
  const reader = new NdefReader();

  return new Promise<number>((resolve, reject) => {
    const scan = new AbortController();
    let settled = false;
    let started = false;
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      // Stop listening on every outcome, so a later tap cannot run this write again.
      scan.abort();
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(new NfcCancelled('Cancelled')));
    signal.addEventListener('abort', onAbort, { once: true });

    // Tries candidates in order within this tap. A tag too small for one is refused, and the next, smaller one is tried.
    const attempt = (index: number) => {
      reader.write({ records: [{ recordType: 'url', data: urls[index] }] }).then(
        () => {
          resolve(index);
          holdOpen(() => finish(() => undefined));
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          if (index + 1 < urls.length) {
            attempt(index + 1);
          } else {
            finish(() => reject(error instanceof Error ? error : new Error(t('nfc.notWritten'))));
          }
        },
      );
    };

    reader.addEventListener('reading', (event) => {
      if (settled || started) {
        return;
      }
      const existing = signInLinkOf(event.message.records);
      if (!overwrite && existing !== null) {
        finish(() => reject(new NfcOccupied(t('nfc.occupied'), existing)));
        return;
      }
      started = true;
      attempt(0);
    });
    reader.addEventListener('readingerror', () => {
      if (started) {
        return;
      }
      finish(() => reject(new Error(t('nfc.notRead'))));
    });
    reader.scan({ signal: scan.signal }).catch((error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error(t('nfc.couldNotStart'))));
    });
  });
}

/** Writes one URL (for example a restore). Same as writeLargestTagUrl with a single candidate. */
/**
 * Erases one tapped tag by writing an empty NDEF message, so a later write is not refused as occupied.
 * Erasing a tag removes whatever sign-in link it held, so the caller must confirm first.
 */
export function eraseTag(signal: AbortSignal): Promise<void> {
  const NdefReader = (window as unknown as { NDEFReader: new () => NdefReaderLike }).NDEFReader;
  const reader = new NdefReader();

  return new Promise<void>((resolve, reject) => {
    const scan = new AbortController();
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      scan.abort();
      settle();
    };
    signal.addEventListener('abort', () => finish(() => reject(new NfcCancelled(t('keys.cancelled')))), { once: true });
    reader.addEventListener('reading', () => {
      // An 'empty' record is how Web NFC clears a tag. An empty records list is not a valid write on Android.
      reader.write({ records: [{ recordType: 'empty', data: '' }] }).then(
        () => finish(resolve),
        () => finish(() => reject(new Error(t('keys.eraseFailed')))),
      );
    });
    reader.addEventListener('readingerror', () => finish(() => reject(new Error(t('keys.eraseFailed')))));
    reader.scan({ signal: scan.signal }).catch(() => finish(() => reject(new Error(t('keys.eraseFailed')))));
  });
}

export async function writeTagUrl(url: string, signal: AbortSignal, overwrite = false): Promise<void> {
  await writeLargestTagUrl([url], signal, overwrite);
}

/** The sign-in link (a /t/ path) on the tag, or null. */
function signInLinkOf(records: NdefRecordLike[]): string | null {
  for (const record of records) {
    if (record.recordType !== 'url' || record.data === undefined) {
      continue;
    }
    const text = typeof record.data === 'string' ? record.data : new TextDecoder().decode(record.data);
    if (/\/t\/[^/]+$/.test(text.split('#')[0])) {
      return text;
    }
  }

  return null;
}

/**
 * After a successful read or write, the NFC scan stays open this long before it is released.
 * When the scan ends, Android opens the tag's URL in the browser (a second buzz) if the phone is still on the tag.
 * Keeping the scan open gives the user time to lift the phone while the page works on the result.
 */
export const HOLD_OPEN_MS = 5000;

function holdOpen(release: () => void): void {
  setTimeout(release, HOLD_OPEN_MS);
}

/**
 * Waits for one tap and returns the first URL record on the tag.
 * Reading and writing happen in the page, so the user never needs an app (design §3, plan §3).
 */
export function readTagUrl(signal: AbortSignal): Promise<string> {
  return readTag(signal).then((tag) => tag.url);
}

/** One tap: the tag's first URL and its serial number (empty if the browser does not give one). */
export function readTag(signal: AbortSignal): Promise<{ url: string; serial: string }> {
  const NdefReader = (window as unknown as { NDEFReader: new () => NdefReaderLike }).NDEFReader;
  const reader = new NdefReader();

  return new Promise<{ url: string; serial: string }>((resolve, reject) => {
    const scan = new AbortController();
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      scan.abort();
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(new NfcCancelled('Cancelled')));
    signal.addEventListener('abort', onAbort, { once: true });

    let read = false;
    reader.addEventListener('reading', (event) => {
      if (settled || read) {
        return;
      }
      const url = urlFromRecords(event.message.records);
      if (!url) {
        finish(() => reject(new NfcNoUrl(t('nfc.noLink'))));
        return;
      }
      read = true;
      resolve({ url, serial: event.serialNumber ?? '' });
      holdOpen(() => finish(() => undefined));
    });
    reader.addEventListener('readingerror', () => {
      if (!read) {
        finish(() => reject(new Error(t('nfc.notRead'))));
      }
    });
    reader.scan({ signal: scan.signal }).catch((error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error(t('nfc.couldNotStart'))));
    });
  });
}

function urlFromRecords(records: NdefRecordLike[]): string | null {
  for (const record of records) {
    if (record.recordType !== 'url' || record.data === undefined) {
      continue;
    }
    const text = typeof record.data === 'string'
      ? record.data
      : new TextDecoder().decode(record.data);
    if (text.startsWith('https://')) {
      return text;
    }
  }

  return null;
}

export interface WriteEachHandlers {
  /** A blank tag was written. `count` is the number written so far in this run. */
  written(count: number): void;
  /** A tag that already holds a sign-in link was tapped and left alone. */
  refused(): void;
  /** A tap or write failed. The run keeps going unless it was stopped. */
  failed(message: string): void;
}

/**
 * Writes `url` to every blank tag tapped until `signal` aborts. Unlike writeTagUrl, the scan stays open between tags,
 * so a run of copies needs no extra taps. A tag already written in this run (same serial) or in `skipSerials` is ignored,
 * so a tag still on the phone is not written twice.
 */
export function writeEachTag(url: string, signal: AbortSignal, handlers: WriteEachHandlers, skipSerials: ReadonlySet<string> = new Set()): void {
  const NdefReader = (window as unknown as { NDEFReader: new () => NdefReaderLike }).NDEFReader;
  const reader = new NdefReader();
  const scan = new AbortController();
  const seen = new Set<string>(skipSerials);
  let count = 0;
  let writing = false;

  const stop = () => scan.abort();
  if (signal.aborted) {
    return;
  }
  signal.addEventListener('abort', stop, { once: true });

  reader.addEventListener('reading', (event) => {
    if (writing || signal.aborted) {
      return;
    }
    const serial = event.serialNumber ?? '';
    if (serial !== '') {
      if (seen.has(serial)) {
        return;
      }
      seen.add(serial);
    }
    if (signInLinkOf(event.message.records) !== null) {
      handlers.refused();

      return;
    }
    writing = true;
    reader.write({ records: [{ recordType: 'url', data: url }] }).then(
      () => {
        writing = false;
        count += 1;
        handlers.written(count);
      },
      () => {
        writing = false;
        handlers.failed(t('nfc.tooSmall'));
      },
    );
  });
  reader.addEventListener('readingerror', () => {
    if (!writing && !signal.aborted) {
      handlers.failed(t('nfc.notRead'));
    }
  });
  reader.scan({ signal: scan.signal }).catch((error: unknown) => {
    // A stop aborts the scan on purpose; that is not a failure.
    if (!signal.aborted) {
      handlers.failed(error instanceof Error ? error.message : t('nfc.couldNotStart'));
    }
  });
}

/** Every field of one record as the browser gives it, with the payload bytes in full. */
export interface RawRecord {
  recordType: string;
  mediaType: string;
  id: string;
  encoding: string;
  lang: string;
  bytes: Uint8Array;
}

export interface RawTagDump {
  serial: string;
  records: RawRecord[];
}

/**
 * One tap, returning every record on the tag, not just the first URL. For debugging. The output includes the
 * tag's key, so the caller must not share it.
 */
export function readRawTag(signal: AbortSignal): Promise<RawTagDump> {
  const NdefReader = (window as unknown as { NDEFReader: new () => NdefReaderLike }).NDEFReader;
  const reader = new NdefReader();

  return new Promise<RawTagDump>((resolve, reject) => {
    const scan = new AbortController();
    let settled = false;
    let read = false;
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      scan.abort();
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(new NfcCancelled('Cancelled')));
    signal.addEventListener('abort', onAbort, { once: true });

    reader.addEventListener('reading', (event) => {
      if (settled || read) {
        return;
      }
      read = true;
      resolve({ serial: event.serialNumber ?? '', records: event.message.records.map(rawRecord) });
      holdOpen(() => finish(() => undefined));
    });
    reader.addEventListener('readingerror', () => {
      if (!read) {
        finish(() => reject(new Error(t('nfc.notRead'))));
      }
    });
    reader.scan({ signal: scan.signal }).catch((error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error(t('nfc.couldNotStart'))));
    });
  });
}

function rawRecord(record: NdefRecordLike): RawRecord {
  const data = record.data;
  let bytes: Uint8Array;
  if (data === undefined) {
    bytes = new Uint8Array();
  } else if (typeof data === 'string') {
    bytes = new TextEncoder().encode(data);
  } else {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  return {
    recordType: record.recordType,
    mediaType: record.mediaType ?? '',
    id: record.id ?? '',
    encoding: record.encoding ?? '',
    lang: record.lang ?? '',
    bytes: new Uint8Array(bytes),
  };
}
