import { Injectable, NgZone, inject } from '@angular/core';

interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

// 16x16 1-second black H.264 Constrained Baseline MP4 (~1.6 KB)
// Used as a muted looping fallback during image slides so Smart TV browsers
// and non-HTTPS LAN deployments do not trigger screensaver or auto-power-off.
const KEEP_AWAKE_MP4_BASE64 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANKbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHtbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABmG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVhzdGJsAAAAuHN0c2QAAAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFExhdmM2MC4zLjEwMCBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAe/+EAFmdCwB7ZHsBEAAADAAQAAAMAUjxYuSABAAVoy4PLIAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAABY4AAAWOAAAABhzdHRzAAAAAAAAAAEAAAAKAAAEAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAKAAAAAQAAADxzdHN6AAAAAAAAAAAAAAAKAAACdAAAAAoAAAAKAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAABRzdGNvAAAAAAAAAAEAAAN6AAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2MC4zLjEwMAAAAAhmcmVlAAACz21kYXQAAAJhBgX//13cRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMDc1IDY2YTViYzEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIxIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0xMCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmM9Y3JmIG1idHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAC2WIhAS8mKAAOKOAAAAABkGaOAr6gAAAAAZBmlQC3qAAAAAFQZpgFvUAAAAFQZqAFvUAAAAFQZqgFvUAAAAFQZrAFvUAAAAFQZrgFvUAAAAFQZsAFvUAAAAFQZsgFvU=';

@Injectable()
export class ScreenKeepAwakeService {
  private readonly zone = inject(NgZone);

  private enabled = false;
  private videoFallbackDesired = false;
  private wakeLockSentinel: WakeLockSentinelLike | null = null;
  private wakeLockRequestInFlight = false;
  private fallbackVideoElement: HTMLVideoElement | null = null;
  private fallbackObjectUrl: string | null = null;
  private visibilityListenerAttached = false;

  private readonly onWakeLockReleaseBound = () => {
    this.wakeLockSentinel = null;
  };

  private readonly onVisibilityChangeBound = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }

    this.retry();
  };

  enable(options?: { useVideoFallback?: boolean }) {
    this.enabled = true;
    this.videoFallbackDesired = Boolean(options?.useVideoFallback);

    this.attachVisibilityListener();
    void this.acquireWakeLock();

    if (this.videoFallbackDesired) {
      this.startFallbackVideo();
    } else {
      this.pauseFallbackVideo();
    }
  }

  retry() {
    if (!this.enabled) {
      return;
    }

    void this.acquireWakeLock();
    if (this.videoFallbackDesired) {
      this.startFallbackVideo();
    }
  }

  disable() {
    this.enabled = false;
    this.videoFallbackDesired = false;
    this.detachVisibilityListener();
    void this.releaseWakeLock();
    this.destroyFallbackVideo();
  }

  private attachVisibilityListener() {
    if (this.visibilityListenerAttached || typeof document === 'undefined') {
      return;
    }

    this.zone.runOutsideAngular(() => {
      document.addEventListener('visibilitychange', this.onVisibilityChangeBound);
    });
    this.visibilityListenerAttached = true;
  }

  private detachVisibilityListener() {
    if (!this.visibilityListenerAttached || typeof document === 'undefined') {
      return;
    }

    document.removeEventListener('visibilitychange', this.onVisibilityChangeBound);
    this.visibilityListenerAttached = false;
  }

  private async acquireWakeLock() {
    if (
      !this.enabled ||
      this.wakeLockSentinel ||
      this.wakeLockRequestInFlight ||
      typeof navigator === 'undefined'
    ) {
      return;
    }

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }

    const wakeLock = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (!wakeLock?.request) {
      return;
    }

    this.wakeLockRequestInFlight = true;
    try {
      const sentinel = await wakeLock.request('screen');
      if (!this.enabled) {
        void sentinel.release().catch(() => undefined);
        return;
      }

      this.wakeLockSentinel = sentinel;
      sentinel.addEventListener?.('release', this.onWakeLockReleaseBound);
    } catch {
      return;
    } finally {
      this.wakeLockRequestInFlight = false;
    }
  }

  private async releaseWakeLock() {
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;

    if (!sentinel) {
      return;
    }

    sentinel.removeEventListener?.('release', this.onWakeLockReleaseBound);
    try {
      await sentinel.release();
    } catch {
      return;
    }
  }

  private startFallbackVideo() {
    if (typeof document === 'undefined') {
      return;
    }

    const video = this.ensureFallbackVideoElement();
    if (!video) {
      return;
    }

    if (!video.paused) {
      return;
    }

    try {
      const playResult = video.play();
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch(() => undefined);
      }
    } catch {
      return;
    }
  }

  private pauseFallbackVideo() {
    if (!this.fallbackVideoElement) {
      return;
    }

    try {
      this.fallbackVideoElement.pause();
    } catch {
      return;
    }
  }

  private ensureFallbackVideoElement(): HTMLVideoElement | null {
    if (this.fallbackVideoElement) {
      return this.fallbackVideoElement;
    }

    if (typeof document === 'undefined' || !document.body) {
      return null;
    }

    const video = document.createElement('video');
    video.setAttribute('aria-hidden', 'true');
    video.setAttribute('tabindex', '-1');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('x5-playsinline', '');
    video.setAttribute('muted', '');
    video.setAttribute('loop', '');
    video.setAttribute('disableRemotePlayback', '');
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.style.position = 'fixed';
    video.style.width = '1px';
    video.style.height = '1px';
    video.style.bottom = '0';
    video.style.right = '0';
    video.style.opacity = '0.01';
    video.style.pointerEvents = 'none';
    video.style.zIndex = '-1';

    video.src = this.getFallbackVideoUrl();
    document.body.appendChild(video);
    this.fallbackVideoElement = video;
    return video;
  }

  private getFallbackVideoUrl(): string {
    if (this.fallbackObjectUrl) {
      return this.fallbackObjectUrl;
    }

    if (typeof atob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        const binary = atob(KEEP_AWAKE_MP4_BASE64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: 'video/mp4' });
        this.fallbackObjectUrl = URL.createObjectURL(blob);
        return this.fallbackObjectUrl;
      } catch {
        // Fall back to inline data URL below.
      }
    }

    return `data:video/mp4;base64,${KEEP_AWAKE_MP4_BASE64}`;
  }

  private destroyFallbackVideo() {
    if (this.fallbackVideoElement) {
      try {
        this.fallbackVideoElement.pause();
        this.fallbackVideoElement.removeAttribute('src');
        this.fallbackVideoElement.load();
      } catch {
        // Ignore media teardown errors in non-browser environments.
      }
      this.fallbackVideoElement.remove();
      this.fallbackVideoElement = null;
    }

    if (this.fallbackObjectUrl) {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(this.fallbackObjectUrl);
      }
      this.fallbackObjectUrl = null;
    }
  }
}
