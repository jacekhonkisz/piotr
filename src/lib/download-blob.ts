/**
 * Browser-side file download helpers that also work in Safari.
 *
 * Safari (macOS and iOS) starts a blob download asynchronously. Revoking the object URL
 * right after `link.click()`, as the usual snippet does, can cancel it ("WebKitBlobResource
 * error 1" / an empty or missing file). The URL is therefore released only after a delay.
 */

const REVOKE_DELAY_MS = 60_000;

/** True for Safari on macOS and every browser on iOS/iPadOS (all of them run WebKit). */
export function isWebKitSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    // iPadOS 13+ reports itself as a Mac with touch support.
    (navigator.platform === 'MacIntel' && (navigator as Navigator & { maxTouchPoints?: number }).maxTouchPoints! > 1);
  const isDesktopSafari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|CriOS\/|FxiOS\/|Edg\//.test(ua);
  return isIOS || isDesktopSafari;
}

/**
 * Saves `blob` under `filename`. Returns the object URL so a caller can offer a manual
 * "download again" link (a real user tap always works, even when Safari ignored the
 * programmatic click because the user gesture expired during a long PDF generation).
 * The URL is revoked automatically after a minute.
 */
export function downloadBlob(blob: Blob, filename: string): string {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  // Remove the element on the next tick: removing it synchronously can also abort WebKit downloads.
  window.setTimeout(() => link.remove(), 0);
  window.setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  return url;
}

/**
 * Parses the filename from a Content-Disposition header, preferring RFC 5987 `filename*`.
 */
export function filenameFromContentDisposition(header: string | null): string {
  if (!header) return '';
  const star = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = header.match(/filename\s*=\s*("([^"]*)"|[^;]+)/);
  const raw = plain?.[2] ?? plain?.[1];
  if (!raw) return '';
  try {
    return decodeURIComponent(raw.trim().replace(/^"|"$/g, ''));
  } catch {
    return raw.trim().replace(/^"|"$/g, '');
  }
}
