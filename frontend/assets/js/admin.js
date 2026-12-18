import {
  apiRequest,
  formatBytes,
  formatDateTime,
  formatInrFromPaise,
  formatNumber,
  renderSvgMarkupSafely,
  setAlert,
} from './api.js';
import { signInOwnerWithGoogle } from './firebase-client.js';

const pageType = document.body.dataset.adminPage || '';

function qs(id) {
  return document.getElementById(id);
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function buildStatusNode(status) {
  const span = createEl('span', 'status-text');
  if (status === 'live') {
    span.classList.add('status-live');
    span.appendChild(createEl('span', 'live-dot'));
    span.appendChild(document.createTextNode('LIVE'));
  } else if (status === 'paid' || status === 'active') {
    span.classList.add('status-success');
    span.textContent = status.toUpperCase();
  } else if (status === 'paused' || status === 'pending') {
    span.classList.add('status-warning');
    span.textContent = status.toUpperCase();
  } else if (status === 'failed' || status === 'revoked' || status === 'refunded') {
    span.classList.add('status-danger');
    span.textContent = status.toUpperCase();
  } else {
    span.classList.add('status-muted');
    span.textContent = String(status || 'unknown').toUpperCase();
  }
  return span;
}

function bindShellControls(admin) {
  const ownerEmailEl = qs('ownerEmailDisplay');
  if (ownerEmailEl && admin) {
    ownerEmailEl.textContent = admin.email;
  }

  const menuBtn = qs('mobileMenuBtn');
  const sidebar = qs('adminSidebar');
  if (menuBtn && sidebar) {
    menuBtn.addEventListener('click', () => {
      sidebar.classList.toggle('open');
    });
  }

  const logoutBtn = qs('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        await apiRequest('/api/admin/auth/logout', { method: 'POST' });
      } finally {
        window.location.href = '/admin';
      }
    });
  }

  const emergencyBtn = qs('emergencyShutdownBtn');
  if (emergencyBtn) {
    emergencyBtn.addEventListener('click', async () => {
      const confirmed = window.confirm(
        'Emergency Shutdown will immediately terminate ALL live broadcasts and disable public access. Continue?',
      );
      if (!confirmed) return;
      try {
        const res = await apiRequest('/api/admin/events/emergency-shutdown', {
          method: 'POST',
        });
        setAlert(
          qs('globalAlert'),
          `Emergency shutdown completed. Terminated ${res.shutdownCount} live broadcast(s).`,
          'warning',
        );
        window.setTimeout(() => window.location.reload(), 1200);
      } catch (err) {
        setAlert(qs('globalAlert'), err.message, 'error');
      }
    });
  }
}

async function ensureAdminAuthenticated() {
  const status = await apiRequest('/api/admin/auth/status');
  if (!status.authenticated) {
    window.location.href = '/admin';
    return null;
  }
  bindShellControls(status.admin);
  return status.admin;
}

/* =========================================================
   1. LOGIN / FIRST-RUN OWNER CLAIM / 2FA PAGE
   ========================================================= */
async function initLoginPage() {
  const alertEl = qs('authAlert');
  const claimForm = qs('claimForm');
  const loginForm = qs('loginForm');
  const twoFaForm = qs('twoFaForm');
  const claimQrSection = qs('claimQrSection');
  const googleSignInBtn = qs('googleSignInBtn');

  let challengeToken = '';

  try {
    const status = await apiRequest('/api/admin/auth/status');
    if (status.authenticated) {
      window.location.href = '/admin/dashboard';
      return;
    }

    if (status.ownerEmailHint) {
      const claimEmail = qs('claimEmail');
      const loginEmail = qs('loginEmail');
      if (claimEmail) claimEmail.value = status.ownerEmailHint;
      if (loginEmail) loginEmail.value = status.ownerEmailHint;
    }

    if (status.needsSetup) {
      claimForm?.classList.remove('hidden');
      loginForm?.classList.add('hidden');
    } else {
      loginForm?.classList.remove('hidden');
      claimForm?.classList.add('hidden');
    }
  } catch (err) {
    setAlert(alertEl, err.message, 'error');
  }

  claimForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const res = await apiRequest('/api/admin/auth/claim', {
        method: 'POST',
        body: JSON.stringify({
          displayName: qs('claimDisplayName').value.trim(),
          email: qs('claimEmail').value.trim(),
          password: qs('claimPassword').value,
        }),
      });
      if (res.twoFactorSetup) {
        claimForm.classList.add('hidden');
        claimQrSection?.classList.remove('hidden');
        renderSvgMarkupSafely(qs('claimQrBox'), res.twoFactorSetup.qrSvg);
        qs('claimTotpSecret').textContent = res.twoFactorSetup.secret;
      } else {
        window.location.href = '/admin/dashboard';
      }
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('claimEnable2faForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest('/api/admin/auth/2fa/enable', {
        method: 'POST',
        body: JSON.stringify({ code: qs('claimTotpCode').value.trim() }),
      });
      window.location.href = '/admin/dashboard';
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('skipClaim2faBtn')?.addEventListener('click', () => {
    window.location.href = '/admin/dashboard';
  });

  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const res = await apiRequest('/api/admin/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: qs('loginEmail').value.trim(),
          password: qs('loginPassword').value,
        }),
      });

      if (res.requires2fa) {
        challengeToken = res.challengeToken;
        loginForm.classList.add('hidden');
        twoFaForm?.classList.remove('hidden');
        qs('twoFaCode')?.focus();
      } else if (res.authenticated) {
        window.location.href = '/admin/dashboard';
      }
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  twoFaForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const res = await apiRequest('/api/admin/auth/verify-2fa', {
        method: 'POST',
        body: JSON.stringify({
          challengeToken,
          code: qs('twoFaCode').value.trim(),
        }),
      });
      if (res.authenticated) {
        window.location.href = '/admin/dashboard';
      }
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  googleSignInBtn?.addEventListener('click', async () => {
    setAlert(alertEl, '');
    try {
      const idToken = await signInOwnerWithGoogle();
      const res = await apiRequest('/api/admin/auth/firebase', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.requires2fa) {
        challengeToken = res.challengeToken;
        loginForm?.classList.add('hidden');
        claimForm?.classList.add('hidden');
        twoFaForm?.classList.remove('hidden');
      } else if (res.authenticated) {
        window.location.href = '/admin/dashboard';
      }
    } catch (err) {
      setAlert(alertEl, err.message || 'Google sign-in failed.', 'error');
    }
  });
}

/* =========================================================
   2. DASHBOARD (OVERVIEW + VIEWERS + ANALYTICS)
   ========================================================= */
