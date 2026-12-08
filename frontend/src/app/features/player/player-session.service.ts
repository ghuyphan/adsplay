import { Injectable, NgZone, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { ApiService, PlayerProfile, PlayerProfileSummary, Video } from '../../services/api.service';
import { ScreenKeepAwakeService } from './screen-keep-awake.service';

interface PlaybackSource {
  hlsUrl: string | null;
  loadToken: number;
  mediaType: Video['mediaType'];
  posterUrl: string;
  sourceUrl: string;
}

const PLAYER_TOKEN_STORAGE_PREFIX = 'adsplay-player-token:';
const PLAYER_PROFILE_STORAGE_PREFIX = 'adsplay-player-profile:';
const MEDIA_CACHE_NAME = 'adsplay-video-cache';

@Injectable()
export class PlayerSessionService {
  private static readonly MAX_CACHEABLE_VIDEO_BYTES = 120 * 1024 * 1024;
  private static readonly MAX_PREFETCH_VIDEO_BYTES = 80 * 1024 * 1024;
  private static readonly IMAGE_DISPLAY_DURATION_SECONDS = 10;
  private static readonly IMAGE_LOAD_FALLBACK_EXTRA_SECONDS = 15;
  private static readonly PLAYBACK_WATCHDOG_INTERVAL_MS = 2000;
  private static readonly STALL_RECOVERY_TIMEOUT_MS = 20000;
  private static readonly ENDED_GRACE_TIMEOUT_MS = 2000;
  private static readonly PROFILE_RETRY_DELAY_MS = 5000;

  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  private readonly zone = inject(NgZone);
  private readonly keepAwake = inject(ScreenKeepAwakeService);

  readonly isFullscreen = signal(false);
  readonly profile = signal<PlayerProfile | null>(null);
  readonly allProfiles = signal<PlayerProfileSummary[]>([]);
  readonly currentVideoIndex = signal(0);
  readonly currentMediaType = signal<Video['mediaType'] | null>(null);
  readonly currentImageUrl = signal('');
  readonly loading = signal(true);
  readonly showUnmuteOverlay = signal(false);
  readonly isCursorHidden = signal(false);
  readonly isVideoPortrait = signal(false);
  readonly currentVideoPosterUrl = signal('');
  readonly localVideoUrl = signal('');
  readonly statusMessage = signal<string | null>(null);

  private containerElement: HTMLDivElement | null = null;
  private videoElement: HTMLVideoElement | null = null;
  private currentObjectUrl: string | null = null;
  private activityTimeout: number | null = null;
  private heartbeatInterval: number | null = null;
  private hlsInstance: {
    attachMedia(media: HTMLMediaElement): void;
    destroy(): void;
    loadSource(source: string): void;
    on(event: string, handler: (...args: unknown[]) => void): void;
    recoverMediaError?: () => void;
  } | null = null;
  private autoReloadInterval: number | null = null;
  private imageAdvanceTimeout: number | null = null;
  private playlistSyncInterval: number | null = null;
  private playbackWatchdogInterval: number | null = null;
  private profileRetryTimeout: number | null = null;
  private lastPlaybackTime = -1;
  private lastPlaybackProgressAt = 0;
  private hasTriedHlsMediaRecovery = false;
  private heartbeatFailures = 0;
  private isPlaylistUpdated = false;
  private activeLoadToken = 0;
  private activePlayback: PlaybackSource | null = null;
  private activePlaybackMode: 'hls' | 'mp4' | null = null;
  private hasTriedMp4Fallback = false;
  private pendingPlayback: PlaybackSource | null = null;
  private playerAccessToken: string | null = null;
  private readonly prefetchingUrls = new Set<string>();
  private hlsLibraryPromise: Promise<typeof import('hls.js').default> | null = null;
  private unmuteOverlayTimeout: number | null = null;

  private readonly onFullscreenChangeBound = () => {
    this.zone.run(() => {
      const isFullscreen = !!document.fullscreenElement;
      this.isFullscreen.set(isFullscreen);
      if (!isFullscreen && this.profile()) {
        this.isCursorHidden.set(false);
      }
    });
  };

  private readonly onMouseMoveBound = () => {
    this.resetActivityTimer();
  };

  private readonly onUserGestureBound = (event: Event) => {
    if (!this.profile()) {
      return;
    }

    if (event instanceof KeyboardEvent && !this.isActivationKey(event)) {
      return;
    }

    this.zone.run(() => {
      this.handleInteractionGesture();
    });
  };

  private readonly onNetworkRestoreBound = () => {
    this.heartbeatFailures = 0;
    if (!this.heartbeatInterval) {
      this.startHeartbeat();
    }
    this.triggerManualSync();
  };

  private readonly onNetworkLostBound = () => undefined;

  initialize() {
    this.isFullscreen.set(!!document.fullscreenElement);

    this.zone.runOutsideAngular(() => {
      document.addEventListener('fullscreenchange', this.onFullscreenChangeBound);
      document.addEventListener('mousemove', this.onMouseMoveBound);
      document.addEventListener('click', this.onMouseMoveBound);
      document.addEventListener('click', this.onUserGestureBound);
      document.addEventListener('touchend', this.onUserGestureBound);
      document.addEventListener('keydown', this.onUserGestureBound);
      window.addEventListener('online', this.onNetworkRestoreBound);
      window.addEventListener('offline', this.onNetworkLostBound);
    });

    this.autoReloadInterval = window.setInterval(() => {
      if (!this.profile()) {
        window.location.reload();
      }
    }, 24 * 60 * 60 * 1000);

    this.resetActivityTimer();
  }

  destroy() {
    document.removeEventListener('fullscreenchange', this.onFullscreenChangeBound);
    document.removeEventListener('mousemove', this.onMouseMoveBound);
    document.removeEventListener('click', this.onMouseMoveBound);
    document.removeEventListener('click', this.onUserGestureBound);
    document.removeEventListener('touchend', this.onUserGestureBound);
    document.removeEventListener('keydown', this.onUserGestureBound);
    window.removeEventListener('online', this.onNetworkRestoreBound);
    window.removeEventListener('offline', this.onNetworkLostBound);

    this.stopHeartbeat();
    if (this.activityTimeout) {
      window.clearTimeout(this.activityTimeout);
    }
    if (this.autoReloadInterval) {
      window.clearInterval(this.autoReloadInterval);
    }
    this.stopPlaylistSync();
    this.stopPlaybackWatchdog();
    this.clearProfileRetryTimeout();
    this.clearImageAdvanceTimer();
    this.clearUnmuteOverlayTimeout();
    this.keepAwake.disable();

    if (this.currentObjectUrl) {
      this.releaseCurrentObjectUrl();
    }

    this.destroyHls();

    if (this.videoElement) {
      this.videoElement.pause();
      this.videoElement.src = '';
      this.videoElement.load();
    }
  }

  attachVideoElement(element: HTMLVideoElement | null) {
    if (this.videoElement === element) {
      return;
    }

    this.destroyHls();
    this.videoElement = element;

    if (element && this.pendingPlayback) {
      void this.applyPlayback(this.pendingPlayback);
    }
  }

  attachContainerElement(element: HTMLDivElement | null) {
    this.containerElement = element;
  }

  handleRoute(profileSlug?: string, playerAccessToken?: string | null) {
    this.playerAccessToken = profileSlug
      ? this.resolvePlayerAccessToken(profileSlug, playerAccessToken)
      : null;

    if (profileSlug) {
      this.loadProfileBySlug(profileSlug);
      return;
    }

    this.stopHeartbeat(true);
    this.stopPlaylistSync();
    this.stopPlaybackWatchdog();
    this.clearProfileRetryTimeout();
    this.clearImageAdvanceTimer();
    this.clearUnmuteOverlayTimeout();
    this.keepAwake.disable();
    this.profile.set(null);
    this.showUnmuteOverlay.set(false);
    this.currentMediaType.set(null);
    this.currentImageUrl.set('');
    this.currentVideoPosterUrl.set('');
    this.releaseCurrentObjectUrl();
    this.localVideoUrl.set('');
    this.statusMessage.set(null);
    this.pendingPlayback = null;
    this.activePlayback = null;
    this.destroyHls();
    this.loadAllProfiles();
  }

  selectProfile(profile: PlayerProfileSummary) {
    this.requestFullscreenIfNeeded();
    void this.router.navigate(['/player', profile.slug]);
  }

  onVideoEnded() {
    this.stopPlaybackWatchdog();
    this.next();
  }

  onMetadataLoaded(event: Event) {
    const video = event.target as HTMLVideoElement;
    this.startPlaybackWatchdog();
    this.isVideoPortrait.set(video.videoHeight > video.videoWidth);
    this.requestFullscreenIfNeeded();
    this.playVideo();
  }

  onVideoTimeUpdate(event: Event) {
    const video = event.target as HTMLVideoElement;
    if (Number.isFinite(video.currentTime) && video.currentTime !== this.lastPlaybackTime) {
      this.lastPlaybackTime = video.currentTime;
      this.lastPlaybackProgressAt = Date.now();
    }
  }

  onVideoError() {
    this.stopPlaybackWatchdog();
    if (this.activePlaybackMode === 'hls' && this.activePlayback && !this.hasTriedMp4Fallback) {
      void this.fallbackToMp4(this.activePlayback);
      return;
    }

    this.onVideoEnded();
  }

  backToSelection() {
    this.stopHeartbeat(true);
    this.stopPlaylistSync();
    this.stopPlaybackWatchdog();
    this.clearProfileRetryTimeout();
    this.clearImageAdvanceTimer();
    this.clearUnmuteOverlayTimeout();
    this.keepAwake.disable();
    this.playerAccessToken = null;
    this.profile.set(null);
    this.showUnmuteOverlay.set(false);
    this.currentMediaType.set(null);
    this.currentImageUrl.set('');
    this.currentVideoPosterUrl.set('');
    this.releaseCurrentObjectUrl();
    this.localVideoUrl.set('');
    this.pendingPlayback = null;
    this.activePlayback = null;
    this.destroyHls();
    void this.router.navigate(['/player']);
  }

  onImageLoaded() {
    this.requestFullscreenIfNeeded();
    if (this.currentMediaType() === 'image') {
      this.scheduleImageAdvance(this.getCurrentImageDurationSeconds());
    }
  }

  onImageError() {
    if (this.currentMediaType() === 'image') {
      this.clearImageAdvanceTimer();
      this.next();
    }
  }

  private resetActivityTimer() {
    if (this.isCursorHidden()) {
      this.zone.run(() => this.isCursorHidden.set(false));
    }

    if (this.activityTimeout) {
      window.clearTimeout(this.activityTimeout);
    }

    if (!this.profile()) {
      return;
    }

    this.activityTimeout = window.setTimeout(() => {
      this.zone.run(() => this.isCursorHidden.set(true));
    }, 3000);
  }

  private startHeartbeat() {
    const profile = this.profile();
    if (!profile?.slug || !this.playerAccessToken || this.heartbeatInterval) {
      return;
    }

    this.heartbeatInterval = window.setInterval(() => {
      this.sendHeartbeatPulse();
    }, 30000);
    this.sendHeartbeatPulse();
  }

  private startPlaylistSync() {
    this.stopPlaylistSync();

    this.playlistSyncInterval = window.setInterval(() => {
      this.triggerManualSync();
    }, 60000);
  }

  private stopHeartbeat(resetFailures = false) {
    if (this.heartbeatInterval) {
      window.clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    if (resetFailures) {
      this.heartbeatFailures = 0;
    }
  }

  private stopPlaylistSync() {
    if (this.playlistSyncInterval) {
      window.clearInterval(this.playlistSyncInterval);
      this.playlistSyncInterval = null;
    }
  }

  private clearProfileRetryTimeout() {
    if (this.profileRetryTimeout) {
      window.clearTimeout(this.profileRetryTimeout);
      this.profileRetryTimeout = null;
    }
  }

  private stopPlaybackWatchdog() {
    if (this.playbackWatchdogInterval) {
      window.clearInterval(this.playbackWatchdogInterval);
      this.playbackWatchdogInterval = null;
    }
    this.lastPlaybackTime = -1;
    this.lastPlaybackProgressAt = 0;
  }

  private clearImageAdvanceTimer() {
    if (this.imageAdvanceTimeout) {
      window.clearTimeout(this.imageAdvanceTimeout);
      this.imageAdvanceTimeout = null;
    }
  }

  private clearUnmuteOverlayTimeout() {
    if (this.unmuteOverlayTimeout) {
      window.clearTimeout(this.unmuteOverlayTimeout);
      this.unmuteOverlayTimeout = null;
    }
  }

  private sendHeartbeatPulse() {
    const profile = this.profile();
    const playerAccessToken = this.playerAccessToken;
    if (!profile?.slug || !playerAccessToken) {
      return;
    }

    this.api.sendHeartbeat(profile.slug, playerAccessToken).subscribe({
      next: () => {
        this.heartbeatFailures = 0;
      },
      error: (error: { status?: number }) => {
        if (error?.status === 400 || error?.status === 403 || error?.status === 404) {
          this.clearStoredPlayerAccessToken(profile.slug);
          this.playerAccessToken = null;
        }

        this.heartbeatFailures += 1;
        if (this.heartbeatFailures >= 5) {
          this.stopHeartbeat();
        }
      },
    });
  }

  private triggerManualSync() {
    const activeProfile = this.profile();
    if (!activeProfile?.slug) {
      return;
    }

    this.api.getProfileBySlug(activeProfile.slug).subscribe({
      next: (updatedProfile) => {
        this.heartbeatFailures = 0;
        if (!this.heartbeatInterval) {
          this.startHeartbeat();
        }

        this.storeCachedProfile(updatedProfile);
        const buildPlaylistSignature = (videos?: Video[]) =>
          videos
            ?.map(
              (video) =>
                `${video.id}:${video.updatedAt}:${video.processingStatus}:${video.hlsManifestPath || ''}`,
            )
            .join(',') || '';
        const currentVideosHash = buildPlaylistSignature(activeProfile.videos);
        const newVideosHash = buildPlaylistSignature(updatedProfile.videos);

        if (currentVideosHash !== newVideosHash) {
          if (updatedProfile.videos) {
            void this.syncCacheWithBackend(updatedProfile.videos);
          }
          this.profile.set(updatedProfile);
          this.isPlaylistUpdated = true;
        }
      },
      error: () => undefined,
    });
  }

  private loadAllProfiles() {
    this.loading.set(true);
    this.api.getPlayerProfiles().subscribe({
      next: (profiles) => {
        this.allProfiles.set(profiles);
        this.loading.set(false);
      },
      error: () => {
        this.statusMessage.set('Không thể tải danh sách màn hình.');
        this.loading.set(false);
      },
    });
  }

  private loadProfileBySlug(profileSlug: string) {
    this.stopHeartbeat(true);
    this.stopPlaylistSync();
    this.stopPlaybackWatchdog();
    this.clearProfileRetryTimeout();
    this.clearImageAdvanceTimer();
    this.clearUnmuteOverlayTimeout();
    this.loading.set(true);
    this.api.getProfileBySlug(profileSlug).subscribe({
      next: (profile) => {
        this.storeCachedProfile(profile);
        this.activateProfile(profile);
      },
      error: (error: { status?: number }) => {
        if (error?.status === 404) {
          this.clearCachedProfile(profileSlug);
          this.stopHeartbeat(true);
          this.stopPlaylistSync();
          this.clearImageAdvanceTimer();
          this.clearUnmuteOverlayTimeout();
          this.keepAwake.disable();
          this.loading.set(false);
          this.statusMessage.set('Không tìm thấy màn hình được yêu cầu.');
          this.profile.set(null);
          void this.router.navigate(['/player']);
          return;
        }

        const cachedProfile = this.getCachedProfile(profileSlug);
        if (cachedProfile) {
          this.activateProfile(cachedProfile, true);
          return;
        }

        this.loading.set(false);
        this.statusMessage.set('Không thể kết nối máy chủ. Đang thử kết nối lại...');
        this.profileRetryTimeout = window.setTimeout(() => {
          this.profileRetryTimeout = null;
          this.loadProfileBySlug(profileSlug);
        }, PlayerSessionService.PROFILE_RETRY_DELAY_MS);
      },
    });
  }

  private activateProfile(profile: PlayerProfile, fromCache = false) {
    this.profile.set(profile);
    this.currentVideoIndex.set(0);
    this.loading.set(false);
    this.statusMessage.set(null);
    this.heartbeatFailures = 0;
    this.startHeartbeat();

    if (profile.videos.length) {
      if (!fromCache) {
        void this.syncCacheWithBackend(profile.videos);
      }
      void this.loadAndPlayMedia(0);
    } else {
      this.keepAwake.disable();
      this.currentMediaType.set(null);
      this.currentImageUrl.set('');
      this.currentVideoPosterUrl.set('');
      this.pendingPlayback = null;
      this.activePlayback = null;
      this.localVideoUrl.set('');
      this.statusMessage.set('Playlist hiện tại không có nội dung.');
    }

    this.startPlaylistSync();
  }

  private async loadAndPlayMedia(index: number) {
    const activeProfile = this.profile();
    if (!activeProfile?.videos?.length) {
      return;
    }

    const video = activeProfile.videos[index];
    const serverUrl = this.api.getMediaStreamUrl(video);
    const posterUrl = video.posterFilename ? this.api.getVideoPosterUrl(video) : '';
    const hlsUrl =
      video.mediaType === 'video' && video.processingStatus === 'ready' && video.hlsManifestPath
        ? this.api.getVideoHlsManifestUrl(video)
        : null;
    const loadToken = ++this.activeLoadToken;

    if (video.mediaType === 'image') {
      const cachedObjectUrl = await this.tryCreateCachedObjectUrl(serverUrl, loadToken);
      if (loadToken !== this.activeLoadToken) {
        if (cachedObjectUrl) {
          URL.revokeObjectURL(cachedObjectUrl);
        }
        return;
      }

      this.releaseCurrentObjectUrl();
      if (cachedObjectUrl) {
        this.currentObjectUrl = cachedObjectUrl;
      } else {
        void this.cacheUrlInBackground(serverUrl);
      }

      await this.applyPlayback({
        hlsUrl: null,
        loadToken,
        mediaType: 'image',
        posterUrl: '',
        sourceUrl: cachedObjectUrl || serverUrl,
      });
      void this.prefetchUpcomingMedia(index);
      return;
    }

    const canCacheVideo = this.shouldCacheVideo(video);
    if (canCacheVideo) {
      const cachedObjectUrl = await this.tryCreateCachedObjectUrl(serverUrl, loadToken);
      if (loadToken !== this.activeLoadToken) {
        if (cachedObjectUrl) {
          URL.revokeObjectURL(cachedObjectUrl);
        }
        return;
      }

      if (cachedObjectUrl) {
        this.releaseCurrentObjectUrl();
        this.currentObjectUrl = cachedObjectUrl;
        await this.applyPlayback({
          hlsUrl: null,
          loadToken,
          mediaType: 'video',
          posterUrl,
          sourceUrl: cachedObjectUrl,
        });
        void this.prefetchUpcomingMedia(index);
        return;
      }
    }

    this.releaseCurrentObjectUrl();
    await this.applyPlayback({
      hlsUrl,
      loadToken,
      mediaType: 'video',
      posterUrl,
      sourceUrl: serverUrl,
    });

    if (canCacheVideo) {
      void this.cacheUrlInBackground(serverUrl);
    }
    void this.prefetchUpcomingMedia(index);
  }

  private async syncCacheWithBackend(validVideos: Video[]) {
    if (typeof caches === 'undefined') {
      return;
    }

    try {
      const cache = await caches.open(MEDIA_CACHE_NAME);
      const cachedRequests = await cache.keys();
      const validUrls = new Set(
        validVideos
          .filter((video) => video.mediaType === 'image' || this.shouldCacheVideo(video))
          .map((video) => new URL(this.api.getMediaStreamUrl(video), window.location.origin).toString()),
      );

      for (const request of cachedRequests) {
        if (!validUrls.has(request.url)) {
          await cache.delete(request);
        }
      }
    } catch {
      return;
    }
  }

  private startPlaybackWatchdog() {
    this.stopPlaybackWatchdog();
    this.lastPlaybackTime = this.videoElement?.currentTime ?? 0;
    this.lastPlaybackProgressAt = Date.now();

    this.playbackWatchdogInterval = window.setInterval(() => {
      const video = this.videoElement;
      if (!video || this.currentMediaType() !== 'video') {
        return;
      }

      const now = Date.now();
      const currentTime = video.currentTime;
      const duration = video.duration;

      if (video.ended) {
        this.onVideoEnded();
        return;
      }

      if (Number.isFinite(currentTime) && currentTime !== this.lastPlaybackTime) {
        this.lastPlaybackTime = currentTime;
        this.lastPlaybackProgressAt = now;
        return;
      }

      if (video.paused) {
        return;
      }

      const stalledForMs = now - this.lastPlaybackProgressAt;

      if (
        Number.isFinite(duration) &&
        duration > 0 &&
        currentTime >= duration - 0.5 &&
        stalledForMs >= PlayerSessionService.ENDED_GRACE_TIMEOUT_MS
      ) {
        this.onVideoEnded();
        return;
      }

      if (stalledForMs >= PlayerSessionService.STALL_RECOVERY_TIMEOUT_MS) {
        this.stopPlaybackWatchdog();
        if (this.activePlaybackMode === 'hls' && this.activePlayback && !this.hasTriedMp4Fallback) {
          void this.fallbackToMp4(this.activePlayback);
          return;
        }

        this.onVideoEnded();
      }
    }, PlayerSessionService.PLAYBACK_WATCHDOG_INTERVAL_MS);
  }

  private async playVideo() {
    if (!this.videoElement) {
      return;
    }

    try {
      this.videoElement.muted = false;
      await this.videoElement.play();
      this.clearUnmuteOverlayTimeout();
      this.showUnmuteOverlay.set(false);
    } catch {
      this.videoElement.muted = true;
      try {
        await this.videoElement.play();
        this.setUnmuteOverlayAutoHide();
        this.showUnmuteOverlay.set(true);
      } catch {
        this.setUnmuteOverlayAutoHide();
        this.showUnmuteOverlay.set(true);
      }
    }
  }

  private setUnmuteOverlayAutoHide() {
    this.clearUnmuteOverlayTimeout();
    this.unmuteOverlayTimeout = window.setTimeout(() => {
      this.zone.run(() => {
        this.showUnmuteOverlay.set(false);
        this.unmuteOverlayTimeout = null;
      });
    }, 5000);
  }

  private unmuteAndPlay() {
    if (!this.videoElement) {
      return;
    }

    this.videoElement.muted = false;
    void this.videoElement.play();
    this.clearUnmuteOverlayTimeout();
    this.showUnmuteOverlay.set(false);
  }

  private handleInteractionGesture() {
    if (this.currentMediaType() === 'video') {
      this.unmuteAndPlay();
    }
    this.keepAwake.retry();
    this.requestFullscreenIfNeeded();
  }

  private isActivationKey(event: KeyboardEvent) {
    return (
      event.key === 'Enter' ||
      event.key === 'NumpadEnter' ||
      event.key === ' ' ||
      event.key === 'Spacebar' ||
      event.key === 'MediaPlay' ||
      event.key === 'MediaPlayPause' ||
      event.key === 'Select' ||
      event.key === 'Accept' ||
      event.key === 'OK' ||
      event.code === 'Enter' ||
      event.code === 'NumpadEnter' ||
      event.keyCode === 13 ||
      event.keyCode === 23 ||
      event.keyCode === 32
    );
  }

  private requestFullscreenIfNeeded() {
    if (document.fullscreenElement) {
      return;
    }

    const target = this.containerElement;
    if (target?.requestFullscreen) {
      try {
        target.requestFullscreen().catch(() => undefined);
        return;
      } catch {
        // Fall back to video fullscreen on WebKit-based browsers.
      }
    }

    const video = this.videoElement as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (video && typeof video.webkitEnterFullscreen === 'function') {
      try {
        video.webkitEnterFullscreen();
      } catch {
        return;
      }
    }
  }

  private shouldCacheVideo(video: Video) {
    return (
      video.mediaType === 'video' &&
      video.processingStatus === 'ready' &&
      video.size > 0 &&
      video.size <= PlayerSessionService.MAX_CACHEABLE_VIDEO_BYTES
    );
  }

  private async tryCreateCachedObjectUrl(url: string, loadToken: number): Promise<string | null> {
    if (typeof caches === 'undefined') {
      return null;
    }

    try {
      const cache = await caches.open(MEDIA_CACHE_NAME);
      const cached = await cache.match(url);
      if (!cached) {
        return null;
      }

      const blob = await cached.blob();
      if (loadToken !== this.activeLoadToken) {
        return null;
      }

      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  }

  private async cacheUrlInBackground(streamUrl: string) {
    if (typeof caches === 'undefined' || this.prefetchingUrls.has(streamUrl)) {
      return;
    }

    this.prefetchingUrls.add(streamUrl);

    try {
      const cache = await caches.open(MEDIA_CACHE_NAME);
      const existing = await cache.match(streamUrl);
      if (existing) {
        return;
      }

      const response = await fetch(streamUrl);
      if (!response.ok) {
        return;
      }

      try {
        await cache.put(streamUrl, response);
      } catch (error) {
        if ((error as { name?: string }).name === 'QuotaExceededError') {
          await caches.delete(MEDIA_CACHE_NAME);
        }
      }
    } catch {
      // Background caching should never interrupt active playback.
    } finally {
      this.prefetchingUrls.delete(streamUrl);
    }
  }

  private async prefetchUpcomingMedia(currentIndex: number) {
    const activeProfile = this.profile();
    if (!activeProfile?.videos?.length || activeProfile.videos.length < 2) {
      return;
    }

    const nextIndex = (currentIndex + 1) % activeProfile.videos.length;
    const nextItem = activeProfile.videos[nextIndex];

    if (nextItem.mediaType === 'video') {
      if (
        !this.shouldCacheVideo(nextItem) ||
        nextItem.size > PlayerSessionService.MAX_PREFETCH_VIDEO_BYTES
      ) {
        return;
      }
    }

    await this.cacheUrlInBackground(this.api.getMediaStreamUrl(nextItem));
  }

  private releaseCurrentObjectUrl() {
    if (!this.currentObjectUrl) {
      return;
    }

    URL.revokeObjectURL(this.currentObjectUrl);
    this.currentObjectUrl = null;
  }

  private destroyHls() {
    if (!this.hlsInstance) {
      return;
    }

    this.hlsInstance.destroy();
    this.hlsInstance = null;
  }

  private resolvePlayerAccessToken(profileSlug: string, routeToken?: string | null) {
    const normalizedRouteToken = routeToken?.trim() || '';
    if (normalizedRouteToken) {
      this.storePlayerAccessToken(profileSlug, normalizedRouteToken);
      this.stripTokenFromUrl();
      return normalizedRouteToken;
    }

    return this.getStoredPlayerAccessToken(profileSlug);
  }

  private getStoredPlayerAccessToken(profileSlug: string) {
    if (typeof localStorage === 'undefined' || !profileSlug) {
      return null;
    }

    try {
      return localStorage.getItem(`${PLAYER_TOKEN_STORAGE_PREFIX}${profileSlug}`);
    } catch {
      return null;
    }
  }

  private storePlayerAccessToken(profileSlug: string, playerAccessToken: string) {
    if (typeof localStorage === 'undefined' || !profileSlug || !playerAccessToken) {
      return;
    }

    try {
      localStorage.setItem(`${PLAYER_TOKEN_STORAGE_PREFIX}${profileSlug}`, playerAccessToken);
    } catch {
      return;
    }
  }

  private clearStoredPlayerAccessToken(profileSlug: string) {
    if (typeof localStorage === 'undefined' || !profileSlug) {
      return;
    }

    try {
      localStorage.removeItem(`${PLAYER_TOKEN_STORAGE_PREFIX}${profileSlug}`);
    } catch {
      return;
    }
  }

  private getCachedProfile(profileSlug: string): PlayerProfile | null {
    if (typeof localStorage === 'undefined' || !profileSlug) {
      return null;
    }

    try {
      const raw = localStorage.getItem(`${PLAYER_PROFILE_STORAGE_PREFIX}${profileSlug}`);
      if (!raw) {
        return null;
      }

      const parsed = JSON.parse(raw) as PlayerProfile;
      if (!parsed || typeof parsed.slug !== 'string' || !Array.isArray(parsed.videos)) {
        return null;
      }

      return parsed;
    } catch {
      return null;
    }
  }

  private storeCachedProfile(profile: PlayerProfile) {
    if (typeof localStorage === 'undefined' || !profile?.slug) {
      return;
    }

    try {
      localStorage.setItem(`${PLAYER_PROFILE_STORAGE_PREFIX}${profile.slug}`, JSON.stringify(profile));
    } catch {
      return;
    }
  }

  private clearCachedProfile(profileSlug: string) {
    if (typeof localStorage === 'undefined' || !profileSlug) {
      return;
    }

    try {
      localStorage.removeItem(`${PLAYER_PROFILE_STORAGE_PREFIX}${profileSlug}`);
    } catch {
      return;
    }
  }

  private stripTokenFromUrl() {
    if (typeof window === 'undefined') {
      return;
    }

    try {
      const currentUrl = new URL(window.location.href);
      if (!currentUrl.searchParams.has('token')) {
        return;
      }

      currentUrl.searchParams.delete('token');
      const nextUrl = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
      window.history.replaceState(window.history.state, document.title, nextUrl);
    } catch {
      return;
    }
  }

  private async loadHlsLibrary() {
    this.hlsLibraryPromise ??= import('hls.js').then((module) => module.default);
    return this.hlsLibraryPromise;
  }

  private async applyPlayback(playback: PlaybackSource) {
    if (playback.loadToken !== this.activeLoadToken) {
      return;
    }

    this.pendingPlayback = playback;
    this.activePlayback = playback;
    this.currentMediaType.set(playback.mediaType);
    this.currentVideoPosterUrl.set(playback.posterUrl);
    this.statusMessage.set(null);
    this.hasTriedMp4Fallback = false;
    this.clearImageAdvanceTimer();

    if (playback.mediaType === 'image') {
      this.applyImagePlayback(playback);
      return;
    }

    this.keepAwake.enable({ useVideoFallback: false });

    if (playback.hlsUrl) {
      if (!this.videoElement) {
        this.currentImageUrl.set('');
        this.localVideoUrl.set('');
        this.activePlaybackMode = 'hls';
        return;
      }

      if (this.videoElement.canPlayType('application/vnd.apple.mpegurl')) {
        this.destroyHls();
        this.activePlaybackMode = 'hls';
        this.localVideoUrl.set(playback.hlsUrl);
        this.videoElement.src = playback.hlsUrl;
        this.videoElement.load();
        return;
      }

      const Hls = await this.loadHlsLibrary().catch(() => null);
      if (Hls?.isSupported()) {
        this.destroyHls();
        this.activePlaybackMode = 'hls';
        this.localVideoUrl.set('');
        this.videoElement.removeAttribute('src');
        this.videoElement.load();

        const hlsInstance = new Hls({
          fragLoadingMaxRetry: 4,
          fragLoadingTimeOut: 20000,
          lowLatencyMode: false,
          manifestLoadingTimeOut: 15000,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          startLevel: -1,
        });
        this.hlsInstance = hlsInstance;
        this.hasTriedHlsMediaRecovery = false;

        hlsInstance.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal || playback.loadToken !== this.activeLoadToken) {
            return;
          }

          if (
            data.type === Hls.ErrorTypes.MEDIA_ERROR &&
            !this.hasTriedHlsMediaRecovery &&
            typeof hlsInstance.recoverMediaError === 'function'
          ) {
            this.hasTriedHlsMediaRecovery = true;
            hlsInstance.recoverMediaError();
            return;
          }

          void this.fallbackToMp4(playback);
        });

        hlsInstance.on(Hls.Events.MEDIA_ATTACHED, () => {
          if (playback.loadToken !== this.activeLoadToken) {
            return;
          }

          hlsInstance.loadSource(playback.hlsUrl as string);
        });

        hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
          if (playback.loadToken !== this.activeLoadToken) {
            return;
          }

          void this.playVideo();
        });

        hlsInstance.attachMedia(this.videoElement);
        return;
      }
    }

    this.applyMp4Playback(playback);
  }

  private getCurrentImageDurationSeconds() {
    const activeProfile = this.profile();
    const currentItem = activeProfile?.videos?.[this.currentVideoIndex()];
    return Math.max(
      3,
      Math.round(currentItem?.durationSeconds || PlayerSessionService.IMAGE_DISPLAY_DURATION_SECONDS),
    );
  }

  private scheduleImageAdvance(durationSeconds: number) {
    this.clearImageAdvanceTimer();
    this.imageAdvanceTimeout = window.setTimeout(() => {
      this.next();
    }, durationSeconds * 1000);
  }

  private applyImagePlayback(playback: PlaybackSource) {
    this.destroyHls();
    this.stopPlaybackWatchdog();
    this.activePlaybackMode = null;
    this.clearUnmuteOverlayTimeout();
    this.showUnmuteOverlay.set(false);
    this.currentVideoPosterUrl.set('');
    this.currentImageUrl.set(playback.sourceUrl);
    this.localVideoUrl.set('');
    this.isVideoPortrait.set(false);

    if (this.videoElement) {
      this.videoElement.pause();
      this.videoElement.removeAttribute('src');
      this.videoElement.load();
    }

    this.keepAwake.enable({ useVideoFallback: true });
    this.requestFullscreenIfNeeded();

    const durationSeconds = this.getCurrentImageDurationSeconds();
    this.scheduleImageAdvance(
      durationSeconds + PlayerSessionService.IMAGE_LOAD_FALLBACK_EXTRA_SECONDS,
    );
  }

  private applyMp4Playback(playback: PlaybackSource) {
    this.destroyHls();
    this.activePlaybackMode = 'mp4';
    this.currentImageUrl.set('');
    this.localVideoUrl.set(playback.sourceUrl);

    if (this.videoElement) {
      this.videoElement.src = playback.sourceUrl;
      this.videoElement.load();
    }
  }

  private async fallbackToMp4(playback: PlaybackSource) {
    if (this.hasTriedMp4Fallback || playback.loadToken !== this.activeLoadToken) {
      return;
    }

    this.hasTriedMp4Fallback = true;
    const cachedObjectUrl = await this.tryCreateCachedObjectUrl(playback.sourceUrl, playback.loadToken);
    if (playback.loadToken !== this.activeLoadToken) {
      if (cachedObjectUrl) {
        URL.revokeObjectURL(cachedObjectUrl);
      }
      return;
    }

    if (cachedObjectUrl) {
      this.releaseCurrentObjectUrl();
      this.currentObjectUrl = cachedObjectUrl;
    }

    await this.applyPlayback({
      ...playback,
      hlsUrl: null,
      sourceUrl: cachedObjectUrl || playback.sourceUrl,
    });
  }

  private next() {
    const activeProfile = this.profile();
    if (!activeProfile?.videos?.length) {
      this.backToSelection();
      return;
    }

    if (this.isPlaylistUpdated) {
      this.isPlaylistUpdated = false;
      this.clearImageAdvanceTimer();
      this.clearUnmuteOverlayTimeout();
      this.currentVideoIndex.set(0);
      this.currentMediaType.set(null);
      this.currentImageUrl.set('');
      this.currentVideoPosterUrl.set('');
      void this.loadAndPlayMedia(0);
      return;
    }

    let nextIndex = this.currentVideoIndex() + 1;
    if (nextIndex >= activeProfile.videos.length) {
      nextIndex = 0;
    }

    if (
      nextIndex === this.currentVideoIndex() &&
      activeProfile.videos.length === 1 &&
      activeProfile.videos[0]?.mediaType === 'video' &&
      this.videoElement
    ) {
      this.videoElement.currentTime = 0;
      void this.playVideo();
      return;
    }

    this.clearImageAdvanceTimer();
    this.clearUnmuteOverlayTimeout();
    this.currentVideoIndex.set(nextIndex);
    void this.loadAndPlayMedia(nextIndex);
  }
}
