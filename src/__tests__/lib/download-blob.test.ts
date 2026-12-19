/**
 * @jest-environment jsdom
 */
import { downloadBlob, filenameFromContentDisposition } from '../../lib/download-blob';

describe('filenameFromContentDisposition', () => {
  it('prefers the RFC 5987 filename* form and decodes Polish characters', () => {
    const encoded = encodeURIComponent('Raport Reklamowy PBM - Łódź - 01.12.2026-31.12.2026.pdf');
    expect(
      filenameFromContentDisposition(`attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`)
    ).toBe('Raport Reklamowy PBM - Łódź - 01.12.2026-31.12.2026.pdf');
  });

  it('falls back to the plain filename form', () => {
    expect(filenameFromContentDisposition('attachment; filename="raport.pdf"')).toBe('raport.pdf');
    expect(filenameFromContentDisposition('attachment; filename=raport.pdf')).toBe('raport.pdf');
  });

  it('returns an empty string when there is no usable header', () => {
    expect(filenameFromContentDisposition(null)).toBe('');
    expect(filenameFromContentDisposition('inline')).toBe('');
  });
});

describe('downloadBlob', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (URL as any).createObjectURL = jest.fn(() => 'blob:mock');
    (URL as any).revokeObjectURL = jest.fn();
  });
  afterEach(() => jest.useRealTimers());

  it('clicks a download link and revokes the URL only after a delay (Safari)', () => {
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const url = downloadBlob(new Blob(['x']), 'raport.pdf');

    expect(url).toBe('blob:mock');
    expect(click).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    jest.advanceTimersByTime(59_000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock');
    expect(document.querySelector('a[download]')).toBeNull();
    click.mockRestore();
  });
});