async function initDashboardPage() {
  const admin = await ensureAdminAuthenticated();
  if (!admin) return;

  async function refreshOverview() {
    try {
      const [overview, eventsRes] = await Promise.all([
        apiRequest('/api/admin/overview'),
        apiRequest('/api/admin/events'),
      ]);

      qs('kpiConcurrent').textContent = formatNumber(overview.concurrentViewers);
      qs('kpiRevenue').textContent = formatInrFromPaise(
        overview.payments?.totalRevenuePaise || 0,
      );
      qs('kpiPaidViewers').textContent = formatNumber(
        overview.access?.activeAccessCount || 0,
      );
      qs('kpiLiveEvents').textContent = `${formatNumber(overview.liveEvents)} / ${formatNumber(overview.totalEvents)}`;

      qs('gatewayStatusMeta').textContent = overview.gateway?.isLiveConfigured
        ? `Live Gateway: ${overview.gateway.provider.toUpperCase()}`
        : 'Sandbox Test Gateway active (configure Razorpay/Cashfree keys for live billing)';

      renderRecentEvents(eventsRes.events || []);
      renderLiveViewersTable(overview.liveViewers || []);
      renderAnalyticsSeries(overview.analyticsSeries || []);
    } catch (err) {
      setAlert(qs('globalAlert'), err.message, 'error');
    }
  }

  function renderRecentEvents(eventList) {
    const tbody = qs('overviewEventsBody');
    if (!tbody) return;
    tbody.replaceChildren();
    if (eventList.length === 0) {
      const tr = createEl('tr');
      const td = createEl('td', '', 'No events created yet. Create your first event in Events.');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const ev of eventList.slice(0, 8)) {
      const tr = createEl('tr');
      tr.appendChild(createEl('td', '', ev.title));
      const statusTd = createEl('td');
      statusTd.appendChild(buildStatusNode(ev.status));
      tr.appendChild(statusTd);
      tr.appendChild(createEl('td', 'tabular text-right', formatNumber(ev.concurrentViewers)));
      tr.appendChild(createEl('td', 'tabular text-right', formatNumber(ev.paidViewers)));
      tr.appendChild(createEl('td', 'tabular text-right', formatInrFromPaise(ev.revenuePaise)));

      const actTd = createEl('td');
      const wrap = createEl('div', 'row-actions');
      const studioLink = createEl('a', 'btn btn-primary btn-sm', 'Open Studio');
      studioLink.href = `/admin/live-studio?eventId=${ev.id}`;
      const copyBtn = createEl('button', 'btn btn-secondary btn-sm', 'Copy Link');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        const url = `${window.location.origin}/live/${ev.slug}`;
        navigator.clipboard?.writeText(url);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy Link';
        }, 1500);
      });
      wrap.append(studioLink, copyBtn);
      actTd.appendChild(wrap);
      tr.appendChild(actTd);
      tbody.appendChild(tr);
    }
  }

  function renderLiveViewersTable(viewers) {
    const tbody = qs('liveViewersBody');
    if (!tbody) return;
    tbody.replaceChildren();
    if (viewers.length === 0) {
      const tr = createEl('tr');
      const td = createEl('td', '', 'No viewers currently connected to any live stream.');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const v of viewers) {
      const tr = createEl('tr');
      tr.appendChild(createEl('td', '', v.viewerEmail));
      tr.appendChild(createEl('td', 'tabular', v.slug));
      tr.appendChild(createEl('td', 'tabular', v.ipAddress));
      tr.appendChild(createEl('td', 'tabular', formatDateTime(v.connectedAt)));
      const stTd = createEl('td');
      stTd.appendChild(buildStatusNode('active'));
      tr.appendChild(stTd);
      tbody.appendChild(tr);
    }
  }

  function renderAnalyticsSeries(series) {
    const barsEl = qs('analyticsBars');
    const summaryEl = qs('analyticsSummary');
    if (!barsEl || !summaryEl) return;
    barsEl.replaceChildren();

    if (series.length === 0) {
      summaryEl.textContent =
        'Analytics snapshots record every 30 seconds while viewers are watching.';
      return;
    }

    const maxConc = Math.max(1, ...series.map((s) => s.concurrentViewers));
    const peak = Math.max(...series.map((s) => s.concurrentViewers));
    const latestBw = series[series.length - 1]?.estimatedBandwidthMbps || 0;
    summaryEl.textContent = `Peak recorded concurrent viewers: ${formatNumber(peak)} · Latest egress estimate: ${formatNumber(latestBw)} Mbps`;

    for (const pt of series) {
      const bar = createEl('div', 'analytics-bar-col');
      const pct = Math.max(6, Math.round((pt.concurrentViewers / maxConc) * 100));
      bar.dataset.height = String(pct);
      bar.title = `${formatDateTime(pt.recordedAt)}: ${pt.concurrentViewers} viewers`;
      bar.style.setProperty('height', `${pct}%`);
      barsEl.appendChild(bar);
    }
  }

  await refreshOverview();

  // Connect live WebSocket monitor for zero-lag concurrent viewer updates
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const adminWs = new WebSocket(`${wsProto}//${window.location.host}/ws/admin`);
  adminWs.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'admin:viewer_counts' || msg.type === 'admin:init') {
        qs('kpiConcurrent').textContent = formatNumber(msg.totalConcurrentViewers || 0);
      }
    } catch {
      // ignore
    }
  });
}

/* =========================================================
   3. EVENTS PAGE (CREATE & MANAGE EVENTS)
   ========================================================= */
