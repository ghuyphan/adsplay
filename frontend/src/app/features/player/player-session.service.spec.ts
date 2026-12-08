import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { ApiService, PlayerProfile, Video } from '../../services/api.service';
import { PlayerSessionService } from './player-session.service';
import { ScreenKeepAwakeService } from './screen-keep-awake.service';

const makeVideo = (overrides: Partial<Video> = {}): Video => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  durationSeconds: 10,
  filename: 'processed/v1-optimized.mp4',
  hlsManifestPath: 'processed/hls/v1/playlist.m3u8',
  id: 'v1',
  mediaType: 'video',
  mimeType: 'video/mp4',
  originalName: 'promo.mp4',
  processingStatus: 'ready',
  size: 5 * 1024 * 1024,
  sourceFilename: 'v1.mp4',
  sourceSize: 10 * 1024 * 1024,
  streamVariant: 'optimized',
  updatedAt: '2026-01-01T00:00:00.000Z',
  uploadedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const makeProfile = (videos: Video[] = [makeVideo()]): PlayerProfile => ({
  name: 'Lobby TV',
  slug: 'lobby-tv',
  videos,
});

describe('PlayerSessionService (slow-network & offline resilience)', () => {
  let service: PlayerSessionService;
  let apiMock: {
    getMediaStreamUrl: ReturnType<typeof vi.fn>;
    getPlayerProfiles: ReturnType<typeof vi.fn>;
    getProfileBySlug: ReturnType<typeof vi.fn>;
    getVideoHlsManifestUrl: ReturnType<typeof vi.fn>;
    getVideoPosterUrl: ReturnType<typeof vi.fn>;
    sendHeartbeat: ReturnType<typeof vi.fn>;
  };
  let routerMock: { navigate: ReturnType<typeof vi.fn> };
  let keepAwakeMock: {
    disable: ReturnType<typeof vi.fn>;
    enable: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
  let originalCachesDescriptor: PropertyDescriptor | undefined;
  let originalLocalStorageDescriptor: PropertyDescriptor | undefined;
  let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    storageMap = new Map<string, string>();
    originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        clear: () => storageMap.clear(),
        getItem: (key: string) => storageMap.get(key) ?? null,
        removeItem: (key: string) => storageMap.delete(key),
        setItem: (key: string, value: string) => storageMap.set(key, String(value)),
      },
    });
    originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;

    URL.createObjectURL = vi.fn(() => 'blob:cached-media-url');
    URL.revokeObjectURL = vi.fn();

    apiMock = {
      getMediaStreamUrl: vi.fn((video: Video) => `/api/videos/${video.id}/stream`),
      getPlayerProfiles: vi.fn(() => of([])),
      getProfileBySlug: vi.fn(() => of(makeProfile())),
      getVideoHlsManifestUrl: vi.fn((video: Video) => `/api/videos/${video.id}/hls/playlist.m3u8`),
      getVideoPosterUrl: vi.fn((video: Video) => `/api/videos/${video.id}/poster`),
      sendHeartbeat: vi.fn(() => of({ success: true })),
    };

    routerMock = {
      navigate: vi.fn(() => Promise.resolve(true)),
    };

    keepAwakeMock = {
      disable: vi.fn(),
      enable: vi.fn(),
      retry: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [
        PlayerSessionService,
        { provide: ApiService, useValue: apiMock },
        { provide: Router, useValue: routerMock },
        { provide: ScreenKeepAwakeService, useValue: keepAwakeMock },
      ],
    });

    service = TestBed.inject(PlayerSessionService);
  });

  afterEach(() => {
    service?.destroy();
    vi.useRealTimers();

    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }

    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, 'caches', originalCachesDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'caches');
    }

    if (originalCreateObjectURL) {
      URL.createObjectURL = originalCreateObjectURL;
    }
    if (originalRevokeObjectURL) {
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('boots from cached profile in localStorage when server is unreachable', async () => {
    const cachedProfile = makeProfile([makeVideo({ hlsManifestPath: undefined })]);
    localStorage.setItem('adsplay-player-profile:lobby-tv', JSON.stringify(cachedProfile));
    apiMock.getProfileBySlug.mockReturnValue(throwError(() => ({ status: 0 })));

    service.handleRoute('lobby-tv', null);
    await Promise.resolve();

    expect(service.profile()?.slug).toBe('lobby-tv');
    expect(service.loading()).toBe(false);
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('clears cached profile and redirects to /player on 404', async () => {
    const cachedProfile = makeProfile();
    localStorage.setItem('adsplay-player-profile:lobby-tv', JSON.stringify(cachedProfile));
    apiMock.getProfileBySlug.mockReturnValue(throwError(() => ({ status: 404 })));

    service.handleRoute('lobby-tv', null);
    await Promise.resolve();

    expect(localStorage.getItem('adsplay-player-profile:lobby-tv')).toBeNull();
    expect(service.profile()).toBeNull();
    expect(routerMock.navigate).toHaveBeenCalledWith(['/player']);
  });

  it('plays cached video directly from CacheStorage even when HLS manifest is present', async () => {
    const fakeBlob = new Blob(['video-bytes'], { type: 'video/mp4' });
    const fakeCache = {
      delete: vi.fn(async () => true),
      keys: vi.fn(async () => []),
      match: vi.fn(async (url: string) =>
        url === '/api/videos/v1/stream' ? { blob: async () => fakeBlob } : undefined,
      ),
      put: vi.fn(async () => undefined),
    };
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        delete: vi.fn(async () => true),
        open: vi.fn(async () => fakeCache),
      },
    });

    const videoEl = document.createElement('video');
    vi.spyOn(videoEl, 'load').mockImplementation(() => undefined);
    vi.spyOn(videoEl, 'pause').mockImplementation(() => undefined);
    service.attachVideoElement(videoEl);

    service.handleRoute('lobby-tv', null);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(service.localVideoUrl()).toBe('blob:cached-media-url');
    expect(URL.createObjectURL).toHaveBeenCalledWith(fakeBlob);
  });

  it('does not cut off a buffering video while playback is progressing, and recovers after 20s stall', async () => {
    vi.useFakeTimers();

    const profile = makeProfile([
      makeVideo({ id: 'v1', durationSeconds: 10, hlsManifestPath: undefined }),
      makeVideo({ id: 'v2', durationSeconds: 10, hlsManifestPath: undefined }),
    ]);
    apiMock.getProfileBySlug.mockReturnValue(of(profile));

    const videoEl = document.createElement('video');
    vi.spyOn(videoEl, 'load').mockImplementation(() => undefined);
    vi.spyOn(videoEl, 'pause').mockImplementation(() => undefined);
    vi.spyOn(videoEl, 'play').mockImplementation(() => Promise.resolve());

    let currentTime = 0;
    Object.defineProperty(videoEl, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    });
    Object.defineProperty(videoEl, 'duration', { configurable: true, get: () => 10 });
    Object.defineProperty(videoEl, 'paused', { configurable: true, get: () => false });
    Object.defineProperty(videoEl, 'ended', { configurable: true, get: () => false });

    service.attachVideoElement(videoEl);
    service.handleRoute('lobby-tv', null);
    await Promise.resolve();

    service.onMetadataLoaded({ target: videoEl } as unknown as Event);

    // Simulate slow playback where 16 wall-clock seconds pass (> duration + 2),
    // but currentTime keeps moving forward every 4 seconds.
    for (let step = 1; step <= 4; step += 1) {
      vi.advanceTimersByTime(4000);
      currentTime = step * 1.5;
      service.onVideoTimeUpdate({ target: videoEl } as unknown as Event);
    }

    // Should still be on video 0 (not cut off early!)
    expect(service.currentVideoIndex()).toBe(0);

    // Now simulate a true 20-second stall with zero progress -> watchdog advances to video 1.
    vi.advanceTimersByTime(22000);
    expect(service.currentVideoIndex()).toBe(1);
  });

  it('picks up updated video metadata (processingStatus/hls/updatedAt) on playlist sync even with the same id', async () => {
    vi.useFakeTimers();

    const pendingVideo = makeVideo({
      hlsManifestPath: undefined,
      processingStatus: 'processing',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const readyVideo = makeVideo({
      hlsManifestPath: 'processed/hls/v1/playlist.m3u8',
      processingStatus: 'ready',
      updatedAt: '2026-01-01T00:01:00.000Z',
    });

    apiMock.getProfileBySlug
      .mockReturnValueOnce(of(makeProfile([pendingVideo])))
      .mockReturnValueOnce(of(makeProfile([readyVideo])));

    service.handleRoute('lobby-tv', null);
    await Promise.resolve();
    expect(service.profile()?.videos[0].processingStatus).toBe('processing');

    // Advance 60s to trigger playlist sync poll
    vi.advanceTimersByTime(60000);
    await Promise.resolve();

    expect(service.profile()?.videos[0].processingStatus).toBe('ready');
    expect(service.profile()?.videos[0].hlsManifestPath).toBe('processed/hls/v1/playlist.m3u8');
  });
});
