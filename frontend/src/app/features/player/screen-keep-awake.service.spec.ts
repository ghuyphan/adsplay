import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { ScreenKeepAwakeService } from './screen-keep-awake.service';

describe('ScreenKeepAwakeService', () => {
  let service: ScreenKeepAwakeService;
  let originalWakeLockDescriptor: PropertyDescriptor | undefined;
  let playSpy: ReturnType<typeof vi.spyOn>;
  let pauseSpy: ReturnType<typeof vi.spyOn>;
  let loadSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalWakeLockDescriptor = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
    playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve());
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);

    TestBed.configureTestingModule({
      providers: [ScreenKeepAwakeService],
    });
    service = TestBed.inject(ScreenKeepAwakeService);
  });

  afterEach(() => {
    service.disable();
    playSpy.mockRestore();
    pauseSpy.mockRestore();
    loadSpy.mockRestore();

    if (originalWakeLockDescriptor) {
      Object.defineProperty(navigator, 'wakeLock', originalWakeLockDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });

  it('acquires wake lock and starts hidden looping video fallback for images', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({
      release,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    service.enable({ useVideoFallback: true });
    await Promise.resolve();

    expect(request).toHaveBeenCalledWith('screen');
    expect(playSpy).toHaveBeenCalledTimes(1);

    const fallbackVideo = document.body.querySelector('video[aria-hidden="true"]') as HTMLVideoElement | null;
    expect(fallbackVideo).toBeTruthy();
    expect(fallbackVideo?.muted).toBe(true);
    expect(fallbackVideo?.loop).toBe(true);

    service.enable({ useVideoFallback: false });
    expect(pauseSpy).toHaveBeenCalled();

    service.disable();
    await Promise.resolve();

    expect(release).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('video[aria-hidden="true"]')).toBeNull();
  });

  it('still starts video fallback when navigator.wakeLock is unavailable', () => {
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: undefined,
    });

    service.enable({ useVideoFallback: true });

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('video[aria-hidden="true"]')).toBeTruthy();
  });

  it('re-acquires wake lock after release when document becomes visible', async () => {
    let releaseListener: (() => void) | undefined;
    const request = vi.fn().mockImplementation(() =>
      Promise.resolve({
        release: vi.fn().mockResolvedValue(undefined),
        addEventListener: (_type: string, cb: () => void) => {
          releaseListener = cb;
        },
        removeEventListener: vi.fn(),
      }),
    );
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    service.enable({ useVideoFallback: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).toHaveBeenCalledTimes(1);

    releaseListener?.();
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(request).toHaveBeenCalledTimes(2);
  });
});
