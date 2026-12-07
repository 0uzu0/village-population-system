import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { nextTick } from 'vue';
import { saveBlobAsDownload } from '../src/utils/blobDownload';

vi.mock('vue', () => ({
  nextTick: vi.fn(async () => undefined),
}));

class MockAnchor {
  href = '';
  download = '';
  style = { display: '' };
  click = vi.fn();
  remove = vi.fn();
}

describe('saveBlobAsDownload', () => {
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  let createdAnchor: MockAnchor;
  let appendChild: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    createdAnchor = new MockAnchor();
    appendChild = vi.fn();
    vi.stubGlobal('document', {
      createElement: vi.fn(() => createdAnchor),
      body: { appendChild },
    });
    createObjectURL = vi.fn(() => 'blob:mock');
    revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates a download link and revokes the blob URL after the click', async () => {
    const blob = new Blob(['xlsx']);

    await saveBlobAsDownload(blob, 'report.xlsx');

    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(createdAnchor.href).toBe('blob:mock');
    expect(createdAnchor.download).toBe('report.xlsx');
    expect(createdAnchor.style.display).toBe('none');
    expect(createdAnchor.click).toHaveBeenCalledTimes(1);
    expect(createdAnchor.remove).toHaveBeenCalledTimes(1);
    expect(appendChild).toHaveBeenCalledWith(createdAnchor);
    expect(nextTick).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock');
  });
});
