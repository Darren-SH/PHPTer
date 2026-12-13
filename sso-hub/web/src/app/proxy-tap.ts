// Tap by proxy (see ProxyTapFlow on the server). The PC shows a QR code; the phone taps the tag for it.
// The PC's one-time key K is only in the QR code's fragment, so the server never sees it.
import QRCode from 'qrcode';
import { HubApi } from './hub-api';
import { hubUrl } from './hub-url';
import { keyFromRaw, openWith, sealWith, b64uEncode, b64uDecode, KeyPurpose } from './tag-keys';
import { COMPLETE_PROXY_TAP, PROXY_TAP_INFO, PROXY_TAP_RESULT, START_PROXY_TAP } from './queries';
import { rawKeyFromTag } from './tag-keys';
import { t } from './i18n';

export interface ProxyQr { dataUrl: string; url: string; }

/**
 * Same-origin channel between this browser's pages. A tag tapped in this browser (iPhone: its link opens in Safari)
 * is offered here first, so a page that is waiting for a key can take it without a QR code.
 */
export const TAG_CHANNEL = 'phpter-tag';

const POLL_MS = 2000;
const TIMEOUT_MS = 5 * 60_000;

/**
 * PC side: asks for a key from the phone. onQr is called with the QR code to show.
 * Resolves with the raw key bytes once the phone has tapped the tag, or rejects on cancel, expiry or timeout.
 */
export async function requestKeyByPhone(
  api: HubApi,
  purpose: KeyPurpose,
  onQr: (qr: ProxyQr) => void,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const k = crypto.getRandomValues(new Uint8Array(32));
  const kKey = await keyFromRaw(k, ['decrypt', 'encrypt']);
  const started = await api.request<{ startProxyTap: string }>(START_PROXY_TAP, { purpose });
  const id = started.startProxyTap;

  const url = `${hubUrl('p/' + id)}#${b64uEncode(k)}`;
  onQr({ dataUrl: await QRCode.toDataURL(url, { width: 220, margin: 1 }), url });

  // A tag tapped in this browser (iPhone) is taken here: this page holds the key, so it seals and sends it itself.
  let taken = false;
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(TAG_CHANNEL);
  channel?.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as { type?: string; proof?: { formatVersion: number; keyId: string; secret: string } } | null;
    if (taken || msg?.type !== 'tap' || !msg.proof) return;
    taken = true;
    channel.postMessage({ type: 'ack' });
    // A failed completion is not reported here: this page times out after TIMEOUT_MS, as a QR wait does.
    completeOnPhone(api, id, b64uEncode(k), msg.proof, rawKeyFromTag).catch(() => undefined);
  });

  try {
    const deadline = Date.now() + TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const res = await api.request<{ proxyTapResult: string | null }>(PROXY_TAP_RESULT, { id });
      if (res.proxyTapResult) {
        return openWith(kKey, res.proxyTapResult);
      }
    }
    throw new Error(t('proxy.timeout'));
  } finally {
    channel?.close();
  }
}

/** Landing page side: offers a tapped tag to waiting pages in this browser. True if one took it. */
export function offerTapHere(proof: { formatVersion: number; keyId: string; secret: string }, waitMs = 1500): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve(false);
  const channel = new BroadcastChannel(TAG_CHANNEL);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      channel.close();
      resolve(false);
    }, waitMs);
    channel.addEventListener('message', (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type === 'ack') {
        clearTimeout(timer);
        channel.close();
        resolve(true);
      }
    });
    channel.postMessage({ type: 'tap', proof });
  });
}

/** Phone side: taps the tag, derives the key for the purpose, and sends it sealed to the PC's one-time key. */
export async function completeOnPhone(
  api: HubApi,
  id: string,
  kB64u: string,
  tagProof: { formatVersion: number; keyId: string; secret: string },
  deriveRaw: (purpose: KeyPurpose, secret: string) => Promise<Uint8Array>,
): Promise<KeyPurpose> {
  const info = await api.request<{ proxyTapInfo: string }>(PROXY_TAP_INFO, { id });
  const purpose = info.proxyTapInfo as KeyPurpose;
  const raw = await deriveRaw(purpose, tagProof.secret);
  const kKey = await keyFromRaw(b64uDecode(kB64u), ['encrypt']);
  const blob = await sealWith(kKey, raw);
  await api.request(COMPLETE_PROXY_TAP, { id, input: tagProof, blob });

  return purpose;
}