async function initEventsPage() {
  const admin = await ensureAdminAuthenticated();
  if (!admin) return;

  const alertEl = qs('globalAlert');
  const createForm = qs('createEventForm');
  const editSection = qs('editEventSection');
  const editForm = qs('editEventForm');
  let cachedOptions = null;

  function toLocalInputValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function applyOptionDefaultsToCreateForm() {
    if (!cachedOptions) return;
    if (qs('eventPriceInr')) qs('eventPriceInr').value = String(cachedOptions.defaultPriceInr ?? 0);
    if (qs('eventRequirePayment')) {
      qs('eventRequirePayment').checked = (cachedOptions.defaultPriceInr ?? 0) > 0;
    }
    if (qs('eventMaxQuality')) qs('eventMaxQuality').value = cachedOptions.defaultMaxQuality || '1080p';
    if (qs('eventAllowPip')) qs('eventAllowPip').checked = cachedOptions.defaultAllowPip !== false;
    if (qs('eventAllowQuality')) qs('eventAllowQuality').checked = cachedOptions.defaultAllowQualitySwitch !== false;
    if (qs('eventAllowViewerPause')) qs('eventAllowViewerPause').checked = cachedOptions.defaultAllowViewerPause !== false;
    if (qs('eventWatermark')) qs('eventWatermark').value = cachedOptions.defaultWatermarkText || '';
    if (qs('eventHlsOrigin')) qs('eventHlsOrigin').value = cachedOptions.defaultHlsOriginBase || '';
  }

  function openEditEvent(ev) {
    if (!editSection || !editForm) return;
    qs('editEventId').value = String(ev.id);
    qs('editEventSlugHint').textContent = `Editing /live/${ev.slug}`;
    qs('editEventTitle').value = ev.title || '';
    qs('editEventScheduledAt').value = toLocalInputValue(ev.scheduledAt);
    qs('editEventDescription').value = ev.description || '';
    qs('editEventPriceInr').value = String(Math.round((ev.priceInrPaise || 0) / 100));
    qs('editEventStatus').value = ev.status || 'scheduled';
    qs('editEventMaxQuality').value = ev.settings?.maxQuality || '1080p';
    qs('editEventHlsOrigin').value = ev.settings?.hlsOriginUrl || '';
    qs('editEventWatermark').value = ev.settings?.watermarkText || '';
    qs('editEventPublicEnabled').checked = ev.isPublicEnabled !== false;
    qs('editEventRequirePayment').checked = ev.settings?.requirePayment === true;
    qs('editEventAllowPip').checked = ev.settings?.allowPip !== false;
    qs('editEventAllowQuality').checked = ev.settings?.allowQualitySwitch !== false;
    qs('editEventAllowViewerPause').checked = ev.settings?.allowViewerPause !== false;
    editSection.classList.remove('hidden');
    editSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  qs('cancelEditEventBtn')?.addEventListener('click', () => {
    editSection?.classList.add('hidden');
  });

  async function loadEvents() {
    const [res, settingsRes] = await Promise.all([
      apiRequest('/api/admin/events'),
      apiRequest('/api/admin/settings'),
    ]);
    if (!cachedOptions && settingsRes?.options) {
      cachedOptions = settingsRes.options;
      applyOptionDefaultsToCreateForm();
    }

    const tbody = qs('eventsTableBody');
    if (!tbody) return;
    tbody.replaceChildren();

    const list = res.events || [];
    if (list.length === 0) {
      const tr = createEl('tr');
      const td = createEl('td', '', 'No events created yet. Use the form above to create one.');
      td.colSpan = 7;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const ev of list) {
      const tr = createEl('tr');
      const titleTd = createEl('td');
      titleTd.appendChild(createEl('div', '', ev.title));
      titleTd.appendChild(
        createEl('div', 'media-sub tabular', `/live/${ev.slug}`),
      );
      tr.appendChild(titleTd);

      const isPaidEvent = ev.priceInrPaise > 0 && ev.settings?.requirePayment === true;
      tr.appendChild(createEl('td', 'tabular', formatDateTime(ev.scheduledAt)));
      tr.appendChild(
        createEl(
          'td',
          'tabular text-right',
          isPaidEvent ? formatInrFromPaise(ev.priceInrPaise) : 'Free',
        ),
      );

      const stTd = createEl('td');
      stTd.appendChild(buildStatusNode(ev.status));
      tr.appendChild(stTd);

      tr.appendChild(
        createEl('td', 'tabular text-right', `${formatNumber(ev.concurrentViewers)} / ${formatNumber(ev.paidViewers)}`),
      );
      tr.appendChild(
        createEl('td', '', ev.isPublicEnabled ? 'Enabled' : 'Disabled'),
      );

      const actTd = createEl('td');
      const wrap = createEl('div', 'row-actions');

      const editBtn = createEl('button', 'btn btn-secondary btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openEditEvent(ev));

      const copyLive = createEl('button', 'btn btn-secondary btn-sm', 'Copy Live URL');
      copyLive.type = 'button';
      copyLive.addEventListener('click', () => {
        navigator.clipboard?.writeText(`${window.location.origin}/live/${ev.slug}`);
        setAlert(alertEl, `Copied public link: ${window.location.origin}/live/${ev.slug}`, 'success');
      });

      const toggleBtn = createEl(
        'button',
        'btn btn-secondary btn-sm',
        ev.isPublicEnabled ? 'Disable' : 'Enable',
      );
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', async () => {
        await apiRequest(`/api/admin/events/${ev.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isPublicEnabled: !ev.isPublicEnabled }),
        });
        await loadEvents();
      });

      const regenBtn = createEl('button', 'btn btn-secondary btn-sm', 'Rotate Link');
      regenBtn.type = 'button';
      regenBtn.addEventListener('click', async () => {
        await apiRequest(`/api/admin/events/${ev.id}/regenerate-slug`, {
          method: 'POST',
        });
        setAlert(alertEl, 'Generated new unguessable event link.', 'success');
        await loadEvents();
      });

      const studioLink = createEl('a', 'btn btn-primary btn-sm', 'Studio');
      studioLink.href = `/admin/live-studio?eventId=${ev.id}`;

      const archiveBtn = createEl('button', 'btn btn-secondary btn-sm', 'Archive');
      archiveBtn.type = 'button';
      archiveBtn.addEventListener('click', async () => {
        await apiRequest(`/api/admin/events/${ev.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'archived', isPublicEnabled: false }),
        });
        await loadEvents();
      });

      const delBtn = createEl('button', 'btn btn-danger btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete "${ev.title}" permanently?`)) return;
        await apiRequest(`/api/admin/events/${ev.id}`, { method: 'DELETE' });
        await loadEvents();
      });

      if (isPaidEvent) {
        const copyPay = createEl('button', 'btn btn-secondary btn-sm', 'Copy Checkout');
        copyPay.type = 'button';
        copyPay.addEventListener('click', () => {
          navigator.clipboard?.writeText(`${window.location.origin}/pay/${ev.slug}`);
          setAlert(alertEl, `Copied checkout link: ${window.location.origin}/pay/${ev.slug}`, 'success');
        });
        wrap.append(editBtn, copyLive, copyPay, toggleBtn, regenBtn, studioLink, archiveBtn, delBtn);
      } else {
        wrap.append(editBtn, copyLive, toggleBtn, regenBtn, studioLink, archiveBtn, delBtn);
      }
      actTd.appendChild(wrap);
      tr.appendChild(actTd);
      tbody.appendChild(tr);
    }
  }

  createForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const res = await apiRequest('/api/admin/events', {
        method: 'POST',
        body: JSON.stringify({
          title: qs('eventTitle').value.trim(),
          description: qs('eventDescription').value.trim(),
          scheduledAt: qs('eventScheduledAt').value,
          priceInr: Number(qs('eventPriceInr').value || 0),
          isPublicEnabled: qs('eventPublicEnabled').checked,
          requirePayment: qs('eventRequirePayment').checked,
          allowPip: qs('eventAllowPip').checked,
          allowQualitySwitch: qs('eventAllowQuality').checked,
          allowViewerPause: qs('eventAllowViewerPause')?.checked !== false,
          maxQuality: qs('eventMaxQuality').value,
          hlsOriginUrl: qs('eventHlsOrigin').value.trim(),
          watermarkText: qs('eventWatermark').value.trim(),
        }),
      });
      createForm.reset();
      applyOptionDefaultsToCreateForm();
      setAlert(
        alertEl,
        `Event created! Public URL: ${window.location.origin}/live/${res.event.slug}`,
        'success',
      );
      await loadEvents();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  editForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    const id = Number(qs('editEventId').value);
    try {
      await apiRequest(`/api/admin/events/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: qs('editEventTitle').value.trim(),
          description: qs('editEventDescription').value.trim(),
          scheduledAt: qs('editEventScheduledAt').value,
          priceInr: Number(qs('editEventPriceInr').value || 0),
          status: qs('editEventStatus').value,
          isPublicEnabled: qs('editEventPublicEnabled').checked,
          settings: {
            requirePayment: qs('editEventRequirePayment').checked,
            allowPip: qs('editEventAllowPip').checked,
            allowQualitySwitch: qs('editEventAllowQuality').checked,
            allowViewerPause: qs('editEventAllowViewerPause').checked,
            maxQuality: qs('editEventMaxQuality').value,
            hlsOriginUrl: qs('editEventHlsOrigin').value.trim(),
            watermarkText: qs('editEventWatermark').value.trim(),
          },
        }),
      });
      editSection?.classList.add('hidden');
      setAlert(alertEl, 'Event updated successfully.', 'success');
      await loadEvents();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  await loadEvents();
}

/* =========================================================
   4. LIVE STUDIO & MEDIA LIBRARY
   ========================================================= */
async function initLiveStudioPage() {
  const admin = await ensureAdminAuthenticated();
  if (!admin) return;

  const alertEl = qs('globalAlert');
  const eventSelect = qs('studioEventSelect');
  const previewVideo = qs('studioPreviewVideo');
  const previewImage = qs('studioPreviewImage');
  const previewEmpty = qs('studioPreviewEmpty');

  let eventsList = [];
  let mediaList = [];
  let selectedEvent = null;
  let screenStream = null;
  let activeSourceType = 'screen';
  let activeMimeType = 'video/webm;codecs=vp8,opus';
  let mediaRecorder = null;
  let ingestWs = null;
  let useHttpIngestFallback = false;
  let sentInitialHttpHeader = false;
  let reconnectTimer = null;
  let bytesSentWindow = 0;
  let bitrateTimer = null;
  let statusPollTimer = null;
  let cardAnimationFrame = null;

  const urlParams = new URLSearchParams(window.location.search);
  let targetEventId = Number(urlParams.get('eventId') || 0);

  async function refreshStudioData() {
    const [eventsRes, mediaRes] = await Promise.all([
      apiRequest('/api/admin/events'),
      apiRequest('/api/admin/media'),
    ]);
    eventsList = eventsRes.events || [];
    mediaList = mediaRes.media || [];

    eventSelect.replaceChildren();
    if (eventsList.length === 0) {
      const opt = createEl('option', '', 'No events available — create an event first');
      opt.value = '';
      eventSelect.appendChild(opt);
      selectedEvent = null;
    } else {
      for (const ev of eventsList) {
        const opt = createEl('option', '', `${ev.title} (${ev.status.toUpperCase()})`);
        opt.value = String(ev.id);
        eventSelect.appendChild(opt);
      }
      if (!targetEventId || !eventsList.some((e) => e.id === targetEventId)) {
        targetEventId = eventsList[0].id;
      }
      eventSelect.value = String(targetEventId);
      selectedEvent = eventsList.find((e) => e.id === targetEventId) || null;
    }

    updateStudioStateUi();
    renderMediaLibrary();
  }

  function syncSelectedOptionLabel() {
    if (!selectedEvent || !eventSelect) return;
    const opt = Array.from(eventSelect.options).find(
      (o) => Number(o.value) === selectedEvent.id,
    );
    if (opt) {
      opt.textContent = `${selectedEvent.title} (${selectedEvent.status.toUpperCase()})`;
    }
  }

  function updateStudioStateUi() {
    if (!selectedEvent) {
      qs('telemetryStatus').textContent = 'NONE';
      qs('telemetryMode').textContent = 'IDLE';
      qs('telemetryViewers').textContent = '0';
      return;
    }

    syncSelectedOptionLabel();
    qs('telemetryStatus').textContent = selectedEvent.status.toUpperCase();
    qs('telemetryMode').textContent = selectedEvent.activeBroadcastMode.toUpperCase();
    qs('telemetryViewers').textContent = formatNumber(selectedEvent.concurrentViewers || 0);

    const sessEl = qs('telemetrySession');
    if (sessEl) {
      const ingest = selectedEvent.ingest || {};
      const sessId = selectedEvent.broadcastSessionId || ingest.broadcastSessionId || '';
      const pubState = selectedEvent.publishingStatus || ingest.publishingStatus || 'idle';
      if (selectedEvent.status === 'live') {
        if (ingest.hlsReady || selectedEvent.hlsReady) {
          sessEl.textContent = `HLS Ready · ${sessId.slice(0, 12)}`;
        } else if (['image', 'video'].includes(selectedEvent.activeBroadcastMode)) {
          sessEl.textContent = `Media Ready · ${sessId.slice(0, 12)}`;
        } else {
          sessEl.textContent = `${pubState.toUpperCase()} · ${sessId.slice(0, 12)}`;
        }
      } else if (selectedEvent.status === 'paused') {
        sessEl.textContent = `PAUSED · ${sessId.slice(0, 12)}`;
      } else {
        sessEl.textContent = 'Idle';
      }
    }

    const goLiveBtn = qs('goLiveBtn');
    const pauseBtn = qs('pauseLiveBtn');
    const resumeBtn = qs('resumeLiveBtn');
    const endBtn = qs('endLiveBtn');

    if (goLiveBtn) {
      goLiveBtn.textContent = selectedEvent.status === 'live' ? 'Live Now' : 'Go Live';
      goLiveBtn.disabled = selectedEvent.status === 'live';
    }
    if (pauseBtn) pauseBtn.disabled = selectedEvent.status !== 'live';
    if (resumeBtn) resumeBtn.disabled = selectedEvent.status !== 'paused';
    if (endBtn) {
      endBtn.disabled = !['live', 'paused'].includes(selectedEvent.status);
    }

    const publicUrl = `${window.location.origin}/live/${selectedEvent.slug}`;
    const publicLinkEl = qs('studioPublicLink');
    if (publicLinkEl) {
      publicLinkEl.href = publicUrl;
      publicLinkEl.textContent = `/live/${selectedEvent.slug}`;
    }

    if (selectedEvent.activeBroadcastMode === 'image' && selectedEvent.activeMediaId) {
      showPreviewImage(`/api/admin/media/${selectedEvent.activeMediaId}/preview`);
    } else if (
      selectedEvent.activeBroadcastMode === 'video' &&
      selectedEvent.activeMediaId &&
      !screenStream
    ) {
      showPreviewVideoUrl(`/api/admin/media/${selectedEvent.activeMediaId}/preview`);
    } else if (screenStream) {
      showPreviewStream(screenStream);
    }
  }

  function showPreviewStream(stream) {
    previewImage.classList.add('hidden');
    previewEmpty.classList.add('hidden');
    previewVideo.classList.remove('hidden');
    if (previewVideo.srcObject !== stream) {
      previewVideo.src = '';
      previewVideo.srcObject = stream;
    }
    previewVideo.controls = false;
    previewVideo.muted = true;
    previewVideo.play().catch(() => {});
  }

  function showPreviewVideoUrl(url) {
    previewImage.classList.add('hidden');
    previewEmpty.classList.add('hidden');
    previewVideo.classList.remove('hidden');
    if (!previewVideo.src.endsWith(url)) {
      previewVideo.srcObject = null;
      previewVideo.src = url;
    }
    previewVideo.controls = true;
    previewVideo.muted = false;
  }

  function showPreviewImage(url) {
    previewVideo.classList.add('hidden');
    previewEmpty.classList.add('hidden');
    previewImage.classList.remove('hidden');
    previewImage.src = url;
  }

  function resetPreview() {
    previewVideo.srcObject = null;
    previewVideo.src = '';
    previewVideo.classList.add('hidden');
    previewImage.classList.add('hidden');
    previewEmpty.classList.remove('hidden');
  }

  function getQualityConstraints() {
    const profile = qs('studioQualitySelect').value;
    if (profile === '720p30') {
      return { width: 1280, height: 720, frameRate: 30, bitsPerSecond: 2_200_000 };
    }
    if (profile === '1080p60') {
      return { width: 1920, height: 1080, frameRate: 60, bitsPerSecond: 6_000_000 };
    }
    return { width: 1920, height: 1080, frameRate: 30, bitsPerSecond: 4_000_000 };
  }

  function pickSupportedRecorderMime(stream) {
    const hasAudio = Boolean(stream && stream.getAudioTracks().length > 0);
    const mimeCandidates = hasAudio
      ? [
          'video/webm;codecs=vp8,opus',
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=vp8',
          'video/webm;codecs=vp9',
          'video/webm',
        ]
      : [
          'video/webm;codecs=vp8',
          'video/webm;codecs=vp9',
          'video/webm',
        ];
    return mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';
  }

  async function sendHttpChunkFallback(arrayBuffer, isReset) {
    if (!selectedEvent) return;
    const response = await fetch(`/api/admin/events/${selectedEvent.id}/ingest-chunk`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Requested-With': 'BroadcastControl',
        'X-Stream-Mime': activeMimeType,
        'X-Stream-Source': activeSourceType,
        'X-Reset-Header': isReset ? 'true' : 'false',
      },
      body: arrayBuffer,
    });
    if (!response.ok) {
      throw new Error(`HTTP ingest returned ${response.status}`);
    }
  }

  function connectIngestSocket() {
    return new Promise((resolve) => {
      if (!selectedEvent) {
        resolve(false);
        return;
      }
      if (ingestWs && ingestWs.readyState === WebSocket.OPEN) {
        useHttpIngestFallback = false;
        resolve(true);
        return;
      }
      if (ingestWs) {
        try {
          ingestWs.close();
        } catch {
          // ignore
        }
      }

      activeMimeType = pickSupportedRecorderMime(screenStream);
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/ws/ingest?eventId=${selectedEvent.id}&mimeType=${encodeURIComponent(activeMimeType)}&sourceType=${encodeURIComponent(activeSourceType)}`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      ingestWs = ws;

      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          useHttpIngestFallback = true;
          qs('telemetryHealth').textContent = 'HTTPS Chunk Ingest Active';
          resolve(false);
        }
      }, 2500);

      ws.addEventListener('open', () => {
        useHttpIngestFallback = false;
        qs('telemetryHealth').textContent = 'Connected (WS Ingest Healthy)';
        ws.send(
          JSON.stringify({
            type: 'stream:config',
            mimeType: activeMimeType,
            sourceType: activeSourceType,
          }),
        );
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          useHttpIngestFallback = true;
          qs('telemetryHealth').textContent = 'HTTPS Chunk Ingest Active';
          resolve(false);
        }
      });

      ws.addEventListener('close', () => {
        if (!screenStream) {
          qs('telemetryHealth').textContent = 'Idle';
          return;
        }
        useHttpIngestFallback = true;
        qs('telemetryHealth').textContent = 'Reconnecting (HTTPS Fallback)';
        if (!reconnectTimer) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectIngestSocket();
          }, 2500);
        }
      });
    });
  }

  function startMediaRecorderPump() {
    if (!screenStream) return;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }

    const q = getQualityConstraints();
    activeMimeType = pickSupportedRecorderMime(screenStream);
    sentInitialHttpHeader = false;

    try {
      mediaRecorder = new MediaRecorder(screenStream, {
        mimeType: activeMimeType,
        videoBitsPerSecond: q.bitsPerSecond,
      });
    } catch {
      mediaRecorder = new MediaRecorder(screenStream);
    }
    activeMimeType = mediaRecorder.mimeType || activeMimeType;

    if (ingestWs && ingestWs.readyState === WebSocket.OPEN) {
      ingestWs.send(
        JSON.stringify({
          type: 'stream:config',
          mimeType: activeMimeType,
          sourceType: activeSourceType,
        }),
      );
      ingestWs.send(JSON.stringify({ type: 'reset_header' }));
    }

    mediaRecorder.addEventListener('dataavailable', async (evt) => {
      if (!evt.data || evt.data.size === 0) return;
      const buf = await evt.data.arrayBuffer();
      bytesSentWindow += buf.byteLength;

      if (ingestWs && ingestWs.readyState === WebSocket.OPEN) {
        ingestWs.send(buf);
        qs('telemetryHealth').textContent = 'Streaming (WS Live)';
      } else {
        try {
          const isReset = !sentInitialHttpHeader;
          sentInitialHttpHeader = true;
          await sendHttpChunkFallback(buf, isReset);
          qs('telemetryHealth').textContent = 'Streaming (HTTPS Relay)';
        } catch {
          qs('telemetryHealth').textContent = 'Ingest Error — Retrying';
        }
      }
    });

    mediaRecorder.start(800);
    if (!bitrateTimer) {
      bitrateTimer = window.setInterval(() => {
        const kbps = Math.round((bytesSentWindow * 8) / 1000 / 2);
        bytesSentWindow = 0;
        qs('telemetryBitrate').textContent = screenStream ? `${kbps} kbps` : '0 kbps';
      }, 2000);
    }
  }

  async function activateLiveMediaStream(stream, sourceType, label) {
    stopScreenCapture({ keepBroadcast: true });
    screenStream = stream;
    activeSourceType = sourceType;
    showPreviewStream(stream);

    const videoTrack = stream.getVideoTracks()[0];
    videoTrack?.addEventListener('ended', () => {
      stopScreenCapture();
    });

    await connectIngestSocket();
    startMediaRecorderPump();
    setAlert(
      alertEl,
      `${label} active in Studio Monitor. Click "Go Live" (or "Switch Output to Live Feed") to broadcast to viewers.`,
      'success',
    );
  }

  async function startScreenCapture() {
    setAlert(alertEl, '');
    if (!selectedEvent) {
      setAlert(alertEl, 'Create or select an event first.', 'error');
      return false;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setAlert(
        alertEl,
        'Screen sharing is unavailable in this browser context. Use "Camera / Mic" or "Studio Live Card" to broadcast.',
        'error',
      );
      return false;
    }
    try {
      const q = getQualityConstraints();
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: q.width },
          height: { ideal: q.height },
          frameRate: { ideal: q.frameRate },
        },
        audio: true,
      });
      await activateLiveMediaStream(stream, 'screen', 'Screen capture');
      return true;
    } catch (err) {
      setAlert(
        alertEl,
        `${err.message || 'Screen share permission was declined.'} You can also use "Camera / Mic" or "Studio Live Card".`,
        'error',
      );
      return false;
    }
  }

  async function startCameraCapture() {
    setAlert(alertEl, '');
    if (!selectedEvent) {
      setAlert(alertEl, 'Create or select an event first.', 'error');
      return false;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setAlert(alertEl, 'Camera/Mic capture is not supported by this browser.', 'error');
      return false;
    }
    try {
      const q = getQualityConstraints();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: q.width }, height: { ideal: q.height } },
        audio: true,
      });
      await activateLiveMediaStream(stream, 'camera', 'Camera & microphone feed');
      return true;
    } catch (err) {
      setAlert(alertEl, err.message || 'Camera/microphone permission was declined.', 'error');
      return false;
    }
  }

  async function startStudioCardCapture() {
    setAlert(alertEl, '');
    if (!selectedEvent) {
      setAlert(alertEl, 'Create or select an event first.', 'error');
      return false;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    if (!ctx || !canvas.captureStream) {
      setAlert(alertEl, 'Canvas live stream capture is unavailable in this browser.', 'error');
      return false;
    }

    const startTs = Date.now();
    const renderFrame = () => {
      const elapsedSec = Math.floor((Date.now() - startTs) / 1000);
      const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
      const secs = String(elapsedSec % 60).padStart(2, '0');
      const pulse = 0.5 + 0.5 * Math.sin(Date.now() / 500);

      ctx.fillStyle = '#0B0F17';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.strokeStyle = 'rgba(59, 130, 246, 0.25)';
      ctx.lineWidth = 2;
      ctx.strokeRect(48, 48, canvas.width - 96, canvas.height - 96);

      ctx.fillStyle = `rgba(220, 38, 38, ${0.55 + pulse * 0.45})`;
      ctx.beginPath();
      ctx.arc(96, 108, 10, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#F8FAFC';
      ctx.font = '600 24px Inter, sans-serif';
      ctx.fillText('LIVE STUDIO FEED · APEXCAST', 120, 116);

      ctx.font = '700 48px Inter, sans-serif';
      ctx.fillText((selectedEvent?.title || 'Private Live Broadcast').slice(0, 38), 96, 330);

      ctx.fillStyle = '#94A3B8';
      ctx.font = '500 24px Inter, sans-serif';
      ctx.fillText(`Stream Clock ${mins}:${secs} · Encrypted Server Relay`, 96, 390);

      ctx.fillStyle = '#3B82F6';
      ctx.fillRect(96, 440, 280, 4);

      cardAnimationFrame = window.requestAnimationFrame(renderFrame);
    };
    renderFrame();

    const stream = canvas.captureStream(30);
    await activateLiveMediaStream(stream, 'studio_card', 'Studio Live Card feed');
    return true;
  }

  function stopScreenCapture(opts = {}) {
    if (cardAnimationFrame) {
      window.cancelAnimationFrame(cardAnimationFrame);
      cardAnimationFrame = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try {
        mediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorder = null;
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    if (ingestWs) {
      try {
        ingestWs.close();
      } catch {
        // ignore
      }
      ingestWs = null;
    }
    useHttpIngestFallback = false;
    sentInitialHttpHeader = false;
    if (!opts.keepBroadcast) {
      qs('telemetryHealth').textContent = 'Idle';
      qs('telemetryBitrate').textContent = '0 kbps';
      resetPreview();
    }
  }

  async function sendBroadcastCommand(payload) {
    if (!selectedEvent) {
      setAlert(alertEl, 'Create or select an event first.', 'error');
      return false;
    }
    setAlert(alertEl, '');
    try {
      const res = await apiRequest(`/api/admin/events/${selectedEvent.id}/broadcast`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      selectedEvent = {
        ...selectedEvent,
        ...res.event,
        broadcastSessionId: res.broadcastSessionId || selectedEvent.broadcastSessionId,
        ingest: res.ingest || selectedEvent.ingest,
        publishingStatus: res.ingest?.publishingStatus || selectedEvent.publishingStatus,
        hlsReady: res.ingest?.hlsReady ?? selectedEvent.hlsReady,
      };
      const idx = eventsList.findIndex((e) => e.id === selectedEvent.id);
      if (idx >= 0) eventsList[idx] = selectedEvent;
      updateStudioStateUi();
      return true;
    } catch (err) {
      if (err.data?.code === 'EMERGENCY_SHUTDOWN_ACTIVE') {
        const confirmClear = window.confirm(
          'Emergency shutdown is currently active on the platform. Clear Emergency Shutdown and Go Live now?',
        );
        if (confirmClear) {
          return sendBroadcastCommand({ ...payload, clearEmergencyShutdown: true });
        }
      }
      setAlert(alertEl, err.message || 'Broadcast command failed.', 'error');
      return false;
    }
  }

  async function pollBroadcastStatus() {
    if (!selectedEvent) return;
    try {
      const res = await apiRequest(`/api/admin/events/${selectedEvent.id}/broadcast-status`);
      if (res.event) {
        selectedEvent = {
          ...selectedEvent,
          ...res.event,
          concurrentViewers: res.concurrentViewers,
          broadcastSessionId: res.broadcastSessionId,
          publishingStatus: res.publishingStatus,
          hlsReady: res.hlsReady,
          ingest: res.ingest,
        };
        updateStudioStateUi();
        if (res.ingest?.ingestConnected && !screenStream) {
          qs('telemetryHealth').textContent = 'Ingest Connected';
        }
        if (res.ingest?.lastError) {
          setAlert(alertEl, `Streaming Warning: ${res.ingest.lastError}`, 'warning');
        }
      }
    } catch {
      // ignore transient poll failures
    }
  }

  function renderMediaLibrary() {
    const container = qs('mediaLibraryList');
    if (!container) return;
    container.replaceChildren();

    if (mediaList.length === 0) {
      container.appendChild(
        createEl(
          'div',
          'media-sub',
          'No media uploaded yet. Upload JPG, PNG, WEBP images or MP4/WebM videos above.',
        ),
      );
      return;
    }

    for (const item of mediaList) {
      const row = createEl('div', 'media-row');
      const meta = createEl('div', 'media-meta');
      meta.appendChild(createEl('div', 'media-title', item.title));
      meta.appendChild(
        createEl(
          'div',
          'media-sub tabular',
          `${item.mediaType.toUpperCase()} · ${item.placementSlot.toUpperCase()} · ${formatBytes(item.fileSizeBytes)}`,
        ),
      );

      const actions = createEl('div', 'media-actions');
      const previewBtn = createEl('button', 'btn btn-secondary btn-sm', 'Preview');
      previewBtn.type = 'button';
      previewBtn.addEventListener('click', () => {
        if (item.mediaType === 'image') {
          showPreviewImage(`/api/admin/media/${item.id}/preview`);
        } else {
          showPreviewVideoUrl(`/api/admin/media/${item.id}/preview`);
        }
      });

      const cueBtn = createEl(
        'button',
        'btn btn-primary btn-sm',
        item.mediaType === 'image' ? 'Show Live' : 'Play Live',
      );
      cueBtn.type = 'button';
      cueBtn.addEventListener('click', async () => {
        const ok = await sendBroadcastCommand({
          action: 'switch_source',
          mode: item.mediaType,
          mediaId: item.id,
          mediaPlaybackState: item.mediaType === 'video' ? 'playing' : 'stopped',
          mediaPositionSec: 0,
        });
        if (ok) {
          setAlert(alertEl, `Switched live output to "${item.title}".`, 'success');
        }
      });

      const delBtn = createEl('button', 'btn btn-danger btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await apiRequest(`/api/admin/media/${item.id}`, { method: 'DELETE' });
        await refreshStudioData();
      });

      actions.append(previewBtn, cueBtn, delBtn);
      row.append(meta, actions);
      container.appendChild(row);
    }
  }

  eventSelect?.addEventListener('change', () => {
    targetEventId = Number(eventSelect.value);
    selectedEvent = eventsList.find((e) => e.id === targetEventId) || null;
    updateStudioStateUi();
    if (screenStream) {
      connectIngestSocket().then(() => startMediaRecorderPump());
    }
  });

  qs('startScreenBtn')?.addEventListener('click', startScreenCapture);
  qs('startCameraBtn')?.addEventListener('click', startCameraCapture);
  qs('startCardFeedBtn')?.addEventListener('click', startStudioCardCapture);
  qs('switchScreenBtn')?.addEventListener('click', startScreenCapture);
  qs('stopScreenBtn')?.addEventListener('click', () => stopScreenCapture());

  qs('goLiveBtn')?.addEventListener('click', async () => {
    if (!selectedEvent) {
      setAlert(alertEl, 'Create or select an event before clicking Go Live.', 'error');
      return;
    }

    const hasMediaMode =
      ['image', 'video'].includes(selectedEvent.activeBroadcastMode) &&
      Boolean(selectedEvent.activeMediaId);

    if (!screenStream && !hasMediaMode) {
      const captured = await startScreenCapture();
      if (!captured) {
        return;
      }
    }

    if (screenStream && (!ingestWs || ingestWs.readyState !== WebSocket.OPEN) && !useHttpIngestFallback) {
      await connectIngestSocket();
      startMediaRecorderPump();
    }

    const mode = screenStream
      ? 'screen'
      : hasMediaMode
        ? selectedEvent.activeBroadcastMode
        : 'screen';

    const ok = await sendBroadcastCommand({
      action: 'start',
      mode,
      qualityProfile: qs('studioQualitySelect').value,
      enablePublic: true,
    });
    if (ok) {
      setAlert(
        alertEl,
        `Broadcast is now LIVE! Share viewer link: ${window.location.origin}/live/${selectedEvent.slug}`,
        'success',
      );
    }
  });

  qs('pauseLiveBtn')?.addEventListener('click', async () => {
    const ok = await sendBroadcastCommand({ action: 'pause' });
    if (ok) {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.stop();
        } catch {
          // ignore
        }
        mediaRecorder = null;
      }
      setAlert(alertEl, 'Broadcast paused for all viewers.', 'warning');
    }
  });

  qs('resumeLiveBtn')?.addEventListener('click', async () => {
    const ok = await sendBroadcastCommand({ action: 'resume' });
    if (ok) {
      if (screenStream) {
        await connectIngestSocket();
        startMediaRecorderPump();
      }
      setAlert(alertEl, 'Broadcast resumed and live stream restarted.', 'success');
    }
  });

  qs('endLiveBtn')?.addEventListener('click', async () => {
    const ok = await sendBroadcastCommand({ action: 'end' });
    if (ok) {
      stopScreenCapture();
      setAlert(alertEl, 'Broadcast ended.', 'warning');
    }
  });

  qs('switchToScreenModeBtn')?.addEventListener('click', async () => {
    if (!screenStream) {
      const started = await startScreenCapture();
      if (!started) return;
    }
    const ok = await sendBroadcastCommand({
      action: 'switch_source',
      mode: 'screen',
      mediaId: null,
      mediaPlaybackState: 'stopped',
    });
    if (ok) {
      setAlert(alertEl, 'Program output switched back to Live Feed.', 'success');
    }
  });

  qs('pauseMediaBtn')?.addEventListener('click', () =>
    sendBroadcastCommand({ action: 'switch_source', mediaPlaybackState: 'paused' }),
  );
  qs('resumeMediaBtn')?.addEventListener('click', () =>
    sendBroadcastCommand({ action: 'switch_source', mediaPlaybackState: 'playing' }),
  );

  qs('uploadMediaForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    const fileInput = qs('mediaFileInput');
    const file = fileInput.files?.[0];
    if (!file) {
      setAlert(alertEl, 'Choose an image or video file to upload.', 'error');
      return;
    }

    const fd = new FormData();
    fd.append('file', file);
    fd.append('title', qs('mediaTitleInput').value.trim() || file.name);
    fd.append('placementSlot', qs('mediaSlotSelect').value);
    if (selectedEvent) fd.append('eventId', String(selectedEvent.id));

    try {
      const btn = qs('uploadMediaBtn');
      btn.disabled = true;
      btn.textContent = 'Uploading...';
      await apiRequest('/api/admin/media/upload', {
        method: 'POST',
        body: fd,
      });
      qs('uploadMediaForm').reset();
      setAlert(alertEl, 'Media uploaded and added to timeline library.', 'success');
      await refreshStudioData();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    } finally {
      const btn = qs('uploadMediaBtn');
      btn.disabled = false;
      btn.textContent = 'Upload Media';
    }
  });

  await refreshStudioData();

  statusPollTimer = window.setInterval(pollBroadcastStatus, 4000);
  window.addEventListener('beforeunload', () => {
    if (statusPollTimer) clearInterval(statusPollTimer);
    stopScreenCapture({ keepBroadcast: true });
  });

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const adminWs = new WebSocket(`${wsProto}//${window.location.host}/ws/admin`);
  adminWs.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (
        (msg.type === 'admin:viewer_counts' || msg.type === 'admin:init') &&
        selectedEvent
      ) {
        const count = msg.events?.[selectedEvent.id] ?? 0;
        qs('telemetryViewers').textContent = formatNumber(count);
      }
    } catch {
      // ignore
    }
  });
}

