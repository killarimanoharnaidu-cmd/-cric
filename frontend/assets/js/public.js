import {
  apiRequest,
  formatDateTime,
  formatInrFromPaise,
  formatNumber,
  setAlert,
} from './api.js';
import { Hls } from './hls-vendor.js';

const pageType = document.body.dataset.publicPage || '';

function qs(id) {
  return document.getElementById(id);
}

function getSlugFromPath() {
  const parts = window.location.pathname.split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function renderStatusBadge(el, status) {
  if (!el) return;
  el.replaceChildren();
  el.className = 'status-label';
  if (status === 'live') {
    el.classList.add('status-live');
    el.appendChild(createEl('span', 'live-dot'));
    el.appendChild(document.createTextNode('LIVE'));
  } else if (status === 'paused') {
    el.classList.add('status-paused');
    el.textContent = 'PAUSED';
  } else if (status === 'ended') {
    el.classList.add('status-ended');
    el.textContent = 'ENDED';
  } else {
    el.classList.add('status-scheduled');
    el.textContent = 'SCHEDULED';
  }
}

/* =========================================================
   1. PUBLIC DIRECTORY PAGE (/)
   ========================================================= */
async function initDirectoryPage() {
  const grid = qs('publicEventsGrid');
  if (!grid) return;

  try {
    const res = await apiRequest('/api/public/events');
    const list = res.events || [];
    grid.replaceChildren();

    if (list.length === 0) {
      grid.appendChild(
        createEl(
          'p',
          'event-card-meta',
          'No public broadcasts are currently scheduled. If you received a private invite link, open it directly.',
        ),
      );
      return;
    }

    for (const ev of list) {
      const card = createEl('article', 'event-card');
      const top = createEl('div');
      const st = createEl('div');
      renderStatusBadge(st, ev.status);
      top.appendChild(st);
      top.appendChild(createEl('h2', 'event-card-title', ev.title));
      top.appendChild(
        createEl(
          'div',
          'event-card-meta tabular',
          `${formatDateTime(ev.scheduledAt)} · ${ev.priceInrPaise > 0 ? formatInrFromPaise(ev.priceInrPaise) : 'Free · Open Access'}`,
        ),
      );

      const link = createEl(
        'a',
        'btn btn-primary',
        ev.status === 'live' ? 'Watch Broadcast' : 'Open Event',
      );
      link.href = `/live/${encodeURIComponent(ev.slug)}`;
      card.append(top, link);
      grid.appendChild(card);
    }
  } catch (err) {
    grid.textContent = err.message || 'Unable to load broadcasts.';
  }
}

/* =========================================================
   2. CHECKOUT HELPER (USED BY BOTH /live/:slug & /pay/:slug)
   ========================================================= */
function bindCheckoutLogic(slug, eventInfo, gatewayInfo, onAccessGranted) {
  const form = qs('checkoutForm');
  const alertEl = qs('checkoutAlert');
  const sandboxBox = qs('sandboxVerificationBox');
  const restoreForm = qs('restoreAccessForm');
  let activeOrderId = '';
  let activeMethod = 'upi';

  if (qs('checkoutPriceDisplay')) {
    qs('checkoutPriceDisplay').textContent =
      eventInfo.priceInrPaise > 0
        ? formatInrFromPaise(eventInfo.priceInrPaise)
        : 'Free Registration';
  }

  if (qs('gatewayModeNote')) {
    qs('gatewayModeNote').textContent = gatewayInfo.isLiveConfigured
      ? `Secured via ${gatewayInfo.provider.toUpperCase()} · Verified Checkout`
      : 'Sandbox Test Gateway Active (no live bank credentials configured on server)';
  }

  const methodSelect = qs('checkoutMethod');
  if (methodSelect && Array.isArray(gatewayInfo.supportedMethods)) {
    const labels = {
      upi: 'UPI (GPay, PhonePe, Paytm, BHIM)',
      card: 'Credit / Debit Card',
      netbanking: 'Net Banking (India)',
    };
    methodSelect.replaceChildren();
    for (const m of gatewayInfo.supportedMethods) {
      const opt = createEl('option', '', labels[m] || m.toUpperCase());
      opt.value = m;
      methodSelect.appendChild(opt);
    }
  }

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const viewerName = qs('checkoutName').value.trim();
      const viewerEmail = qs('checkoutEmail').value.trim();
      const viewerPhone = qs('checkoutPhone')?.value.trim() || '';
      activeMethod = qs('checkoutMethod').value;

      if (eventInfo.priceInrPaise <= 0) {
        await apiRequest(`/api/public/events/${encodeURIComponent(slug)}/free-access`, {
          method: 'POST',
          body: JSON.stringify({ viewerName, viewerEmail }),
        });
        onAccessGranted();
        return;
      }

      const res = await apiRequest(`/api/public/events/${encodeURIComponent(slug)}/checkout`, {
        method: 'POST',
        body: JSON.stringify({
          viewerName,
          viewerEmail,
          viewerPhone,
          paymentMethod: activeMethod,
        }),
      });

      if (res.alreadyPaid) {
        onAccessGranted();
        return;
      }

      activeOrderId = res.order.gatewayOrderId;
      if (res.order.provider === 'sandbox') {
        sandboxBox?.classList.remove('hidden');
        if (qs('sandboxOrderId')) {
          qs('sandboxOrderId').textContent = activeOrderId;
        }
        setAlert(
          alertEl,
          'Order created. Complete webhook verification below to unlock stream access.',
          'warning',
        );
      } else {
        setAlert(
          alertEl,
          `Order ${activeOrderId} created with ${res.order.provider}. Awaiting gateway webhook confirmation.`,
          'success',
        );
      }
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('sandboxPaySuccessBtn')?.addEventListener('click', async () => {
    if (!activeOrderId) return;
    setAlert(alertEl, '');
    try {
      const res = await apiRequest(
        `/api/public/events/${encodeURIComponent(slug)}/sandbox-complete`,
        {
          method: 'POST',
          body: JSON.stringify({
            gatewayOrderId: activeOrderId,
            outcome: 'paid',
            paymentMethod: activeMethod,
          }),
        },
      );
      if (res.status === 'paid') {
        setAlert(alertEl, 'Payment verified by server webhook. Unlocking broadcast...', 'success');
        onAccessGranted();
      }
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('sandboxPayFailBtn')?.addEventListener('click', async () => {
    if (!activeOrderId) return;
    try {
      await apiRequest(`/api/public/events/${encodeURIComponent(slug)}/sandbox-complete`, {
        method: 'POST',
        body: JSON.stringify({
          gatewayOrderId: activeOrderId,
          outcome: 'failed',
          paymentMethod: activeMethod,
        }),
      });
      setAlert(alertEl, 'Payment failed. No access granted.', 'error');
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  restoreForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest(`/api/public/events/${encodeURIComponent(slug)}/restore-access`, {
        method: 'POST',
        body: JSON.stringify({
          viewerEmail: qs('restoreEmail').value.trim(),
        }),
      });
      onAccessGranted();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });
}

/* =========================================================
   3. PUBLIC PAYMENT PAGE (/pay/:slug)
   ========================================================= */
async function initPaymentPage() {
  const slug = getSlugFromPath();
  if (!slug) return;
  try {
    const data = await apiRequest(`/api/public/events/${encodeURIComponent(slug)}`);
    qs('payEventTitle').textContent = data.event.title;
    qs('payEventSchedule').textContent = formatDateTime(data.event.scheduledAt);
    qs('backToEventLink').href = `/live/${encodeURIComponent(slug)}`;

    if (data.access.hasAccess) {
      window.location.href = `/live/${encodeURIComponent(slug)}`;
      return;
    }

    bindCheckoutLogic(slug, data.event, data.paymentGateway, () => {
      window.location.href = `/live/${encodeURIComponent(slug)}`;
    });
  } catch (err) {
    setAlert(qs('checkoutAlert'), err.message, 'error');
  }
}

/* =========================================================
   4. PUBLIC VIEWER PAGE (/live/:slug)
   ========================================================= */
async function initViewerPage() {
  const slug = getSlugFromPath();
  if (!slug) return;

  const videoEl = qs('viewerVideo');
  const imageEl = qs('viewerImage');
  const overlayEl = qs('playerOverlay');
  const overlayHeading = qs('overlayHeading');
  const overlaySub = qs('overlaySub');
  const checkoutSection = qs('viewerCheckoutSection');
  const playerSection = qs('viewerPlayerSection');

  let currentEvent = null;
  let currentSettings = null;
  let hasAccess = false;
  let hlsInstance = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let chunkQueue = [];
  let activeMimeType = 'video/webm;codecs=vp8';
  let playbackModeActive = '';
  let activeSessionId = '';
  let receivedChunkCount = 0;
  let fallbackTimer = null;
  let hlsRetryTimer = null;
  let liveHttpFallbackUrl = '';
  let latestPlaybackToken = '';
  let ws = null;
  let sseSource = null;
  let heartbeatTimer = null;
  let statusPollTimer = null;
  let tokenRefreshTimer = null;

  // Prevent right-click download prompt on video element
  videoEl?.addEventListener('contextmenu', (e) => e.preventDefault());

  // Only dismiss overlay once video frames are actually ready to render
  videoEl?.addEventListener('playing', () => {
    if (currentEvent?.status === 'live') {
      hideOverlay();
    }
  });
  videoEl?.addEventListener('canplay', () => {
    if (currentEvent?.status === 'live' && playbackModeActive) {
      hideOverlay();
    }
  });

  function showOverlay(title, subtitle) {
    overlayHeading.textContent = title;
    overlaySub.textContent = subtitle;
    overlayEl.classList.remove('hidden');
  }

  function hideOverlay() {
    overlayEl.classList.add('hidden');
  }

  async function safeAutoplayVideo() {
    if (!videoEl) return;
    try {
      await videoEl.play();
    } catch (err) {
      if (err && err.name === 'NotAllowedError') {
        videoEl.muted = true;
        const muteBtn = qs('playerMuteBtn');
        if (muteBtn) muteBtn.textContent = 'Unmute';
        try {
          await videoEl.play();
        } catch {
          // wait for user click
        }
      }
    }
  }

  function destroyHls() {
    if (hlsRetryTimer) {
      clearTimeout(hlsRetryTimer);
      hlsRetryTimer = null;
    }
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // ignore
      }
      hlsInstance = null;
    }
  }

  function resetMediaSource() {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    chunkQueue = [];
    sourceBuffer = null;
    receivedChunkCount = 0;
    if (mediaSource) {
      try {
        if (mediaSource.readyState === 'open') {
          mediaSource.endOfStream();
        }
      } catch {
        // ignore
      }
      mediaSource = null;
    }
    if (videoEl.src && videoEl.src.startsWith('blob:')) {
      URL.revokeObjectURL(videoEl.src);
    }
    videoEl.removeAttribute('src');
  }

  function teardownPlayers() {
    destroyHls();
    resetMediaSource();
    playbackModeActive = '';
    activeSessionId = '';
    if (videoEl) {
      videoEl.pause();
      videoEl.load();
    }
  }

  function activateHttpLiveFallback() {
    if (!hasAccess || currentEvent?.status !== 'live' || currentEvent?.activeBroadcastMode !== 'screen') {
      return;
    }
    if (!liveHttpFallbackUrl) return;
    destroyHls();
    resetMediaSource();
    playbackModeActive = 'http_live';
    imageEl.classList.add('hidden');
    videoEl.classList.remove('hidden');
    videoEl.src = liveHttpFallbackUrl;
    safeAutoplayVideo();
  }

  function startHlsPlayback(hlsUrl, sessionId) {
    if (!hlsUrl || !videoEl) return;
    destroyHls();
    resetMediaSource();
    playbackModeActive = 'hls';
    activeSessionId = sessionId || '';
    imageEl.classList.add('hidden');
    videoEl.classList.remove('hidden');
    showOverlay('Connecting to Live Video', 'Loading real-time HLS stream segments...');

    if (Hls && Hls.isSupported()) {
      const hls = new Hls({
        lowLatencyMode: true,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 5,
        maxLiveSyncPlaybackRate: 1.5,
        enableWorker: true,
      });
      hlsInstance = hls;

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        safeAutoplayVideo();
      });

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        if (currentEvent?.status === 'live' && videoEl.readyState >= 2) {
          hideOverlay();
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (currentEvent?.status === 'live') {
            showOverlay('Buffering Live Video', 'Reconnecting to live stream manifest...');
            if (hlsRetryTimer) clearTimeout(hlsRetryTimer);
            hlsRetryTimer = window.setTimeout(() => {
              if (currentEvent?.status === 'live') {
                syncMediaPresentation();
              }
            }, 1500);
          }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          destroyHls();
          if (currentEvent?.status === 'live') {
            activateHttpLiveFallback();
          }
        }
      });

      hls.loadSource(hlsUrl);
      hls.attachMedia(videoEl);
      return;
    }

    if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = hlsUrl;
      safeAutoplayVideo();
      return;
    }

    activateHttpLiveFallback();
  }

  function setupLiveMsePipeline(preferredMime) {
    if (playbackModeActive === 'hls') return;
    const requestedMime = preferredMime || activeMimeType;
    if (!window.MediaSource) {
      activateHttpLiveFallback();
      return;
    }

    destroyHls();
    resetMediaSource();
    playbackModeActive = 'mse';
    activeMimeType = requestedMime;
    mediaSource = new MediaSource();
    videoEl.src = URL.createObjectURL(mediaSource);

    mediaSource.addEventListener('sourceopen', () => {
      const candidates = [
        activeMimeType,
        'video/webm;codecs=vp8',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9,opus',
        'video/webm',
      ];
      const mime = candidates.find((c) => c && MediaSource.isTypeSupported(c)) || 'video/webm';
      try {
        sourceBuffer = mediaSource.addSourceBuffer(mime);
        sourceBuffer.mode = 'sequence';
        sourceBuffer.addEventListener('updateend', flushChunkQueue);
        flushChunkQueue();
      } catch {
        activateHttpLiveFallback();
      }
    });

    if (fallbackTimer) clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      if (
        receivedChunkCount === 0 &&
        hasAccess &&
        currentEvent?.status === 'live' &&
        currentEvent?.activeBroadcastMode === 'screen' &&
        playbackModeActive === 'mse' &&
        liveHttpFallbackUrl
      ) {
        activateHttpLiveFallback();
      }
    }, 4000);

    safeAutoplayVideo();
  }

  function flushChunkQueue() {
    if (!sourceBuffer || sourceBuffer.updating || chunkQueue.length === 0) return;
    const next = chunkQueue.shift();
    try {
      sourceBuffer.appendBuffer(next);
    } catch {
      chunkQueue = [];
      if (liveHttpFallbackUrl) {
        activateHttpLiveFallback();
      }
    }
  }

  function appendLiveChunk(arrayBuffer) {
    if (playbackModeActive === 'hls' || playbackModeActive === 'http_live') return;
    if (currentEvent?.hlsReady || currentEvent?.playbackAvailable) return;
    receivedChunkCount += 1;
    if (!mediaSource) {
      setupLiveMsePipeline(activeMimeType);
    }
    chunkQueue.push(new Uint8Array(arrayBuffer));
    flushChunkQueue();
    if (videoEl.paused) {
      safeAutoplayVideo();
    }
  }

  async function refreshPlaybackToken(mediaId) {
    const tokenRes = await apiRequest(
      `/api/public/events/${encodeURIComponent(slug)}/playback-token`,
      {
        method: 'POST',
        body: JSON.stringify(mediaId ? { mediaId } : {}),
      },
    );
    if (tokenRes.playbackToken) {
      latestPlaybackToken = tokenRes.playbackToken;
    }
    if (tokenRes.liveStreamUrl) {
      liveHttpFallbackUrl = tokenRes.liveStreamUrl;
    }
    if (tokenRes.ingest?.mimeType) {
      activeMimeType = tokenRes.ingest.mimeType;
    }
    if (tokenRes.broadcastSessionId && currentEvent) {
      currentEvent.broadcastSessionId = tokenRes.broadcastSessionId;
    }
    if (tokenRes.publishingStatus && currentEvent) {
      currentEvent.publishingStatus = tokenRes.publishingStatus;
    }
    if (typeof tokenRes.hlsReady === 'boolean' && currentEvent) {
      currentEvent.hlsReady = tokenRes.hlsReady;
    }
    return tokenRes;
  }

  function startTokenAutoRefresh() {
    if (tokenRefreshTimer) clearInterval(tokenRefreshTimer);
    tokenRefreshTimer = window.setInterval(async () => {
      if (!hasAccess || !currentEvent || currentEvent.status === 'ended') return;
      try {
        await refreshPlaybackToken(currentEvent.activeMediaId || undefined);
      } catch {
        // ignore transient refresh failure
      }
    }, 60_000);
  }

  async function syncMediaPresentation() {
    if (!hasAccess || !currentEvent) return;

    if (currentEvent.status === 'scheduled') {
      teardownPlayers();
      imageEl.classList.add('hidden');
      videoEl.classList.add('hidden');
      showOverlay(
        'Broadcast Scheduled',
        `Scheduled to begin on ${formatDateTime(currentEvent.scheduledAt)}. Keep this tab open to watch automatically.`,
      );
      return;
    }

    if (currentEvent.status === 'paused') {
      teardownPlayers();
      showOverlay('Broadcast Paused', 'The broadcaster has temporarily paused the stream.');
      return;
    }

    if (currentEvent.status === 'ended') {
      teardownPlayers();
      if (tokenRefreshTimer) {
        clearInterval(tokenRefreshTimer);
        tokenRefreshTimer = null;
      }
      imageEl.classList.add('hidden');
      videoEl.classList.add('hidden');
      showOverlay('Broadcast Ended', 'This live event has concluded.');
      return;
    }

    // LIVE STATE
    let tokenRes;
    try {
      tokenRes = await refreshPlaybackToken(currentEvent.activeMediaId || undefined);
    } catch (err) {
      showOverlay('Awaiting Playback Authorization', err.message || 'Checking stream authorization...');
      return;
    }

    if (currentEvent.activeBroadcastMode === 'image' && currentEvent.activeMediaId) {
      teardownPlayers();
      videoEl.classList.add('hidden');
      imageEl.classList.remove('hidden');
      imageEl.src = tokenRes.mediaStreamUrl;
      hideOverlay();
      return;
    }

    if (currentEvent.activeBroadcastMode === 'video' && currentEvent.activeMediaId) {
      teardownPlayers();
      imageEl.classList.add('hidden');
      videoEl.classList.remove('hidden');
      videoEl.src = tokenRes.mediaStreamUrl;
      if (currentEvent.mediaPositionSec > 0) {
        videoEl.currentTime = currentEvent.mediaPositionSec;
      }
      if (currentEvent.mediaPlaybackState === 'paused') {
        videoEl.pause();
      } else {
        await safeAutoplayVideo();
      }
      hideOverlay();
      return;
    }

    if (currentEvent.activeBroadcastMode === 'screen') {
      imageEl.classList.add('hidden');
      videoEl.classList.remove('hidden');

      if (tokenRes.externalHlsUrl) {
        if (playbackModeActive === 'hls' && activeSessionId === (tokenRes.broadcastSessionId || 'ext')) {
          return;
        }
        startHlsPlayback(tokenRes.externalHlsUrl, tokenRes.broadcastSessionId || 'ext');
        return;
      }

      if ((tokenRes.hlsReady || currentEvent.hlsReady || tokenRes.playbackAvailable) && tokenRes.hlsPlaylistUrl) {
        if (
          playbackModeActive === 'hls' &&
          hlsInstance &&
          activeSessionId === tokenRes.broadcastSessionId
        ) {
          return;
        }
        startHlsPlayback(tokenRes.hlsPlaylistUrl, tokenRes.broadcastSessionId);
        return;
      }

      if (currentEvent.publishingStatus === 'disconnected') {
        showOverlay('Broadcaster Signal Interrupted', 'Waiting for the broadcaster to reconnect...');
      } else {
        showOverlay('Preparing Live Video', 'Broadcaster is live — initializing video stream...');
      }

      if (hlsRetryTimer) clearTimeout(hlsRetryTimer);
      hlsRetryTimer = window.setTimeout(() => {
        if (currentEvent?.status === 'live' && currentEvent?.activeBroadcastMode === 'screen') {
          syncMediaPresentation();
        }
      }, 1500);
      return;
    }

    showOverlay('Broadcaster Preparing Feed', 'Stand by — the live feed will appear shortly.');
  }

  function applyLiveStateUpdate(state, mimeOverride) {
    if (!state) return;
    if (mimeOverride || state.mimeType) {
      activeMimeType = mimeOverride || state.mimeType;
    }
    const prevStatus = currentEvent?.status;
    const prevMode = currentEvent?.activeBroadcastMode;
    const prevMedia = currentEvent?.activeMediaId;
    const prevPlayback = currentEvent?.mediaPlaybackState;
    const prevHlsReady = Boolean(currentEvent?.hlsReady);
    const prevSessionId = currentEvent?.broadcastSessionId || '';
    const prevPubStatus = currentEvent?.publishingStatus || '';

    currentEvent = { ...currentEvent, ...state };
    renderStatusBadge(qs('eventStatusBadge'), currentEvent.status);

    if (typeof state.concurrentViewers === 'number') {
      qs('viewerCountNumber').textContent = `${formatNumber(state.concurrentViewers)} watching`;
    }

    const hlsBecameReady = !prevHlsReady && Boolean(currentEvent.hlsReady);
    const sessionChanged =
      Boolean(currentEvent.broadcastSessionId) && prevSessionId !== currentEvent.broadcastSessionId;
    const pubChanged = prevPubStatus !== (currentEvent.publishingStatus || '');

    const activePlayerHealthy =
      playbackModeActive === 'hls' || mediaSource !== null || playbackModeActive === 'http_live';

    const unchangedScreenLive =
      prevStatus === 'live' &&
      currentEvent.status === 'live' &&
      prevMode === 'screen' &&
      currentEvent.activeBroadcastMode === 'screen' &&
      !hlsBecameReady &&
      !sessionChanged &&
      !pubChanged &&
      activePlayerHealthy;

    const unchangedMedia =
      prevStatus === currentEvent.status &&
      prevMode === currentEvent.activeBroadcastMode &&
      prevMedia === currentEvent.activeMediaId &&
      prevPlayback === currentEvent.mediaPlaybackState &&
      !hlsBecameReady &&
      !sessionChanged &&
      !pubChanged;

    if (!unchangedScreenLive && !unchangedMedia) {
      syncMediaPresentation();
    }
  }

  function connectViewerSse() {
    if (typeof EventSource === 'undefined') return;
    if (sseSource) {
      try {
        sseSource.close();
      } catch {
        // ignore
      }
    }
    sseSource = new EventSource(`/api/public/events/${encodeURIComponent(slug)}/stream-events`);
    sseSource.addEventListener('state', (evt) => {
      try {
        const state = JSON.parse(evt.data);
        applyLiveStateUpdate(state, state.mimeType);
      } catch {
        // ignore malformed SSE payload
      }
    });
  }

  function connectViewerWebSocket() {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenQuery = latestPlaybackToken
      ? `&token=${encodeURIComponent(latestPlaybackToken)}`
      : '';
    ws = new WebSocket(
      `${wsProto}//${window.location.host}/ws/live?slug=${encodeURIComponent(slug)}${tokenQuery}`,
    );
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat' }));
        }
      }, 15_000);
    });

    ws.addEventListener('message', (evt) => {
      if (evt.data instanceof ArrayBuffer) {
        if (
          hasAccess &&
          currentEvent?.status === 'live' &&
          currentEvent?.activeBroadcastMode === 'screen' &&
          playbackModeActive !== 'hls' &&
          !currentEvent?.hlsReady
        ) {
          appendLiveChunk(evt.data);
        }
        return;
      }

      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'viewer:count') {
          qs('viewerCountNumber').textContent = `${formatNumber(msg.viewerCount)} watching`;
        } else if (msg.type === 'stream:meta' && msg.mimeType) {
          activeMimeType = msg.mimeType;
        } else if (msg.type === 'init') {
          qs('viewerCountNumber').textContent = `${formatNumber(msg.viewerCount)} watching`;
          if (msg.state) {
            applyLiveStateUpdate(msg.state, msg.state.mimeType);
          }
        } else if (msg.type === 'broadcast:state' && msg.state) {
          applyLiveStateUpdate(msg.state, msg.state.mimeType);
        } else if (msg.type === 'access:revoked') {
          hasAccess = false;
          teardownPlayers();
          playerSection.classList.add('hidden');
          checkoutSection.classList.remove('hidden');
          setAlert(qs('checkoutAlert'), msg.reason || 'Access revoked by administrator.', 'error');
        } else if (msg.type === 'broadcast:shutdown') {
          currentEvent.status = 'ended';
          renderStatusBadge(qs('eventStatusBadge'), 'ended');
          syncMediaPresentation();
        }
      } catch {
        // ignore
      }
    });

    ws.addEventListener('close', () => {
      if (currentEvent?.status !== 'ended') {
        window.setTimeout(connectViewerWebSocket, 3000);
      }
    });
  }

  function bindPlayerControls() {
    const playPauseBtn = qs('playerPlayPauseBtn');
    const muteBtn = qs('playerMuteBtn');
    const volumeSlider = qs('playerVolumeSlider');
    const pipBtn = qs('playerPipBtn');
    const fsBtn = qs('playerFullscreenBtn');
    const qualitySelect = qs('playerQualitySelect');

    if (!currentSettings?.allowViewerPause) {
      playPauseBtn?.classList.add('hidden');
    }
    if (!currentSettings?.allowPip || !document.pictureInPictureEnabled) {
      pipBtn?.classList.add('hidden');
    }
    if (!currentSettings?.allowQualitySwitch) {
      qualitySelect?.classList.add('hidden');
    }

    playPauseBtn?.addEventListener('click', () => {
      if (videoEl.paused) {
        safeAutoplayVideo();
        playPauseBtn.textContent = 'Pause';
      } else {
        videoEl.pause();
        playPauseBtn.textContent = 'Play';
      }
    });

    muteBtn?.addEventListener('click', () => {
      videoEl.muted = !videoEl.muted;
      muteBtn.textContent = videoEl.muted ? 'Unmute' : 'Mute';
    });

    volumeSlider?.addEventListener('input', () => {
      videoEl.volume = Number(volumeSlider.value);
      videoEl.muted = videoEl.volume === 0;
      muteBtn.textContent = videoEl.muted ? 'Unmute' : 'Mute';
    });

    pipBtn?.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else if (videoEl.readyState >= 1) {
          await videoEl.requestPictureInPicture();
        }
      } catch {
        // ignore if PiP unavailable on active media state
      }
    });

    fsBtn?.addEventListener('click', () => {
      const stage = qs('playerStage');
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else {
        stage?.requestFullscreen().catch(() => {});
      }
    });
  }

  async function pollFallbackStatus() {
    const wsOpen = ws && ws.readyState === WebSocket.OPEN;
    const sseOpen = sseSource && sseSource.readyState === EventSource.OPEN;
    if (wsOpen && sseOpen) return;
    try {
      const res = await apiRequest(`/api/public/events/${encodeURIComponent(slug)}/live-status`);
      if (res.viewerCount !== undefined) {
        qs('viewerCountNumber').textContent = `${formatNumber(res.viewerCount)} watching`;
      }
      if (res.state) {
        applyLiveStateUpdate(res.state, res.state.mimeType);
      }
    } catch {
      // ignore
    }
  }

  async function loadInitialEvent() {
    try {
      const data = await apiRequest(`/api/public/events/${encodeURIComponent(slug)}`);
      currentEvent = data.event;
      currentSettings = data.playerSettings;
      hasAccess = data.access.hasAccess;

      qs('publicEventTitle').textContent = currentEvent.title;
      qs('publicEventDesc').textContent = currentEvent.description;
      qs('viewerCountNumber').textContent = `${formatNumber(currentEvent.concurrentViewers)} watching`;
      renderStatusBadge(qs('eventStatusBadge'), currentEvent.status);

      if (currentSettings.watermarkText) {
        qs('playerWatermark').textContent = currentSettings.watermarkText;
      }

      if (hasAccess) {
        checkoutSection.classList.add('hidden');
        playerSection.classList.remove('hidden');
        bindPlayerControls();
        if (currentEvent.status !== 'ended') {
          try {
            await refreshPlaybackToken(currentEvent.activeMediaId || undefined);
          } catch {
            // handled in syncMediaPresentation
          }
          startTokenAutoRefresh();
        }
        await syncMediaPresentation();
      } else {
        playerSection.classList.add('hidden');
        checkoutSection.classList.remove('hidden');
        bindCheckoutLogic(slug, currentEvent, data.paymentGateway, async () => {
          await loadInitialEvent();
        });
      }

      connectViewerSse();
      connectViewerWebSocket();
      if (!statusPollTimer) {
        statusPollTimer = window.setInterval(pollFallbackStatus, 5000);
      }
    } catch (err) {
      qs('publicEventTitle').textContent = 'Broadcast Unavailable';
      qs('publicEventDesc').textContent = err.message;
    }
  }

  window.addEventListener('beforeunload', () => {
    teardownPlayers();
    if (sseSource) sseSource.close();
    if (ws) ws.close();
    if (tokenRefreshTimer) clearInterval(tokenRefreshTimer);
    if (statusPollTimer) clearInterval(statusPollTimer);
  });

  await loadInitialEvent();
}

if (pageType === 'directory') initDirectoryPage();
else if (pageType === 'payment') initPaymentPage();
else if (pageType === 'event') initViewerPage();
