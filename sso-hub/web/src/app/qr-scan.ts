/**
 * Reads QR codes from the camera, for importing Google Authenticator's export. Uses the browser's BarcodeDetector.
 * Where the browser has no BarcodeDetector, barcodeSupported() is false and the caller says so.
 */

interface Detected { rawValue: string }
interface DetectorLike { detect(source: CanvasImageSource): Promise<Detected[]> }
type DetectorCtor = new (options: { formats: string[] }) => DetectorLike;

export interface QrScanner { stop(): void }

export function barcodeSupported(): boolean {
  return typeof window !== 'undefined' && 'BarcodeDetector' in window && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** Starts the back camera in the given video element and calls onText with every QR code it reads. */
export async function startQrScan(video: HTMLVideoElement, onText: (text: string) => void): Promise<QrScanner> {
  const Detector = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;
  const detector = new Detector({ formats: ['qr_code'] });
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  // Keep the lens focused on the code as the phone moves. Browsers without this control ignore the request.
  for (const track of stream.getVideoTracks()) {
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] });
    } catch {
      // Not supported here; the default focus is used.
    }
  }
  video.srcObject = stream;
  await video.play();

  let stopped = false;
  let timer = 0;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      for (const code of await detector.detect(video)) onText(code.rawValue);
    } catch {
      // A frame that fails to decode is skipped; the next frame is tried.
    }
    if (!stopped) timer = window.setTimeout(tick, 250);
  };
  void tick();

  return {
    stop(): void {
      stopped = true;
      clearTimeout(timer);
      stream.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
    },
  };
}