/* =========================================================
   5. PAYMENTS & VIEWER ACCESS PAGE
   ========================================================= */
async function initPaymentsPage() {
  const admin = await ensureAdminAuthenticated();
  if (!admin) return;

  const alertEl = qs('globalAlert');
  let activeFilter = 'all';

  async function loadPaymentsAndAccess() {
    const [overview, txnsRes, accessRes, eventsRes] = await Promise.all([
      apiRequest('/api/admin/overview'),
      apiRequest(`/api/admin/transactions?status=${encodeURIComponent(activeFilter)}`),
      apiRequest('/api/admin/access'),
      apiRequest('/api/admin/events'),
    ]);

    qs('payTotalRevenue').textContent = formatInrFromPaise(
      overview.payments?.totalRevenuePaise || 0,
    );
    qs('payPaidCount').textContent = formatNumber(overview.payments?.paidCount || 0);
    qs('payPendingCount').textContent = formatNumber(overview.payments?.pendingCount || 0);
    qs('payRefundedCount').textContent = formatNumber(overview.payments?.refundedCount || 0);

    const gwNotice = qs('gatewayConfigBanner');
    if (gwNotice) {
      gwNotice.textContent = overview.gateway?.isLiveConfigured
        ? `Connected to live ${overview.gateway.provider.toUpperCase()} gateway with server-side webhook verification.`
        : 'Sandbox Test Gateway active: Configure RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET or CASHFREE_APP_ID / CASHFREE_SECRET_KEY in environment secrets for live settlements.';
    }

    const grantEventSelect = qs('grantEventSelect');
    if (grantEventSelect) {
      grantEventSelect.replaceChildren();
      for (const ev of eventsRes.events || []) {
        const opt = createEl('option', '', ev.title);
        opt.value = String(ev.id);
        grantEventSelect.appendChild(opt);
      }
    }

    const txnBody = qs('transactionsBody');
    txnBody.replaceChildren();
    const txns = txnsRes.transactions || [];
    if (txns.length === 0) {
      const tr = createEl('tr');
      const td = createEl('td', '', 'No payment transactions match this filter.');
      td.colSpan = 8;
      tr.appendChild(td);
      txnBody.appendChild(tr);
    } else {
      for (const t of txns) {
        const tr = createEl('tr');
        tr.appendChild(createEl('td', 'tabular', t.gatewayOrderId));
        tr.appendChild(createEl('td', '', t.eventTitle));
        tr.appendChild(createEl('td', '', `${t.viewerName} (${t.viewerEmail})`));
        tr.appendChild(createEl('td', '', t.paymentMethod.toUpperCase()));
        tr.appendChild(createEl('td', 'tabular text-right', formatInrFromPaise(t.amountPaise)));
        const stTd = createEl('td');
        stTd.appendChild(buildStatusNode(t.status));
        tr.appendChild(stTd);
        tr.appendChild(createEl('td', 'tabular', formatDateTime(t.createdAt)));

        const actTd = createEl('td');
        if (t.status === 'paid') {
          const refundBtn = createEl('button', 'btn btn-danger btn-sm', 'Refund & Revoke');
          refundBtn.type = 'button';
          refundBtn.addEventListener('click', async () => {
            if (!window.confirm('Mark refunded and immediately revoke viewer access?')) return;
            await apiRequest(`/api/admin/transactions/${t.id}/refund`, { method: 'POST' });
            await loadPaymentsAndAccess();
          });
          actTd.appendChild(refundBtn);
        } else {
          actTd.textContent = '—';
        }
        tr.appendChild(actTd);
        txnBody.appendChild(tr);
      }
    }

    const accBody = qs('viewerAccessBody');
    accBody.replaceChildren();
    const perms = accessRes.permissions || [];
    if (perms.length === 0) {
      const tr = createEl('tr');
      const td = createEl('td', '', 'No viewer access permissions granted yet.');
      td.colSpan = 6;
      tr.appendChild(td);
      accBody.appendChild(tr);
    } else {
      for (const p of perms) {
        const tr = createEl('tr');
        tr.appendChild(createEl('td', '', p.eventTitle));
        tr.appendChild(createEl('td', '', `${p.viewerName} (${p.viewerEmail})`));
        tr.appendChild(createEl('td', '', p.grantedBy));
        const stTd = createEl('td');
        stTd.appendChild(buildStatusNode(p.accessStatus));
        tr.appendChild(stTd);
        tr.appendChild(createEl('td', 'tabular', formatDateTime(p.lastWatchedAt)));
        const actTd = createEl('td');
        if (p.accessStatus === 'active') {
          const revBtn = createEl('button', 'btn btn-danger btn-sm', 'Revoke Access');
          revBtn.type = 'button';
          revBtn.addEventListener('click', async () => {
            await apiRequest(`/api/admin/access/${p.id}/revoke`, {
              method: 'POST',
              body: JSON.stringify({ reason: 'Revoked by administrator' }),
            });
            setAlert(alertEl, `Revoked access for ${p.viewerEmail}.`, 'warning');
            await loadPaymentsAndAccess();
          });
          actTd.appendChild(revBtn);
        } else {
          actTd.textContent = p.revokeReason || 'Revoked';
        }
        tr.appendChild(actTd);
        accBody.appendChild(tr);
      }
    }
  }

  document.querySelectorAll('[data-txn-filter]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('[data-txn-filter]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      activeFilter = btn.dataset.txnFilter || 'all';
      await loadPaymentsAndAccess();
    });
  });

  qs('grantAccessForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest('/api/admin/access/grant', {
        method: 'POST',
        body: JSON.stringify({
          eventId: Number(qs('grantEventSelect').value),
          viewerName: qs('grantViewerName').value.trim(),
          viewerEmail: qs('grantViewerEmail').value.trim(),
        }),
      });
      qs('grantAccessForm').reset();
      setAlert(alertEl, 'Viewer access granted.', 'success');
      await loadPaymentsAndAccess();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  await loadPaymentsAndAccess();
}

/* =========================================================
   6. SECURITY & SETTINGS PAGE
   ========================================================= */
async function initSettingsPage() {
  const admin = await ensureAdminAuthenticated();
  if (!admin) return;

  const alertEl = qs('globalAlert');

  async function loadSecurityAndSettings() {
    const [authStatus, sessionsRes, auditRes, settingsRes] = await Promise.all([
      apiRequest('/api/admin/auth/status'),
      apiRequest('/api/admin/auth/sessions'),
      apiRequest('/api/admin/auth/audit-logs'),
      apiRequest('/api/admin/settings'),
    ]);

    qs('twoFaStatusText').textContent = authStatus.totpEnabled
      ? 'Two-Factor Authentication is ENABLED'
      : 'Two-Factor Authentication is DISABLED';

    if (authStatus.totpEnabled) {
      qs('disable2faForm')?.classList.remove('hidden');
      qs('setup2faBtn')?.classList.add('hidden');
    } else {
      qs('disable2faForm')?.classList.add('hidden');
      qs('setup2faBtn')?.classList.remove('hidden');
    }

    const sessBody = qs('sessionsTableBody');
    sessBody.replaceChildren();
    for (const s of sessionsRes.sessions || []) {
      const tr = createEl('tr');
      const isCurr = s.id === sessionsRes.currentSessionId;
      tr.appendChild(createEl('td', '', isCurr ? `${s.deviceLabel} (Current)` : s.deviceLabel));
      tr.appendChild(createEl('td', 'tabular', s.ipAddress));
      tr.appendChild(createEl('td', '', s.authMethod));
      tr.appendChild(createEl('td', 'tabular', formatDateTime(s.lastSeenAt)));
      tr.appendChild(createEl('td', '', s.revokedAt ? 'Revoked' : 'Active'));
      const actTd = createEl('td');
      if (!s.revokedAt && !isCurr) {
        const revBtn = createEl('button', 'btn btn-danger btn-sm', 'Revoke');
        revBtn.type = 'button';
        revBtn.addEventListener('click', async () => {
          await apiRequest(`/api/admin/auth/sessions/${s.id}`, { method: 'DELETE' });
          await loadSecurityAndSettings();
        });
        actTd.appendChild(revBtn);
      } else {
        actTd.textContent = '—';
      }
      tr.appendChild(actTd);
      sessBody.appendChild(tr);
    }

    const auditBody = qs('auditLogsBody');
    auditBody.replaceChildren();
    for (const log of auditRes.logs || []) {
      const tr = createEl('tr');
      tr.appendChild(createEl('td', 'tabular', formatDateTime(log.createdAt)));
      tr.appendChild(createEl('td', '', log.actorEmail));
      tr.appendChild(createEl('td', '', log.action));
      tr.appendChild(createEl('td', 'tabular', `${log.targetType}:${log.targetId}`));
      tr.appendChild(createEl('td', 'tabular', log.ipAddress));
      auditBody.appendChild(tr);
    }

    const opt = settingsRes.options || {};
    qs('settingPlatformName').value = opt.platformName || 'ApexCast Private Broadcast';
    qs('settingSupportEmail').value = opt.supportContactEmail || admin.email;
    qs('settingDefaultPriceInr').value = String(opt.defaultPriceInr ?? 0);
    qs('settingDefaultWatermark').value = opt.defaultWatermarkText || '';
    qs('settingDefaultQuality').value = opt.defaultMaxQuality || '1080p';
    qs('settingCdnRegion').value = opt.cdnEdgeRegion || 'asia-south1';
    qs('settingDefaultHlsBase').value = opt.defaultHlsOriginBase || '';
    qs('settingDefaultPip').checked = opt.defaultAllowPip !== false;
    qs('settingDefaultQualitySwitch').checked = opt.defaultAllowQualitySwitch !== false;
    qs('settingDefaultViewerPause').checked = opt.defaultAllowViewerPause !== false;
    qs('settingPaymentProvider').value = opt.paymentProvider || 'sandbox';

    const methods = opt.enabledPaymentMethods || ['upi', 'card', 'netbanking'];
    qs('settingMethodUpi').checked = methods.includes('upi');
    qs('settingMethodCard').checked = methods.includes('card');
    qs('settingMethodNetbanking').checked = methods.includes('netbanking');

    qs('settingSessionTtlHours').value = String(opt.sessionTtlHours ?? 8);
    qs('settingMaxLoginAttempts').value = String(opt.maxLoginAttempts ?? 5);
    qs('settingLockoutMinutes').value = String(opt.lockoutMinutes ?? 15);
    qs('settingEmergencyShutdown').checked = Boolean(opt.emergencyShutdownActive);

    const envStat = settingsRes.environmentStatus || {};
    qs('infraStatusSummary').textContent = `Payment Adapter: ${envStat.paymentProvider?.toUpperCase()} · Razorpay Keys: ${envStat.razorpayConfigured ? 'Configured' : 'Not Set'} · Cashfree Keys: ${envStat.cashfreeConfigured ? 'Configured' : 'Not Set'} · Redis: ${envStat.redisConfigured ? 'Connected' : 'Single-Node In-Memory'}`;
  }

  qs('setup2faBtn')?.addEventListener('click', async () => {
    setAlert(alertEl, '');
    try {
      const res = await apiRequest('/api/admin/auth/2fa/setup', { method: 'POST' });
      qs('twoFaSetupPanel').classList.remove('hidden');
      renderSvgMarkupSafely(qs('twoFaQrContainer'), res.qrSvg);
      qs('twoFaManualSecret').textContent = res.secret;
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('enable2faForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest('/api/admin/auth/2fa/enable', {
        method: 'POST',
        body: JSON.stringify({ code: qs('enable2faCode').value.trim() }),
      });
      qs('twoFaSetupPanel').classList.add('hidden');
      setAlert(alertEl, 'Two-Factor Authentication enabled.', 'success');
      await loadSecurityAndSettings();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('disable2faForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest('/api/admin/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({ code: qs('disable2faCode').value.trim() }),
      });
      qs('disable2faForm').reset();
      setAlert(alertEl, 'Two-Factor Authentication disabled.', 'warning');
      await loadSecurityAndSettings();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('passwordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      await apiRequest('/api/admin/auth/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: qs('currentPassword').value,
          newPassword: qs('newPassword').value,
        }),
      });
      qs('passwordForm').reset();
      setAlert(alertEl, 'Owner password updated and other sessions revoked.', 'success');
      await loadSecurityAndSettings();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  qs('platformSettingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertEl, '');
    try {
      const enabledMethods = [];
      if (qs('settingMethodUpi').checked) enabledMethods.push('upi');
      if (qs('settingMethodCard').checked) enabledMethods.push('card');
      if (qs('settingMethodNetbanking').checked) enabledMethods.push('netbanking');
      if (enabledMethods.length === 0) enabledMethods.push('upi');

      await apiRequest('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          settings: {
            platform_name: qs('settingPlatformName').value.trim(),
            support_contact_email: qs('settingSupportEmail').value.trim(),
            default_price_inr: String(qs('settingDefaultPriceInr').value || 0),
            default_watermark_text: qs('settingDefaultWatermark').value.trim(),
            default_max_quality: qs('settingDefaultQuality').value,
            cdn_edge_region: qs('settingCdnRegion').value,
            default_hls_origin_base: qs('settingDefaultHlsBase').value.trim(),
            default_allow_pip: String(qs('settingDefaultPip').checked),
            default_allow_quality_switch: String(qs('settingDefaultQualitySwitch').checked),
            default_allow_viewer_pause: String(qs('settingDefaultViewerPause').checked),
            payment_provider: qs('settingPaymentProvider').value,
            enabled_payment_methods: enabledMethods.join(','),
            session_ttl_hours: String(qs('settingSessionTtlHours').value || 8),
            max_login_attempts: String(qs('settingMaxLoginAttempts').value || 5),
            lockout_minutes: String(qs('settingLockoutMinutes').value || 15),
            emergency_shutdown_active: String(qs('settingEmergencyShutdown').checked),
          },
        }),
      });
      setAlert(alertEl, 'All admin options saved and applied across the platform.', 'success');
      await loadSecurityAndSettings();
    } catch (err) {
      setAlert(alertEl, err.message, 'error');
    }
  });

  await loadSecurityAndSettings();
}

if (pageType === 'login') initLoginPage();
else if (pageType === 'dashboard') initDashboardPage();
else if (pageType === 'events') initEventsPage();
else if (pageType === 'live-studio') initLiveStudioPage();
else if (pageType === 'payments') initPaymentsPage();
else if (pageType === 'settings') initSettingsPage();
