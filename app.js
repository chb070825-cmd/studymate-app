(() => {
  'use strict';

  const TOKEN_KEY = 'studymate_token_v4';
  const VISITOR_ID_KEY = 'studymate_vid_v1';
  const FIRST_TOUCH_KEY = 'studymate_first_touch_v1';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 114;

  const ACCENT_HEX = {
    lime: '#ccff00',
    pink: '#ff2e93',
    orange: '#ff5500',
    violet: '#a855f7',
    mint: '#00f5a0',
    mono: '#ffffff',
  };

  const SOUND_DEFS = [
    { id: 'rain', label: '빗소리', emoji: '🌧️', defaultVol: 55 },
    { id: 'cafe', label: '카페 소음', emoji: '☕', defaultVol: 40 },
    { id: 'campfire', label: '모닥불', emoji: '🔥', defaultVol: 45 },
    { id: 'waves', label: '파도 소리', emoji: '🌊', defaultVol: 50 },
    { id: 'gamma40', label: '40Hz 감마 집중음', emoji: '🧠', defaultVol: 35 },
  ];

  /* =========================================================
   * 유틸리티
   * ========================================================= */
  const STUDY_DAY_RESET_HOUR_KST = 4; // 매일 한국 시간(KST, UTC+9) 새벽 4시에 공부 날짜 초기화
  const STUDY_DAY_SHIFT_MS = (9 - STUDY_DAY_RESET_HOUR_KST) * 60 * 60 * 1000;

  function getTodayKey(date = new Date()) {
    const ms = date instanceof Date ? date.getTime() : Number(date) || Date.now();
    const shifted = new Date(ms + STUDY_DAY_SHIFT_MS);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function formatHMS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
  }

  function formatMS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function formatDurationKo(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    if (hrs === 0 && mins === 0) return `${s}초`;
    if (hrs === 0) return `${mins}분`;
    return `${hrs}시간 ${String(mins).padStart(2, '0')}분`;
  }

  function formatTimeHM(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* =========================================================
   * Web Audio API 사운드 랩 & 알림 차임벨
   * ========================================================= */
  class AmbientSoundEngine {
    constructor() {
      this.ctx = null;
      this.masterGain = null;
      this.muted = false;
      this.channels = new Map();
    }

    ensureContext() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.muted ? 0 : 1;
        this.masterGain.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    createNoiseBuffer(seconds = 4, color = 'pink') {
      const ctx = this.ctx;
      const sampleRate = ctx.sampleRate;
      const length = sampleRate * seconds;
      const buffer = ctx.createBuffer(1, length, sampleRate);
      const data = buffer.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      let lastOut = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        if (color === 'brown') {
          lastOut = (lastOut + 0.02 * white) / 1.02;
          data[i] = lastOut * 3.2;
        } else if (color === 'pink') {
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
          b6 = white * 0.115926;
        } else {
          data[i] = white * 0.45;
        }
      }
      return buffer;
    }

    startTrack(id, volumePct) {
      const ctx = this.ensureContext();
      if (!ctx) return;
      this.stopTrack(id);

      const channelGain = ctx.createGain();
      channelGain.gain.value = Math.max(0, Math.min(1, volumePct / 100)) * 0.5;
      channelGain.connect(this.masterGain);
      const nodesToStop = [];

      if (id === 'rain') {
        const src = ctx.createBufferSource();
        src.buffer = this.createNoiseBuffer(4, 'white');
        src.loop = true;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 500;
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 4200;
        src.connect(hp); hp.connect(lp); lp.connect(channelGain);
        src.start();
        nodesToStop.push(src);
      } else if (id === 'cafe') {
        const src = ctx.createBufferSource();
        src.buffer = this.createNoiseBuffer(5, 'pink');
        src.loop = true;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 650;
        bp.Q.value = 0.65;
        src.connect(bp); bp.connect(channelGain);
        src.start();
        nodesToStop.push(src);
      } else if (id === 'campfire') {
        const rumbleSrc = ctx.createBufferSource();
        rumbleSrc.buffer = this.createNoiseBuffer(4, 'brown');
        rumbleSrc.loop = true;
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 340;
        rumbleSrc.connect(lp); lp.connect(channelGain);
        rumbleSrc.start();
        nodesToStop.push(rumbleSrc);

        const crackleBuf = ctx.createBuffer(1, ctx.sampleRate * 4, ctx.sampleRate);
        const cd = crackleBuf.getChannelData(0);
        for (let i = 0; i < cd.length; i++) {
          cd[i] = Math.random() < 0.0028 ? (Math.random() * 2 - 1) * 0.9 : 0;
        }
        const crackleSrc = ctx.createBufferSource();
        crackleSrc.buffer = crackleBuf;
        crackleSrc.loop = true;
        const cf = ctx.createBiquadFilter();
        cf.type = 'bandpass';
        cf.frequency.value = 2400;
        cf.Q.value = 1.4;
        const cg = ctx.createGain();
        cg.gain.value = 0.65;
        crackleSrc.connect(cf); cf.connect(cg); cg.connect(channelGain);
        crackleSrc.start();
        nodesToStop.push(crackleSrc);
      } else if (id === 'waves') {
        const src = ctx.createBufferSource();
        src.buffer = this.createNoiseBuffer(5, 'pink');
        src.loop = true;
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 700;
        const waveGain = ctx.createGain();
        waveGain.gain.value = 0.55;
        const lfo = ctx.createOscillator();
        lfo.frequency.value = 0.13;
        const lfoD = ctx.createGain();
        lfoD.gain.value = 0.35;
        const fLfo = ctx.createGain();
        fLfo.gain.value = 450;
        lfo.connect(lfoD); lfoD.connect(waveGain.gain);
        lfo.connect(fLfo); fLfo.connect(lp.frequency);
        src.connect(lp); lp.connect(waveGain); waveGain.connect(channelGain);
        src.start(); lfo.start();
        nodesToStop.push(src, lfo);
      } else if (id === 'gamma40') {
        const baseGain = ctx.createGain();
        baseGain.gain.value = 0.14;
        baseGain.connect(channelGain);
        const oscL = ctx.createOscillator();
        const oscR = ctx.createOscillator();
        oscL.type = 'sine'; oscR.type = 'sine';
        oscL.frequency.value = 200; oscR.frequency.value = 240;
        if (typeof ctx.createStereoPanner === 'function') {
          const panL = ctx.createStereoPanner();
          const panR = ctx.createStereoPanner();
          panL.pan.value = -1; panR.pan.value = 1;
          oscL.connect(panL); oscR.connect(panR);
          panL.connect(baseGain); panR.connect(baseGain);
        } else {
          oscL.connect(baseGain); oscR.connect(baseGain);
        }
        oscL.start(); oscR.start();
        nodesToStop.push(oscL, oscR);
      }

      this.channels.set(id, { channelGain, nodesToStop });
    }

    stopTrack(id) {
      const ch = this.channels.get(id);
      if (!ch) return;
      ch.nodesToStop.forEach((n) => {
        try { n.stop(); } catch (_) {}
      });
      this.channels.delete(id);
    }

    setVolume(id, volumePct) {
      const ch = this.channels.get(id);
      if (!ch || !this.ctx) return;
      ch.channelGain.gain.setTargetAtTime(Math.max(0, Math.min(1, volumePct / 100)) * 0.5, this.ctx.currentTime, 0.04);
    }

    setMuted(muted) {
      this.muted = muted;
      if (this.masterGain && this.ctx) {
        this.masterGain.gain.setTargetAtTime(muted ? 0 : 1, this.ctx.currentTime, 0.05);
      }
    }

    playChime() {
      if (state?.soundEffectsEnabled !== true) return;
      const ctx = this.ensureContext();
      if (!ctx || this.muted) return;
      [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const start = ctx.currentTime + idx * 0.1;
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.14, start + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.65);
        osc.connect(gain); gain.connect(this.masterGain);
        osc.start(start); osc.stop(start + 0.7);
      });
    }

    playNudgeSound() {
      if (state?.soundEffectsEnabled !== true) return;
      const ctx = this.ensureContext();
      if (!ctx || this.muted) return;
      [880, 1174.66].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        const start = ctx.currentTime + idx * 0.09;
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
        osc.connect(gain); gain.connect(this.masterGain);
        osc.start(start); osc.stop(start + 0.38);
      });
    }
  }

  /* =========================================================
   * 전역 런타임 상태
   * ========================================================= */
  let authToken = localStorage.getItem(TOKEN_KEY) || '';
  const tabClientId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let currentUser = null;
  let state = null;
  let stateVersion = 1;
  let stateDirty = false;
  let syncInFlight = false;
  let syncPollInFlight = false;
  let serverClockOffset = 0;
  let activeView = 'timer';

  function serverNow() {
    return Date.now() + serverClockOffset;
  }

  function updateClockOffset(serverTime) {
    if (typeof serverTime === 'number' && Number.isFinite(serverTime) && serverTime > 0) {
      serverClockOffset = serverTime - Date.now();
    }
  }

  let globalUsers = []; // getAllUsersLive 결과
  let allRoomsList = []; // getRoomListSummary 결과
  let currentRoomId = null;
  let currentRoomDetail = null;
  let pendingPasswordRoom = null;

  let activeRoomLobbyTab = 'mine';
  let activeRoomMobileTab = 'desks';
  let editingSubjectId = null;
  let roomCategoryFilter = 'ALL';
  let roomAccessFilter = 'ALL';
  let roomSearchQuery = '';
  let deskStatusFilter = 'ALL';
  let everyoneCategoryFilter = 'ALL';
  let everyoneStatusFilter = 'ALL';
  let everyoneRankPeriod = 'today';
  let everyoneSortBy = 'time';
  let everyoneSearchQuery = '';
  let everyonePageLimit = 20;
  let userNotifications = [];
  let dismissedArrivalNotifId = '';
  let editingSessionId = null;
  let editingPastDateKey = null;
  let dailyGoalMetTracker = null;
  let pendingOpenRoomId = (() => {
    try {
      const p = new URLSearchParams(window.location.search);
      const code = p.get('openRoom');
      return code ? String(code).trim().toUpperCase() : null;
    } catch (_) {
      return null;
    }
  })();
  let timetableScrolledOnce = false;
  let chatSending = false;
  let zenModeOpen = false;

  const everyoneTimerDomMap = new Map();
  const everyonePodiumTimerDomMap = new Map();
  const everyoneStudyingTimerDomMap = new Map();
  const deskTimerDomMap = new Map();
  const roomTop3TimerDomMap = new Map();
  let lastEveryoneTop3Key = '';
  let lastRoomTop3Key = '';
  let sseBoardThrottleTimer = null;

  let eventSource = null;
  let wakeLockSentinel = null;
  let syncDebounceTimer = null;
  let syncRetryTimer = null;

  const soundTracksState = {
    muted: false,
    tracks: {
      rain: { active: false, volume: 55 },
      cafe: { active: false, volume: 40 },
      campfire: { active: false, volume: 45 },
      waves: { active: false, volume: 50 },
      gamma40: { active: false, volume: 35 },
    },
  };

  const audioEngine = new AmbientSoundEngine();

  function getOrCreateVisitorId() {
    let vid = localStorage.getItem(VISITOR_ID_KEY);
    if (!vid) {
      vid = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(VISITOR_ID_KEY, vid);
    }
    return vid;
  }

  function collectTrackingPayload() {
    const visitorId = getOrCreateVisitorId();
    const params = new URLSearchParams(window.location.search);
    const currentTouch = {
      referrer: document.referrer || '',
      utmSource: params.get('utm_source') || '',
      utmMedium: params.get('utm_medium') || '',
      utmCampaign: params.get('utm_campaign') || '',
      utmContent: params.get('utm_content') || '',
      ref: params.get('ref') || '',
      landingPath: window.location.pathname + window.location.search,
      host: window.location.host,
      firstSeenAt: Date.now(),
    };

    let firstTouch = null;
    try {
      const saved = localStorage.getItem(FIRST_TOUCH_KEY);
      if (saved) firstTouch = JSON.parse(saved);
    } catch (_) {}

    const hasCampaignSignal = Boolean(currentTouch.utmSource || currentTouch.ref || currentTouch.referrer);
    const savedHadSignal = Boolean(firstTouch && (firstTouch.utmSource || firstTouch.ref || firstTouch.referrer));
    if (!firstTouch || (hasCampaignSignal && !savedHadSignal)) {
      firstTouch = currentTouch;
      try {
        localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(firstTouch));
      } catch (_) {}
    }

    return { visitorId, firstTouch, currentTouch };
  }

  function sendVisitPing() {
    try {
      if (sessionStorage.getItem('studymate_visit_pinged') === '1') return;
      sessionStorage.setItem('studymate_visit_pinged', '1');
    } catch (_) {}
    const payload = collectTrackingPayload();
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    fetch('/api/track/visit', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  /* =========================================================
   * API 통신
   * ========================================================= */
  async function apiRequest(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function scheduleSyncState(immediate = false, opts = {}) {
    if (!authToken || !state) return;
    stateDirty = true;
    state.dailyHistory = state.dailyHistory || {};
    state.dailyHistory[state.dateKey] = getTotalStudySeconds();
    const allowDecrease = Boolean(opts.allowDecrease);

    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    if (syncRetryTimer) {
      clearTimeout(syncRetryTimer);
      syncRetryTimer = null;
    }

    const push = async () => {
      if (!authToken || !state || syncInFlight) {
        if (syncInFlight) scheduleSyncState(false, opts);
        return;
      }
      syncInFlight = true;
      const sentVersion = stateVersion;
      try {
        const res = await fetch('/api/me/state', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ state, baseVersion: sentVersion, clientId: tabClientId, allowDecrease }),
        });
        const data = await res.json().catch(() => ({}));
        updateClockOffset(data.serverTime);
        if (res.status === 409 && data.conflict && data.state) {
          const action = opts.timerAction;
          if (action && !opts._retriedConflict) {
            const cNow = serverNow();
            state = data.state;
            stateVersion = data.stateVersion || stateVersion;
            const t = state.timer || (state.timer = { mode: 'stopwatch', status: 'idle', sessionBaseSeconds: 0 });
            if (action === 'start') {
              if (t.status === 'break') commitBreakSegment();
              t.status = 'studying';
              t.sessionStartedAt = t.sessionStartedAt || cNow;
              t.sessionWallStart = t.sessionWallStart || (cNow - (Number(t.sessionBaseSeconds) || 0) * 1000);
            } else if (action === 'pause') {
              if (t.status === 'studying' && t.sessionStartedAt) {
                t.sessionBaseSeconds = (Number(t.sessionBaseSeconds) || 0) + Math.max(0, Math.floor((cNow - Number(t.sessionStartedAt)) / 1000));
                t.sessionStartedAt = null;
              } else if (t.status === 'break') {
                commitBreakSegment();
              }
              t.status = 'idle';
            } else if (action === 'break') {
              if (t.status === 'studying' && t.sessionStartedAt) {
                t.sessionBaseSeconds = (Number(t.sessionBaseSeconds) || 0) + Math.max(0, Math.floor((cNow - Number(t.sessionStartedAt)) / 1000));
                t.sessionStartedAt = null;
              }
              t.status = 'break';
              t.breakStartedAt = t.breakStartedAt || cNow;
            }
            syncLocalUserIntoLiveLists();
            renderAll();
            setTimeout(() => scheduleSyncState(true, { ...opts, _retriedConflict: true }), 10);
          } else {
            state = data.state;
            stateVersion = data.stateVersion || stateVersion;
            stateDirty = false;
            syncLocalUserIntoLiveLists();
            renderAll();
            showToast('다른 기기의 최신 기록과 동기화했어요.');
          }
        } else if (res.ok) {
          stateVersion = data.stateVersion || (sentVersion + 1);
          stateDirty = false;
        } else if (res.status >= 500 && !syncRetryTimer) {
          syncRetryTimer = setTimeout(() => {
            syncRetryTimer = null;
            scheduleSyncState(true, opts);
          }, 2000);
        }
      } catch (_) {
        // 서버 재시작 등 일시적 단절 시 타이머를 끊지 않고 백그라운드에서 재시도
        if (!syncRetryTimer) {
          syncRetryTimer = setTimeout(() => {
            syncRetryTimer = null;
            scheduleSyncState(true, opts);
          }, 2000);
        }
      } finally {
        syncInFlight = false;
      }
    };

    if (immediate) push();
    else syncDebounceTimer = setTimeout(push, 300);
  }

  function flushStateOnExit() {
    if (!authToken || !state) return;
    if (!stateDirty && state.timer?.status !== 'studying') return;
    state.dailyHistory = state.dailyHistory || {};
    state.dailyHistory[state.dateKey] = getTotalStudySeconds();
    const payload = JSON.stringify({
      state,
      baseVersion: stateVersion,
      clientId: tabClientId,
      silent: true,
    });
    const url = `/api/me/state?token=${encodeURIComponent(authToken)}`;
    try {
      if (navigator.sendBeacon) {
        const ok = navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        if (ok) return;
      }
    } catch (_) {}
    fetch(url, {
      method: 'PUT',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
      body: payload,
    }).catch(() => {});
  }

  /* =========================================================
   * DOM 캐싱
   * ========================================================= */
  const el = {
    cheerParticles: document.getElementById('cheerParticles'),
    toastContainer: document.getElementById('toastContainer'),

    // Auth
    authScreen: document.getElementById('authScreen'),
    authTabs: document.querySelectorAll('.auth-tab'),
    authErrorBox: document.getElementById('authErrorBox'),
    loginForm: document.getElementById('loginForm'),
    loginUsername: document.getElementById('loginUsername'),
    loginPassword: document.getElementById('loginPassword'),
    guestLoginBtn: document.getElementById('guestLoginBtn'),
    registerForm: document.getElementById('registerForm'),
    regUsername: document.getElementById('regUsername'),
    regPassword: document.getElementById('regPassword'),
    regName: document.getElementById('regName'),
    regAvatar: document.getElementById('regAvatar'),
    regCategory: document.getElementById('regCategory'),
    regGoalHours: document.getElementById('regGoalHours'),
    regQuote: document.getElementById('regQuote'),

    // App Shell
    appShell: document.getElementById('appShell'),
    navButtons: document.querySelectorAll('[data-nav]'),
    viewPages: document.querySelectorAll('.view-page'),
    sidebarLiveBadge: document.getElementById('sidebarLiveBadge'),
    sidebarUserAvatar: document.getElementById('sidebarUserAvatar'),
    sidebarUserName: document.getElementById('sidebarUserName'),
    sidebarUserCategory: document.getElementById('sidebarUserCategory'),
    logoutBtn: document.getElementById('logoutBtn'),

    topLiveClock: document.getElementById('topLiveClock'),
    topDdayBadge: document.getElementById('topDdayBadge'),
    ddayTitleText: document.getElementById('ddayTitleText'),
    ddayValueText: document.getElementById('ddayValueText'),
    syncStatusPill: document.getElementById('syncStatusPill'),
    notifBellBtn: document.getElementById('notifBellBtn'),
    notifUnreadBadge: document.getElementById('notifUnreadBadge'),
    topbarLiveTimerPill: document.getElementById('topbarLiveTimerPill'),
    topbarLiveTimerText: document.getElementById('topbarLiveTimerText'),
    topbarAccountBtn: document.getElementById('topbarAccountBtn'),
    topbarAccountAvatar: document.getElementById('topbarAccountAvatar'),
    topbarAccountName: document.getElementById('topbarAccountName'),
    arrivalNotifBanner: document.getElementById('arrivalNotifBanner'),
    arrivalNotifTitle: document.getElementById('arrivalNotifTitle'),
    arrivalNotifBody: document.getElementById('arrivalNotifBody'),
    arrivalNotifGoBtn: document.getElementById('arrivalNotifGoBtn'),
    arrivalNotifDismissBtn: document.getElementById('arrivalNotifDismissBtn'),
    guestUpgradeBanner: document.getElementById('guestUpgradeBanner'),
    guestOpenUpgradeBtn: document.getElementById('guestOpenUpgradeBtn'),
    guestGoLoginBtn: document.getElementById('guestGoLoginBtn'),
    openCommandPaletteBtn: document.getElementById('openCommandPaletteBtn'),
    openZenModeBtn: document.getElementById('openZenModeBtn'),

    // Zen
    zenOverlay: document.getElementById('zenOverlay'),
    zenOnlineCount: document.getElementById('zenOnlineCount'),
    zenExitBtn: document.getElementById('zenExitBtn'),
    zenSubjectBadge: document.getElementById('zenSubjectBadge'),
    zenStatusPill: document.getElementById('zenStatusPill'),
    zenDigits: document.getElementById('zenDigits'),
    zenPinnedTask: document.getElementById('zenPinnedTask'),
    zenPinnedTaskText: document.getElementById('zenPinnedTaskText'),
    zenSprintReadout: document.getElementById('zenSprintReadout'),
    zenStartPauseBtn: document.getElementById('zenStartPauseBtn'),
    zenBreakBtn: document.getElementById('zenBreakBtn'),

    // View 1: Timer
    timerDateLabel: document.getElementById('timerDateLabel'),
    heroTotalStudy: document.getElementById('heroTotalStudy'),
    statFocusEfficiency: document.getElementById('statFocusEfficiency'),
    statLongestFocus: document.getElementById('statLongestFocus'),
    statTotalBreak: document.getElementById('statTotalBreak'),
    dailyGoalLabel: document.getElementById('dailyGoalLabel'),
    dailyGoalPercent: document.getElementById('dailyGoalPercent'),
    dailyGoalBar: document.getElementById('dailyGoalBar'),
    homeSprintBanner: document.getElementById('homeSprintBanner'),
    homeSprintText: document.getElementById('homeSprintText'),
    homeSprintCountdown: document.getElementById('homeSprintCountdown'),
    homeSprintGoBtn: document.getElementById('homeSprintGoBtn'),

    timerHeroCard: document.getElementById('timerHeroCard'),
    modeTabs: document.querySelectorAll('.mode-tab'),
    timerSuboptions: document.getElementById('timerSuboptions'),
    pinnedTaskBanner: document.getElementById('pinnedTaskBanner'),
    pinnedTaskText: document.getElementById('pinnedTaskText'),
    completePinnedTaskBtn: document.getElementById('completePinnedTaskBtn'),
    unpinTaskBtn: document.getElementById('unpinTaskBtn'),
    activeSubjectDot: document.getElementById('activeSubjectDot'),
    activeSubjectLabel: document.getElementById('activeSubjectLabel'),
    quickSubjectBar: document.getElementById('quickSubjectBar'),
    timerRingToggle: document.getElementById('timerRingToggle'),
    timerProgressCircle: document.getElementById('timerProgressCircle'),
    timerStatusPill: document.getElementById('timerStatusPill'),
    timerDigits: document.getElementById('timerDigits'),
    timerSecondaryReadout: document.getElementById('timerSecondaryReadout'),
    startPauseBtn: document.getElementById('startPauseBtn'),
    startPauseIcon: document.getElementById('startPauseIcon'),
    startPauseText: document.getElementById('startPauseText'),
    toggleBreakBtn: document.getElementById('toggleBreakBtn'),
    toggleBreakText: document.getElementById('toggleBreakText'),
    finishSessionBtn: document.getElementById('finishSessionBtn'),
    openManualRecordBtn: document.getElementById('openManualRecordBtn'),

    homeTabBtns: document.querySelectorAll('[data-home-tab]'),
    homeSubjectsPanel: document.getElementById('homeSubjectsPanel'),
    homeTodosPanel: document.getElementById('homeTodosPanel'),
    homeSoundsPanel: document.getElementById('homeSoundsPanel'),
    toggleAddSubjectBtn: document.getElementById('toggleAddSubjectBtn'),
    addSubjectForm: document.getElementById('addSubjectForm'),
    newSubjectName: document.getElementById('newSubjectName'),
    newSubjectEmoji: document.getElementById('newSubjectEmoji'),
    subjectColorPicker: document.getElementById('subjectColorPicker'),
    subjectList: document.getElementById('subjectList'),

    todoBadgeCount: document.getElementById('todoBadgeCount'),
    todoProgressText: document.getElementById('todoProgressText'),
    clearCompletedTodosBtn: document.getElementById('clearCompletedTodosBtn'),
    addTodoForm: document.getElementById('addTodoForm'),
    todoInput: document.getElementById('todoInput'),
    todoSubjectSelect: document.getElementById('todoSubjectSelect'),
    todoList: document.getElementById('todoList'),

    muteAllSoundsBtn: document.getElementById('muteAllSoundsBtn'),
    soundMixerList: document.getElementById('soundMixerList'),

    // View 2: Rooms
    roomLobbyView: document.getElementById('roomLobbyView'),
    roomInsideView: document.getElementById('roomInsideView'),
    openCreateRoomBtn: document.getElementById('openCreateRoomBtn'),
    openJoinByCodeBtn: document.getElementById('openJoinByCodeBtn'),
    roomLobbyTabs: document.querySelectorAll('[data-room-lobby-tab]'),
    roomMineSection: document.getElementById('roomMineSection'),
    roomExploreSection: document.getElementById('roomExploreSection'),
    myRoomsCountBadge: document.getElementById('myRoomsCountBadge'),
    allRoomsCountBadge: document.getElementById('allRoomsCountBadge'),
    roomCategorySelect: document.getElementById('roomCategorySelect'),
    roomAccessFilters: document.querySelectorAll('[data-room-access]'),
    roomSearchInput: document.getElementById('roomSearchInput'),
    myRoomsGrid: document.getElementById('myRoomsGrid'),
    allRoomsGrid: document.getElementById('allRoomsGrid'),
    homeMyRoomChip: document.getElementById('homeMyRoomChip'),

    backToLobbyBtn: document.getElementById('backToLobbyBtn'),
    insideRoomName: document.getElementById('insideRoomName'),
    insideRoomLockBadge: document.getElementById('insideRoomLockBadge'),
    insideRoomCatBadge: document.getElementById('insideRoomCatBadge'),
    insideRoomDesc: document.getElementById('insideRoomDesc'),
    roomNoticeBanner: document.getElementById('roomNoticeBanner'),
    roomNoticeText: document.getElementById('roomNoticeText'),
    editRoomNoticeBtn: document.getElementById('editRoomNoticeBtn'),
    copyRoomInviteBtn: document.getElementById('copyRoomInviteBtn'),
    leaveRoomBtn: document.getElementById('leaveRoomBtn'),
    deleteRoomBtn: document.getElementById('deleteRoomBtn'),
    coopGoalBtn: document.getElementById('coopGoalBtn'),
    coopGoalLabel: document.getElementById('coopGoalLabel'),
    coopGoalPercent: document.getElementById('coopGoalPercent'),
    coopGoalBar: document.getElementById('coopGoalBar'),
    coopTotalText: document.getElementById('coopTotalText'),
    sprintBanner: document.getElementById('sprintBanner'),
    sprintStartControls: document.getElementById('sprintStartControls'),
    sprintDurationSelect: document.getElementById('sprintDurationSelect'),
    startSprintBtn: document.getElementById('startSprintBtn'),
    sprintMemberHint: document.getElementById('sprintMemberHint'),
    joinSprintTimerBtn: document.getElementById('joinSprintTimerBtn'),
    sprintLabelText: document.getElementById('sprintLabelText'),
    sprintStarterText: document.getElementById('sprintStarterText'),
    sprintCountdownText: document.getElementById('sprintCountdownText'),
    stopSprintBtn: document.getElementById('stopSprintBtn'),
    insideMemberCount: document.getElementById('insideMemberCount'),
    deskStatusFilters: document.querySelectorAll('[data-desk-filter]'),
    roomInsideTop3Bar: document.getElementById('roomInsideTop3Bar'),
    deskGrid: document.getElementById('deskGrid'),
    roomChatFeed: document.getElementById('roomChatFeed'),
    roomChatForm: document.getElementById('roomChatForm'),
    roomChatInput: document.getElementById('roomChatInput'),

    // View 3: Everyone
    everyoneClockTime: document.getElementById('everyoneClockTime'),
    everyoneClockDate: document.getElementById('everyoneClockDate'),
    globalStudyingCount: document.getElementById('globalStudyingCount'),
    globalOnlineTotal: document.getElementById('globalOnlineTotal'),
    globalMyRank: document.getElementById('globalMyRank'),
    globalCombinedTime: document.getElementById('globalCombinedTime'),
    everyonePodium: document.getElementById('everyonePodium'),
    everyonePeriodTabs: document.querySelectorAll('[data-ev-period]'),
    everyoneStudyingList: document.getElementById('everyoneStudyingList'),
    everyoneStudyingCountBadge: document.getElementById('everyoneStudyingCountBadge'),
    myRankSummaryText: document.getElementById('myRankSummaryText'),
    jumpToMyRankBtn: document.getElementById('jumpToMyRankBtn'),
    everyoneCategorySelect: document.getElementById('everyoneCategorySelect'),
    everyoneCategoryFilters: document.querySelectorAll('[data-ev-cat]'),
    everyoneStatusFilters: document.querySelectorAll('[data-ev-status]'),
    everyoneSortSelect: document.getElementById('everyoneSortSelect'),
    everyoneSearchInput: document.getElementById('everyoneSearchInput'),
    everyoneList: document.getElementById('everyoneList'),
    everyonePagination: document.getElementById('everyonePagination'),
    everyonePageMeta: document.getElementById('everyonePageMeta'),
    everyoneLoadMoreBtn: document.getElementById('everyoneLoadMoreBtn'),
    everyoneShowAllBtn: document.getElementById('everyoneShowAllBtn'),

    // View 4: Stats
    statsLiveToday: document.getElementById('statsLiveToday'),
    statsLiveActiveSubj: document.getElementById('statsLiveActiveSubj'),
    statsLiveGoalPct: document.getElementById('statsLiveGoalPct'),
    statsLiveGoalBar: document.getElementById('statsLiveGoalBar'),
    statsLiveSessionCount: document.getElementById('statsLiveSessionCount'),
    ttActiveBlockInfo: document.getElementById('ttActiveBlockInfo'),
    ttActiveBlockFill: document.getElementById('ttActiveBlockFill'),
    statsTabBtns: document.querySelectorAll('[data-stats-tab]'),
    statsTimetablePanel: document.getElementById('statsTimetablePanel'),
    statsWeeklyPanel: document.getElementById('statsWeeklyPanel'),
    statsLogsPanel: document.getElementById('statsLogsPanel'),
    statsCardPanel: document.getElementById('statsCardPanel'),
    timetableLegend: document.getElementById('timetableLegend'),
    timetableGrid: document.getElementById('timetableGrid'),
    streakBadge: document.getElementById('streakBadge'),
    weeklySummaryText: document.getElementById('weeklySummaryText'),
    weeklyChartGrid: document.getElementById('weeklyChartGrid'),
    subjectDonutSvg: document.getElementById('subjectDonutSvg'),
    donutTotalLabel: document.getElementById('donutTotalLabel'),
    donutLegendMini: document.getElementById('donutLegendMini'),
    sessionCountBadge: document.getElementById('sessionCountBadge'),
    sessionLogList: document.getElementById('sessionLogList'),
    pastHistoryList: document.getElementById('pastHistoryList'),
    scratchpadTextarea: document.getElementById('scratchpadTextarea'),
    insertTimeMemoBtn: document.getElementById('insertTimeMemoBtn'),
    copyMemoBtn: document.getElementById('copyMemoBtn'),
    clearMemoBtn: document.getElementById('clearMemoBtn'),
    shareCardCanvas: document.getElementById('shareCardCanvas'),
    sharePreviewTextarea: document.getElementById('sharePreviewTextarea'),
    copyShareTextBtn: document.getElementById('copyShareTextBtn'),
    downloadSharePngBtn: document.getElementById('downloadSharePngBtn'),

    // View 5: Settings
    settingsAccountMeta: document.getElementById('settingsAccountMeta'),
    settingsAccountBadge: document.getElementById('settingsAccountBadge'),
    settingsGuestUpgradeBox: document.getElementById('settingsGuestUpgradeBox'),
    settingsUpgradeGuestBtn: document.getElementById('settingsUpgradeGuestBtn'),
    settingsAdminLink: document.getElementById('settingsAdminLink'),
    changePasswordBox: document.getElementById('changePasswordBox'),
    changePasswordForm: document.getElementById('changePasswordForm'),
    curPasswordInput: document.getElementById('curPasswordInput'),
    newPasswordInput: document.getElementById('newPasswordInput'),
    settingsLogoutBtn: document.getElementById('settingsLogoutBtn'),
    settingsPwaCard: document.getElementById('settingsPwaCard'),
    settingsPwaStatus: document.getElementById('settingsPwaStatus'),
    settingsPwaInstallBtn: document.getElementById('settingsPwaInstallBtn'),
    settingsOpenChromeBtn: document.getElementById('settingsOpenChromeBtn'),
    settingsCopyAppUrlBtn: document.getElementById('settingsCopyAppUrlBtn'),
    settingsPwaGuide: document.getElementById('settingsPwaGuide'),
    settingsProfileForm: document.getElementById('settingsProfileForm'),
    setProfileName: document.getElementById('setProfileName'),
    setProfileAvatar: document.getElementById('setProfileAvatar'),
    setProfileCategory: document.getElementById('setProfileCategory'),
    setProfileQuote: document.getElementById('setProfileQuote'),
    themePickBtns: document.querySelectorAll('[data-theme-pick]'),
    accentPickBtns: document.querySelectorAll('[data-accent-pick]'),
    timerStyleBtns: document.querySelectorAll('[data-timer-style]'),
    settingsGoalForm: document.getElementById('settingsGoalForm'),
    setGoalHours: document.getElementById('setGoalHours'),
    setGoalMinutes: document.getElementById('setGoalMinutes'),
    setDdayTitle: document.getElementById('setDdayTitle'),
    setDdayDate: document.getElementById('setDdayDate'),
    setPomoFocus: document.getElementById('setPomoFocus'),
    setPomoBreak: document.getElementById('setPomoBreak'),
    setNotifyToggle: document.getElementById('setNotifyToggle'),
    iosPushGuide: document.getElementById('iosPushGuide'),
    setSoundToggle: document.getElementById('setSoundToggle'),
    setWakeLockToggle: document.getElementById('setWakeLockToggle'),

    // Modals
    createRoomModal: document.getElementById('createRoomModal'),
    createRoomForm: document.getElementById('createRoomForm'),
    createRoomName: document.getElementById('createRoomName'),
    createRoomCategory: document.getElementById('createRoomCategory'),
    createRoomMax: document.getElementById('createRoomMax'),
    createRoomPassword: document.getElementById('createRoomPassword'),
    createRoomGoalHours: document.getElementById('createRoomGoalHours'),
    createRoomCode: document.getElementById('createRoomCode'),
    createRoomDesc: document.getElementById('createRoomDesc'),

    roomPasswordModal: document.getElementById('roomPasswordModal'),
    roomPasswordForm: document.getElementById('roomPasswordForm'),
    pwModalRoomName: document.getElementById('pwModalRoomName'),
    pwModalError: document.getElementById('pwModalError'),
    joinRoomPasswordInput: document.getElementById('joinRoomPasswordInput'),

    coopGoalModal: document.getElementById('coopGoalModal'),
    coopGoalForm: document.getElementById('coopGoalForm'),
    coopGoalHoursInput: document.getElementById('coopGoalHoursInput'),

    manualModal: document.getElementById('manualModal'),
    manualForm: document.getElementById('manualForm'),
    manualSubjectSelect: document.getElementById('manualSubjectSelect'),
    manualStartTime: document.getElementById('manualStartTime'),
    manualDurationMinutes: document.getElementById('manualDurationMinutes'),
    manualMemoInput: document.getElementById('manualMemoInput'),

    commandModal: document.getElementById('commandModal'),
    commandSearchInput: document.getElementById('commandSearchInput'),
    commandList: document.getElementById('commandList'),

    joinByCodeModal: document.getElementById('joinByCodeModal'),
    joinByCodeForm: document.getElementById('joinByCodeForm'),
    joinCodeError: document.getElementById('joinCodeError'),
    joinCodeRoomId: document.getElementById('joinCodeRoomId'),
    joinCodePassword: document.getElementById('joinCodePassword'),

    editSubjectModal: document.getElementById('editSubjectModal'),
    editSubjectForm: document.getElementById('editSubjectForm'),
    editSubjectName: document.getElementById('editSubjectName'),
    editSubjectEmoji: document.getElementById('editSubjectEmoji'),
    editSubjectColorPicker: document.getElementById('editSubjectColorPicker'),

    upgradeGuestModal: document.getElementById('upgradeGuestModal'),
    upgradeGuestForm: document.getElementById('upgradeGuestForm'),
    upgradeGuestError: document.getElementById('upgradeGuestError'),
    upgradeUsername: document.getElementById('upgradeUsername'),
    upgradePassword: document.getElementById('upgradePassword'),
    upgradeName: document.getElementById('upgradeName'),

    notifModal: document.getElementById('notifModal'),
    notifModalList: document.getElementById('notifModalList'),
    notifEnablePushBtn: document.getElementById('notifEnablePushBtn'),
    notifMarkAllReadBtn: document.getElementById('notifMarkAllReadBtn'),

    editSessionModal: document.getElementById('editSessionModal'),
    editSessionForm: document.getElementById('editSessionForm'),
    editSessionSubject: document.getElementById('editSessionSubject'),
    editSessionMinutes: document.getElementById('editSessionMinutes'),
    editSessionMemo: document.getElementById('editSessionMemo'),
    editSessionQuickBtns: document.querySelectorAll('[data-adjust-min]'),

    editPastDayModal: document.getElementById('editPastDayModal'),
    editPastDayForm: document.getElementById('editPastDayForm'),
    editPastDayTitle: document.getElementById('editPastDayTitle'),
    editPastDayHours: document.getElementById('editPastDayHours'),
    editPastDayMinutes: document.getElementById('editPastDayMinutes'),
    editPastDayQuickBtns: document.querySelectorAll('[data-past-adjust]'),

    roomNoticeModal: document.getElementById('roomNoticeModal'),
    roomNoticeForm: document.getElementById('roomNoticeForm'),
    roomNoticeInput: document.getElementById('roomNoticeInput'),
  };

  /* =========================================================
   * 알림, 토스트, Wake Lock
   * ========================================================= */
  function showToast(message) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    el.toastContainer.appendChild(node);
    setTimeout(() => node.remove(), 3300);
  }

  function spawnCheerParticles(emoji) {
    for (let i = 0; i < 6; i++) {
      const span = document.createElement('span');
      span.className = 'cheer-particle';
      span.textContent = emoji;
      span.style.left = `${18 + Math.random() * 64}%`;
      span.style.animationDelay = `${i * 70}ms`;
      el.cheerParticles.appendChild(span);
      setTimeout(() => span.remove(), 2000);
    }
  }

  async function requestWakeLock() {
    if (!state?.wakeLockEnabled || !('wakeLock' in navigator) || wakeLockSentinel) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
    } catch (_) {}
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      wakeLockSentinel.release().catch(() => {});
      wakeLockSentinel = null;
    }
  }

  function sendOsNotification(title, body, opts = {}) {
    if (!state?.notificationsEnabled || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    const tag = opts.tag || 'studymate-alert';
    const roomId = opts.roomId || null;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) => {
          if (reg && typeof reg.showNotification === 'function') {
            return reg.showNotification(title, {
              body,
              icon: '/icons/icon-192.png',
              badge: '/icons/icon-192.png',
              tag,
              renotify: true,
              data: { url: roomId ? `/?openRoom=${encodeURIComponent(roomId)}` : '/', roomId },
            });
          }
          new Notification(title, { body, tag });
        })
        .catch(() => {
          try { new Notification(title, { body, tag }); } catch (_) {}
        });
      return;
    }
    try {
      new Notification(title, { body, tag });
    } catch (_) {}
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function subscribeWebPush(interactive = false) {
    if (!authToken || currentUser?.isGuest) return false;
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      if (interactive) showToast('이 브라우저는 백그라운드 앱 푸시를 지원하지 않습니다.');
      return false;
    }
    let perm = Notification.permission;
    if (perm === 'default' && interactive) {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') {
      if (interactive) showToast('브라우저 알림 권한이 필요합니다.');
      return false;
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      const keyRes = await apiRequest('/api/push/vapid-key');
      if (!keyRes?.publicKey) return false;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey),
        });
      }
      const subJson = sub.toJSON ? sub.toJSON() : {};
      const saveRes = await apiRequest('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: sub.endpoint || subJson.endpoint,
          keys: subJson.keys || null,
        }),
      });
      if (saveRes?.subId && saveRes?.pullSecret && 'caches' in window) {
        const cache = await caches.open('studymate-push-meta');
        await cache.put(
          '/push-meta',
          new Response(JSON.stringify({ subId: saveRes.subId, secret: saveRes.pullSecret }), {
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function unsubscribeWebPush() {
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        const endpoint = sub?.endpoint || '';
        if (sub) await sub.unsubscribe().catch(() => {});
        if (authToken) {
          await apiRequest('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify({ endpoint }),
          }).catch(() => {});
        }
      }
      if ('caches' in window) {
        caches.delete('studymate-push-meta').catch(() => {});
      }
    } catch (_) {}
  }

  function renderNotificationsUi() {
    if (!el.notifUnreadBadge) return;
    const unread = userNotifications.filter((n) => !n.read);
    const unreadCount = unread.length;
    el.notifUnreadBadge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
    el.notifUnreadBadge.classList.toggle('hidden', unreadCount === 0);

    const latestUnread = unread.find((n) => n.id !== dismissedArrivalNotifId);
    if (el.arrivalNotifBanner) {
      if (latestUnread && authToken && !currentUser?.isGuest) {
        el.arrivalNotifTitle.textContent = latestUnread.title || '새 알림이 도착했어요';
        el.arrivalNotifBody.textContent = latestUnread.body || '';
        if (el.arrivalNotifGoBtn) {
          el.arrivalNotifGoBtn.classList.toggle('hidden', !latestUnread.roomId);
          el.arrivalNotifGoBtn.dataset.roomId = latestUnread.roomId || '';
          el.arrivalNotifGoBtn.dataset.notifId = latestUnread.id || '';
        }
        if (el.arrivalNotifDismissBtn) {
          el.arrivalNotifDismissBtn.dataset.notifId = latestUnread.id || '';
        }
        el.arrivalNotifBanner.classList.remove('hidden');
      } else {
        el.arrivalNotifBanner.classList.add('hidden');
      }
    }

    if (el.notifModalList && el.notifModal?.open) {
      if (userNotifications.length === 0) {
        el.notifModalList.innerHTML = '<div class="empty-hint">도착한 알림이 없습니다. 친구가 찌르기나 응원을 보내면 여기에 쌓여요.</div>';
      } else {
        el.notifModalList.innerHTML = '';
        userNotifications.forEach((n) => {
          const item = document.createElement('div');
          item.className = `notif-item${n.read ? '' : ' unread'}`;
          item.innerHTML = `
            <div class="notif-item-body">
              <strong>${escapeHtml(n.title || 'STUDYMATE')}</strong>
              <small>${escapeHtml(n.body || '')}</small>
            </div>
            <span class="notif-item-time">${formatTimeHM(n.createdAt || Date.now())}</span>
          `;
          item.addEventListener('click', async () => {
            if (!n.read) await markNotificationsRead({ id: n.id });
            el.notifModal.close();
            if (n.roomId) await openRoomByCode(n.roomId);
          });
          el.notifModalList.appendChild(item);
        });
      }
    }
  }

  async function loadUserNotifications() {
    if (!authToken || currentUser?.isGuest) {
      userNotifications = [];
      renderNotificationsUi();
      return;
    }
    try {
      const res = await apiRequest('/api/notifications');
      userNotifications = Array.isArray(res.notifications) ? res.notifications : [];
      renderNotificationsUi();
    } catch (_) {}
  }

  async function markNotificationsRead({ id = null, all = false } = {}) {
    if (!authToken || currentUser?.isGuest) return;
    if (all) {
      userNotifications.forEach((n) => { n.read = true; });
    } else if (id) {
      const target = userNotifications.find((n) => n.id === id);
      if (target) target.read = true;
    }
    renderNotificationsUi();
    try {
      await apiRequest('/api/notifications/read', {
        method: 'POST',
        body: JSON.stringify(all ? { all: true } : { id }),
      });
    } catch (_) {}
  }

  async function openRoomByCode(roomCode) {
    if (!roomCode) return;
    const code = String(roomCode).trim().toUpperCase();
    switchView('rooms');
    try {
      const listData = await apiRequest('/api/rooms');
      allRoomsList = listData.rooms || [];
      renderHomeMyRoomChip();
      const target = allRoomsList.find((r) => r.roomId === code);
      if (target) {
        await attemptEnterRoom(target);
      } else {
        showToast(`스터디방 [${code}]을 찾을 수 없습니다.`);
      }
    } catch (_) {}
  }

  /* =========================================================
   * 타이머 & 계산
   * ========================================================= */
  function getActiveSubject() {
    return state.subjects.find((s) => s.id === state.activeSubjectId) || state.subjects[0];
  }

  function getCurrentSessionElapsed(now = serverNow()) {
    const t = state.timer;
    if (t.status === 'studying' && t.sessionStartedAt) {
      return t.sessionBaseSeconds + Math.max(0, Math.floor((now - t.sessionStartedAt) / 1000));
    }
    return t.sessionBaseSeconds;
  }

  function getCurrentBreakElapsed(now = serverNow()) {
    const t = state.timer;
    if (t.status === 'break' && t.breakStartedAt) {
      return t.breakBaseSeconds + Math.max(0, Math.floor((now - t.breakStartedAt) / 1000));
    }
    return t.breakBaseSeconds;
  }

  function getTotalStudySeconds(now = serverNow()) {
    const committed = state.subjects.reduce((sum, s) => sum + s.seconds, 0);
    return committed + getCurrentSessionElapsed(now);
  }

  function getTotalBreakSeconds(now = serverNow()) {
    return state.totalBreakSeconds + getCurrentBreakElapsed(now);
  }

  function getSubjectLiveSeconds(subjectId, now = serverNow()) {
    const subj = state.subjects.find((s) => s.id === subjectId);
    const base = subj ? subj.seconds : 0;
    return subjectId === state.activeSubjectId ? base + getCurrentSessionElapsed(now) : base;
  }

  function getTargetSecondsForCurrentMode() {
    const t = state.timer;
    if (t.mode === 'pomodoro') {
      const f = Math.max(5, Number(t.pomodoroFocusMin) || 25);
      const b = Math.max(1, Number(t.pomodoroBreakMin) || 5);
      return t.status === 'break' ? b * 60 : f * 60;
    }
    if (t.mode === 'countdown') {
      return Math.max(60, Number(t.countdownMinutes || 30) * 60);
    }
    return 3600;
  }

  function commitStudySegment(memo = '') {
    const now = serverNow();
    const t = state.timer;
    const elapsed = getCurrentSessionElapsed(now);
    if (elapsed > 0) {
      const subj = getActiveSubject();
      subj.seconds += elapsed;
      if (elapsed > state.longestFocusSeconds) {
        state.longestFocusSeconds = elapsed;
      }
      state.sessions.unshift({
        id: `sess-${now}-${Math.random().toString(36).slice(2, 6)}`,
        subjectId: subj.id,
        startTs: t.sessionWallStart || now - elapsed * 1000,
        endTs: now,
        durationSeconds: elapsed,
        memo,
      });
    }
    t.sessionBaseSeconds = 0;
    t.sessionStartedAt = null;
    t.sessionWallStart = null;
  }

  function commitBreakSegment() {
    const now = serverNow();
    const t = state.timer;
    const brk = getCurrentBreakElapsed(now);
    if (brk > 0) state.totalBreakSeconds += brk;
    t.breakBaseSeconds = 0;
    t.breakStartedAt = null;
  }

  function computeLocalPeriodAndStreak(now = serverNow()) {
    const history = state?.dailyHistory || {};
    const todayKey = getTodayKey(new Date(now));
    const committed = (state?.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    const todayBase = committed + (Number(state?.timer?.sessionBaseSeconds) || 0);
    const isStudying = state?.timer?.status === 'studying' && Boolean(state?.timer?.sessionStartedAt);

    let past6 = 0;
    for (let i = 1; i < 7; i += 1) {
      past6 += Math.max(0, Number(history[getTodayKey(new Date(now - i * 86400000))]) || 0);
    }
    let past29 = past6;
    for (let i = 7; i < 30; i += 1) {
      past29 += Math.max(0, Number(history[getTodayKey(new Date(now - i * 86400000))]) || 0);
    }

    let streakDays = 0;
    const studiedToday = todayBase > 0 || isStudying;
    const startOffset = studiedToday ? 0 : 1;
    for (let i = startOffset; i < 365; i += 1) {
      const k = getTodayKey(new Date(now - i * 86400000));
      const sec = k === todayKey ? todayBase : Math.max(0, Number(history[k]) || 0);
      if (sec > 0 || (k === todayKey && isStudying)) streakDays += 1;
      else break;
    }

    return {
      weeklyBaseSeconds: past6 + todayBase,
      monthlyBaseSeconds: past29 + todayBase,
      streakDays,
    };
  }

  function buildLocalUserPublicSummary(now = serverNow()) {
    if (!currentUser || !state) return null;
    const activeSubj = getActiveSubject();
    const committed = (state.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    const timerBase = committed + (Number(state.timer?.sessionBaseSeconds) || 0);
    const stStatus = state.timer?.status || 'idle';
    const periodMeta = computeLocalPeriodAndStreak(now);
    return {
      userId: currentUser.id,
      username: currentUser.username,
      isGuest: Boolean(currentUser.isGuest),
      name: state.profile?.name || currentUser.username,
      avatar: state.profile?.avatar || '⚡',
      category: state.profile?.category || '자율 학습',
      quote: state.profile?.quote || '',
      dailyGoalSeconds: state.dailyGoalSeconds || 6 * 3600,
      isOnline: true,
      isBackgroundStudying: false,
      status: stStatus,
      subjectName: activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습',
      subjectColor: activeSubj?.color || '#ccff00',
      baseSeconds: timerBase,
      startedAt: stStatus === 'studying' ? state.timer.sessionStartedAt : null,
      updatedAt: now,
      ...periodMeta,
    };
  }

  function syncLocalUserIntoLiveLists(now = serverNow()) {
    if (!currentUser || currentUser.isGuest) return;
    const localSummary = buildLocalUserPublicSummary(now);
    if (!localSummary) return;
    const gIdx = globalUsers.findIndex((u) => u.userId === localSummary.userId);
    if (gIdx >= 0) globalUsers[gIdx] = { ...globalUsers[gIdx], ...localSummary };
    else globalUsers.push(localSummary);

    if (currentRoomDetail && Array.isArray(currentRoomDetail.members)) {
      const mIdx = currentRoomDetail.members.findIndex((m) => m.userId === localSummary.userId);
      if (mIdx >= 0) currentRoomDetail.members[mIdx] = { ...currentRoomDetail.members[mIdx], ...localSummary };
    }
  }

  function startStudying() {
    const now = serverNow();
    const t = state.timer;
    if (t.status === 'studying') return;
    if (t.status === 'break') commitBreakSegment();
    t.status = 'studying';
    t.sessionStartedAt = now;
    if (!t.sessionWallStart) {
      t.sessionWallStart = now - t.sessionBaseSeconds * 1000;
    }
    syncLocalUserIntoLiveLists(now);
    renderGlobalIndicators();
    requestWakeLock();
    scheduleSyncState(true, { timerAction: 'start' });
    renderAll();
  }

  function pauseStudying() {
    const now = serverNow();
    const t = state.timer;
    if (t.status === 'studying') {
      t.sessionBaseSeconds = getCurrentSessionElapsed(now);
      t.sessionStartedAt = null;
      if (t.sessionBaseSeconds > state.longestFocusSeconds) {
        state.longestFocusSeconds = t.sessionBaseSeconds;
      }
      t.status = 'idle';
    } else if (t.status === 'break') {
      commitBreakSegment();
      t.status = 'idle';
    }
    syncLocalUserIntoLiveLists(now);
    renderGlobalIndicators();
    releaseWakeLock();
    scheduleSyncState(true, { timerAction: 'pause' });
    renderAll();
  }

  /* ---- 장시간 공부 확인("아직 공부중이세요?") & 24시간 자동정지 안내 ---- */
  const STUDY_CHECK_INTERVAL_MS = 3 * 3600 * 1000;
  const STUDY_ACK_KEY = 'studymate-study-ack';
  const AUTOSTOP_ACK_KEY = 'studymate-autostop-ack';
  let studyCheckModalEl = null;

  function readStudyAck() {
    try { return JSON.parse(localStorage.getItem(STUDY_ACK_KEY) || 'null') || {}; } catch (_) { return {}; }
  }

  function closeStudyCheckModal() {
    if (studyCheckModalEl) {
      studyCheckModalEl.remove();
      studyCheckModalEl = null;
    }
  }

  function openStudyCheckModal(stretchMs) {
    if (studyCheckModalEl) return;
    const startedAt = state.timer.sessionStartedAt;
    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'alertdialog');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:20px;';
    wrap.innerHTML = `
      <div style="width:100%;max-width:340px;background:#111113;border:1px solid #2a2a2e;border-radius:20px;padding:24px 20px;text-align:center;color:#fafafa;font-family:inherit;box-shadow:0 20px 60px rgba(0,0,0,.6)">
        <div style="font-size:34px;margin-bottom:8px">⏰</div>
        <div style="font-size:18px;font-weight:800;margin-bottom:6px">아직 공부중이세요?</div>
        <div style="font-size:13px;color:#a1a1aa;line-height:1.5;margin-bottom:18px">
          타이머가 <b style="color:#ccff00">${formatDurationKo(Math.floor(stretchMs / 1000))}</b> 동안 계속 돌아가고 있어요.<br />
          자리를 비웠다면 지금 멈춰 주세요.
        </div>
        <button type="button" data-act="continue" style="width:100%;background:#ccff00;color:#09090b;border:0;border-radius:12px;padding:13px;font-weight:800;font-size:15px;margin-bottom:8px">네, 계속 공부 중이에요</button>
        <button type="button" data-act="stop" style="width:100%;background:transparent;color:#fafafa;border:1px solid #3f3f46;border-radius:12px;padding:12px;font-weight:700;font-size:14px">정지하고 기록하기</button>
      </div>`;
    wrap.querySelector('[data-act="continue"]').addEventListener('click', () => {
      try { localStorage.setItem(STUDY_ACK_KEY, JSON.stringify({ startedAt, ackAt: Date.now() })); } catch (_) {}
      closeStudyCheckModal();
    });
    wrap.querySelector('[data-act="stop"]').addEventListener('click', () => {
      closeStudyCheckModal();
      pauseStudying();
      showToast('⏸ 타이머를 정지하고 기록했어요.');
    });
    document.body.appendChild(wrap);
    studyCheckModalEl = wrap;
  }

  // 메인 루프에서 매초 호출
  function checkStudyPresencePrompt(now) {
    const t = state?.timer;
    if (!t) return;

    // 서버가 24시간 초과로 자동 정지한 경우 1회 안내
    if (t.autoStoppedAt) {
      let ack = 0;
      try { ack = Number(localStorage.getItem(AUTOSTOP_ACK_KEY)) || 0; } catch (_) {}
      if (Number(t.autoStoppedAt) > ack) {
        try { localStorage.setItem(AUTOSTOP_ACK_KEY, String(t.autoStoppedAt)); } catch (_) {}
        closeStudyCheckModal();
        showToast('⏹ 24시간 연속으로 공부해서 타이머가 자동으로 정지됐어요. (24시간까지만 기록돼요)');
      }
    }

    if (t.status !== 'studying' || !t.sessionStartedAt) {
      closeStudyCheckModal();
      return;
    }
    if (studyCheckModalEl) return;

    const ack = readStudyAck();
    const startedAt = Number(t.sessionStartedAt);
    const lastRef = Math.max(startedAt, ack.startedAt === startedAt ? Number(ack.ackAt) || 0 : 0);
    if (now - lastRef >= STUDY_CHECK_INTERVAL_MS) {
      openStudyCheckModal(now - startedAt);
    }
  }

  function toggleBreakMode() {
    const now = serverNow();
    const t = state.timer;
    if (t.status === 'break') {
      commitBreakSegment();
      startStudying();
      showToast('🔥 휴식을 마치고 다시 집중 모드로 전환했습니다.');
      return;
    }
    if (t.status === 'studying') {
      t.sessionBaseSeconds = getCurrentSessionElapsed(now);
      t.sessionStartedAt = null;
      if (t.sessionBaseSeconds > state.longestFocusSeconds) {
        state.longestFocusSeconds = t.sessionBaseSeconds;
      }
    }
    t.status = 'break';
    t.breakStartedAt = now;
    syncLocalUserIntoLiveLists(now);
    renderGlobalIndicators();
    releaseWakeLock();
    scheduleSyncState(true, { timerAction: 'break' });
    renderAll();
    showToast('☕ 휴식 전환 (순공 시간과 분리 측정)');
  }

  function finishCurrentSession() {
    const hadBreak = state.timer.status === 'break';
    if (hadBreak) commitBreakSegment();
    const elapsed = getCurrentSessionElapsed();
    if (elapsed > 0) {
      commitStudySegment();
      showToast(`✅ ${formatDurationKo(elapsed)} 집중 세션이 기록되었습니다!`);
    } else if (hadBreak) {
      showToast('☕ 휴식 시간을 정산했습니다.');
    }
    state.timer.status = 'idle';
    syncLocalUserIntoLiveLists();
    renderGlobalIndicators();
    releaseWakeLock();
    scheduleSyncState(true, { timerAction: 'pause' });
    renderAll();
  }

  function switchSubject(subjectId, autoStartIfIdle = false) {
    if (!state.subjects.some((s) => s.id === subjectId)) return;
    if (state.activeSubjectId === subjectId) {
      if (autoStartIfIdle && state.timer.status !== 'studying') startStudying();
      return;
    }
    const now = serverNow();
    const elapsed = getCurrentSessionElapsed(now);
    const wasStudying = state.timer.status === 'studying';
    if (elapsed >= 10) commitStudySegment();
    else if (elapsed > 0) state.timer.sessionBaseSeconds = elapsed;

    state.activeSubjectId = subjectId;
    if (wasStudying) {
      state.timer.sessionStartedAt = now;
      state.timer.sessionWallStart = now - state.timer.sessionBaseSeconds * 1000;
    } else if (autoStartIfIdle) {
      startStudying();
      return;
    }
    syncLocalUserIntoLiveLists(now);
    renderGlobalIndicators();
    scheduleSyncState(true);
    renderAll();
  }

  function checkTimerCompletion(now) {
    const t = state.timer;
    if (t.mode !== 'stopwatch') {
      const target = getTargetSecondsForCurrentMode();
      if (t.status === 'studying') {
        const elapsed = getCurrentSessionElapsed(now);
        if (elapsed >= target) {
          commitStudySegment(t.mode === 'pomodoro' ? `뽀모도로 ${t.pomodoroCycle}회차 완주` : '목표 카운트다운 완주');
          audioEngine.playChime();
          if (t.mode === 'pomodoro') {
            t.pomodoroCycle += 1;
            t.status = 'break';
            t.breakBaseSeconds = 0;
            t.breakStartedAt = now;
            releaseWakeLock();
            showToast('🍅 집중 완료! 잠깐 휴식을 취하세요.');
            sendOsNotification('🍅 뽀모도로 집중 완료!', '잠깐 휴식을 취한 뒤 다음 세션을 시작하세요.');
          } else {
            t.status = 'idle';
            releaseWakeLock();
            showToast('🎉 목표 카운트다운을 완주해 세션이 기록되었습니다!');
            sendOsNotification('⏳ 카운트다운 완료!', '목표 집중 시간을 완주해 세션이 기록되었습니다.');
          }
          scheduleSyncState(true);
          renderAll();
        }
      } else if (t.status === 'break' && t.mode === 'pomodoro') {
        const brkElapsed = getCurrentBreakElapsed(now);
        if (brkElapsed >= target) {
          commitBreakSegment();
          t.status = 'idle';
          audioEngine.playChime();
          showToast('🔔 휴식 종료! 다음 집중을 시작해볼까요?');
          sendOsNotification('🔔 휴식 종료!', '이제 다음 집중 세션을 시작해볼까요?');
          scheduleSyncState(true);
          renderAll();
        }
      }
    }

    if (currentRoomDetail?.sprint && currentRoomDetail.sprint.endsAt <= now) {
      const label = currentRoomDetail.sprint.label;
      currentRoomDetail.sprint = null;
      audioEngine.playChime();
      spawnCheerParticles('🚀');
      showToast(`🚀 [${label}] 방 스프린트를 완주했습니다!`);
      sendOsNotification('🚀 스프린트 완주!', `[${label}] 스터디방 스프린트를 완주했습니다!`, { roomId: currentRoomId });
      renderRoomSprint(now);
    }

    const totalNow = getTotalStudySeconds(now);
    const goalTarget = Math.max(600, state.dailyGoalSeconds || 21600);
    if (!dailyGoalMetTracker || dailyGoalMetTracker.dateKey !== state.dateKey) {
      dailyGoalMetTracker = { dateKey: state.dateKey, met: totalNow >= goalTarget };
    } else if (!dailyGoalMetTracker.met && totalNow >= goalTarget) {
      dailyGoalMetTracker.met = true;
      audioEngine.playChime();
      spawnCheerParticles('🎉');
      showToast('🎯 오늘 목표 공부 시간을 100% 달성했습니다!');
      sendOsNotification('🎯 일일 목표 100% 달성!', '오늘 목표 공부 시간을 모두 채웠습니다!');
    }
  }

  /* =========================================================
   * 통합 SSE 스트림 & 실시간 동기화
   * ========================================================= */
  function connectSseStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (!authToken) return;

    const params = new URLSearchParams({ token: authToken, clientId: tabClientId });
    if (currentRoomId) params.set('roomId', currentRoomId);
    const url = `/api/events?${params.toString()}`;

    eventSource = new EventSource(url);

    eventSource.addEventListener('global-snapshot', (e) => {
      const data = JSON.parse(e.data);
      updateClockOffset(data.serverTime);
      globalUsers = data.users || [];
      allRoomsList = data.rooms || [];
      el.syncStatusPill.textContent = '실시간';
      if (data.selfState && typeof data.stateVersion === 'number' && data.stateVersion > stateVersion && !stateDirty) {
        state = data.selfState;
        stateVersion = data.stateVersion;
        renderAll();
      } else if (stateDirty) {
        scheduleSyncState(true);
      }
      renderGlobalIndicators();
      renderHomeMyRoomChip();
      if (activeView === 'everyone') renderEveryoneBoard();
      if (activeView === 'rooms' && !currentRoomId) renderRoomsLobby();
    });

    eventSource.addEventListener('self-state-sync', (e) => {
      const data = JSON.parse(e.data);
      updateClockOffset(data.serverTime);
      if (data.sourceClientId === tabClientId || !data.state) return;
      if (typeof data.stateVersion === 'number' && data.stateVersion >= stateVersion) {
        state = data.state;
        stateVersion = data.stateVersion;
        stateDirty = false;
        renderAll();
      }
    });

    const scheduleBoardRefreshFromSse = () => {
      if (sseBoardThrottleTimer) return;
      sseBoardThrottleTimer = setTimeout(() => {
        sseBoardThrottleTimer = null;
        renderGlobalIndicators();
        if (activeView === 'everyone') renderEveryoneBoard();
        if (activeView === 'rooms' && currentRoomId && currentRoomDetail) renderRoomDesks();
      }, 500);
    };

    eventSource.addEventListener('user-update', (e) => {
      const data = JSON.parse(e.data);
      const u = data.user;
      if (!u || u.isGuest) return;
      const idx = globalUsers.findIndex((x) => x.userId === u.userId);
      if (idx >= 0) globalUsers[idx] = u;
      else globalUsers.push(u);

      if (currentRoomDetail && Array.isArray(currentRoomDetail.members)) {
        const mIdx = currentRoomDetail.members.findIndex((m) => m.userId === u.userId);
        if (mIdx >= 0) {
          currentRoomDetail.members[mIdx] = u;
        }
      }

      scheduleBoardRefreshFromSse();
    });

    eventSource.addEventListener('room-list-update', (e) => {
      const data = JSON.parse(e.data);
      const joinedMap = new Set(allRoomsList.filter((r) => r.isJoined).map((r) => r.roomId));
      allRoomsList = (data.rooms || []).map((r) => ({
        ...r,
        isJoined: r.isJoined || joinedMap.has(r.roomId) || r.roomId === currentRoomId,
      }));
      renderHomeMyRoomChip();
      if (activeView === 'rooms' && !currentRoomId) renderRoomsLobby();
    });

    eventSource.addEventListener('room-snapshot', (e) => {
      const data = JSON.parse(e.data);
      if (data.room && data.room.roomId === currentRoomId) {
        currentRoomDetail = data.room;
        renderRoomInside();
      }
    });

    eventSource.addEventListener('room-chat', (e) => {
      const msg = JSON.parse(e.data);
      if (currentRoomDetail && msg.roomId === currentRoomId) {
        currentRoomDetail.chat = currentRoomDetail.chat || [];
        if (!currentRoomDetail.chat.some((c) => c.id === msg.id)) {
          currentRoomDetail.chat.push(msg);
          renderRoomChat();
        }
      }
    });

    eventSource.addEventListener('room-cheer', (e) => {
      const cheer = JSON.parse(e.data);
      if (currentRoomDetail && cheer.roomId === currentRoomId) {
        currentRoomDetail.chat = currentRoomDetail.chat || [];
        if (!currentRoomDetail.chat.some((c) => c.id === cheer.id)) {
          currentRoomDetail.chat.push(cheer);
          renderRoomChat();
        }
        if (cheer.fromId !== currentUser?.id) {
          spawnCheerParticles(cheer.emoji || '🔥');
          showToast(cheer.text);
        }
      }
    });

    eventSource.addEventListener('room-nudge', (e) => {
      const nudge = JSON.parse(e.data);
      if (currentRoomDetail && nudge.roomId === currentRoomId) {
        currentRoomDetail.chat = currentRoomDetail.chat || [];
        if (!currentRoomDetail.chat.some((c) => c.id === nudge.id)) {
          currentRoomDetail.chat.push(nudge);
          renderRoomChat();
        }
        if (nudge.fromId !== currentUser?.id && (!nudge.toId || nudge.toId === currentUser?.id)) {
          audioEngine.playNudgeSound();
          spawnCheerParticles('⚡');
          showToast(nudge.text);
          sendOsNotification('⚡ STUDYMATE 집중 신호', nudge.text, { roomId: nudge.roomId });
        }
      }
    });

    eventSource.addEventListener('room-sprint', (e) => {
      const data = JSON.parse(e.data);
      if (currentRoomDetail && data.roomId === currentRoomId) {
        currentRoomDetail.sprint = data.sprint || null;
        if (data.chatMsg) {
          currentRoomDetail.chat = currentRoomDetail.chat || [];
          if (!currentRoomDetail.chat.some((c) => c.id === data.chatMsg.id)) {
            currentRoomDetail.chat.push(data.chatMsg);
            renderRoomChat();
          }
        }
        renderRoomSprint(Date.now());
        if (data.sprint && data.sprint.startedById !== currentUser?.id) {
          audioEngine.playChime();
          spawnCheerParticles('🚀');
          showToast(`🚀 ${data.sprint.startedBy}님이 [${data.sprint.label}] 같이 달리기를 시작했습니다!`);
        }
      }
    });

    eventSource.addEventListener('room-coop-goal', (e) => {
      const data = JSON.parse(e.data);
      if (currentRoomDetail && data.roomId === currentRoomId) {
        currentRoomDetail.coopGoalSeconds = data.coopGoalSeconds;
        renderRoomCoopGoal(Date.now());
      }
    });

    eventSource.addEventListener('room-deleted', (e) => {
      const data = JSON.parse(e.data);
      if (data.roomId === currentRoomId) {
        currentRoomId = null;
        currentRoomDetail = null;
        showToast('스터디방이 삭제되었습니다.');
        refreshRoomsList();
        renderRoomsLobby();
      }
    });

    eventSource.addEventListener('room-kicked', (e) => {
      const data = JSON.parse(e.data);
      if (data.roomId === currentRoomId) {
        currentRoomId = null;
        currentRoomDetail = null;
        renderRoomsLobby();
      }
      refreshRoomsList();
      showToast(`🚪 [${data.roomName || '스터디방'}]에서 내보내졌습니다.`);
    });

    eventSource.addEventListener('global-cheer', (e) => {
      const c = JSON.parse(e.data);
      if (c.fromId !== currentUser?.id && (!c.toId || c.toId === currentUser?.id)) {
        spawnCheerParticles(c.emoji || '🔥');
        showToast(`${c.fromName}님이 ${c.emoji} 응원을 보냈습니다!`);
      }
    });

    eventSource.addEventListener('user-notification', (e) => {
      const data = JSON.parse(e.data);
      const notif = data.notification;
      if (!notif) return;
      if (!userNotifications.some((n) => n.id === notif.id)) {
        userNotifications.unshift(notif);
        if (userNotifications.length > 30) userNotifications.length = 30;
      }
      renderNotificationsUi();
      if (document.visibilityState !== 'visible') {
        sendOsNotification(notif.title || 'STUDYMATE', notif.body || '', { roomId: notif.roomId, tag: notif.id });
      }
    });

    eventSource.onerror = () => {
      el.syncStatusPill.textContent = '재연결 중';
    };
  }

  /* =========================================================
   * 뷰 전환 & 공통 시계/지표 렌더링
   * ========================================================= */
  function switchView(viewName) {
    activeView = viewName;
    el.navButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === viewName);
    });
    el.viewPages.forEach((sec) => {
      sec.classList.toggle('active', sec.dataset.view === viewName);
    });
    if (state) updateTopbarLiveTimer(serverNow());

    if (viewName === 'rooms') {
      if (currentRoomId && currentRoomDetail) renderRoomInside();
      else {
        refreshRoomsList();
        renderRoomsLobby();
      }
    } else if (viewName === 'everyone') {
      refreshLiveUsers();
      renderEveryoneBoard();
    } else if (viewName === 'stats') {
      timetableScrolledOnce = false;
      renderStatsKpis();
      renderTimetable();
      renderWeeklyChart();
      renderSubjectDonut();
      renderSessionLogs();
      renderShareCardCanvas();
      el.sharePreviewTextarea.value = generateShareReport();
    } else if (viewName === 'settings') {
      syncSettingsFormValues();
    }
  }

  function isUserTimerRunning(u) {
    if (!u) return false;
    if (u.userId === currentUser?.id && state?.timer) {
      return state.timer.status === 'studying' && Boolean(state.timer.sessionStartedAt);
    }
    return u.status === 'studying' || Boolean(u.startedAt);
  }

  function computeLiveUserSeconds(u, now) {
    const base = Math.max(0, Number(u.baseSeconds) || 0);
    if (isUserTimerRunning(u) && u.startedAt) {
      return base + Math.max(0, Math.floor((now - u.startedAt) / 1000));
    }
    return base;
  }

  function computeLiveUserPeriodSeconds(u, now, period = everyoneRankPeriod) {
    if (period === 'today') return computeLiveUserSeconds(u, now);
    const base =
      period === 'week'
        ? Math.max(0, Number(u.weeklyBaseSeconds ?? u.baseSeconds) || 0)
        : Math.max(0, Number(u.monthlyBaseSeconds ?? u.baseSeconds) || 0);
    if (isUserTimerRunning(u) && u.startedAt) {
      return base + Math.max(0, Math.floor((now - u.startedAt) / 1000));
    }
    return base;
  }

  function renderClockDisplays(now = serverNow()) {
    const d = new Date(now);
    const weekDays = ['일', '월', '화', '수', '목', '금', '토'];
    const dateShort = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} (${weekDays[d.getDay()]})`;
    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

    if (window.innerWidth <= 640) {
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      el.topLiveClock.textContent = `${mm}.${dd} ${hm}`;
    } else {
      el.topLiveClock.textContent = `${dateShort} ${timeStr}`;
    }
    el.everyoneClockTime.textContent = timeStr;
    el.everyoneClockDate.textContent = `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${weekDays[d.getDay()]}요일`;
  }

  function renderGlobalIndicators() {
    const studying = globalUsers.filter((u) => !u.isGuest && isUserTimerRunning(u)).length;
    el.sidebarLiveBadge.textContent = `● ${studying}명 공부 중`;
    el.zenOnlineCount.textContent = `● ${studying}명 공부 중`;
  }

  function updateTopbarLiveTimer(now = serverNow()) {
    if (!el.topbarLiveTimerPill || !el.topbarLiveTimerText || !state?.timer) return;
    const t = state.timer;
    const active = t.status === 'studying' || t.status === 'break';
    if (!active || activeView === 'timer') {
      el.topbarLiveTimerPill.classList.add('hidden');
      return;
    }
    const subj = getActiveSubject();
    if (t.status === 'break') {
      el.topbarLiveTimerText.textContent = `☕ 휴식 ${formatHMS(getCurrentBreakElapsed(now))}`;
    } else {
      el.topbarLiveTimerText.textContent = `🔥 ${formatHMS(getCurrentSessionElapsed(now))} · ${subj.name}`;
    }
    el.topbarLiveTimerPill.classList.remove('hidden');
  }

  function renderThemeAndShell() {
    document.documentElement.setAttribute('data-theme', state.theme || 'dark');
    document.documentElement.setAttribute('data-accent', state.accent || 'lime');

    el.sidebarUserAvatar.textContent = state.profile.avatar || '⚡';
    el.sidebarUserName.textContent = state.profile.name || '나';
    el.sidebarUserCategory.textContent = state.profile.category || '자율 학습';
    if (el.topbarAccountAvatar) el.topbarAccountAvatar.textContent = state.profile.avatar || '⚡';
    if (el.topbarAccountName) el.topbarAccountName.textContent = currentUser?.isGuest ? '게스트' : (state.profile.name || '나');
    if (el.settingsAccountMeta && currentUser) {
      el.settingsAccountMeta.textContent = currentUser.isGuest
        ? `${state.profile.name} · 임시 게스트 계정 (@${currentUser.username})`
        : `${state.profile.name} · 정식 회원 (@${currentUser.username})`;
    }
    if (el.settingsAccountBadge && currentUser) {
      el.settingsAccountBadge.textContent = currentUser.isGuest ? '게스트' : '정식 회원';
    }

    el.ddayTitleText.textContent = state.dday.title || '목표 달성';
    const target = new Date(`${state.dday.date}T00:00:00`);
    const todayZero = new Date(`${getTodayKey()}T00:00:00`);
    const diffDays = Math.round((target - todayZero) / (1000 * 60 * 60 * 24));
    el.ddayValueText.textContent = Number.isNaN(diffDays)
      ? 'D-Day'
      : diffDays === 0
      ? 'D-DAY'
      : diffDays > 0
      ? `D-${diffDays}`
      : `D+${Math.abs(diffDays)}`;

    el.timerHeroCard.classList.remove('timer-style-ring', 'timer-style-digital', 'timer-style-compact');
    el.timerHeroCard.classList.add(`timer-style-${state.timerStyle || 'ring'}`);
  }

  /* =========================================================
   * [VIEW 1] 타이머 · 과목 · 할 일 · 사운드 랩
   * ========================================================= */
  function renderTimerSuboptions() {
    const t = state.timer;
    el.modeTabs.forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === t.mode));

    if (t.mode === 'pomodoro') {
      const f = Number(t.pomodoroFocusMin) || 25;
      const b = Number(t.pomodoroBreakMin) || 5;
      const presets = [
        [25, 5],
        [50, 10],
        [45, 15],
        [90, 20],
      ];
      el.timerSuboptions.innerHTML = `
        ${presets
          .map(
            ([pf, pb]) =>
              `<button type="button" class="preset-pill${f === pf && b === pb ? ' active' : ''}" data-pomo="${pf}-${pb}">${pf}/${pb}</button>`
          )
          .join('')}
        <span class="preset-pill">🍅 ${t.pomodoroCycle}회차</span>
      `;
      el.timerSuboptions.querySelectorAll('[data-pomo]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const [pf, pb] = btn.dataset.pomo.split('-').map(Number);
          t.pomodoroFocusMin = pf;
          t.pomodoroBreakMin = pb;
          scheduleSyncState(true);
          renderTimerSuboptions();
          renderTimerDynamic();
        });
      });
    } else if (t.mode === 'countdown') {
      el.timerSuboptions.innerHTML = `
        ${[15, 30, 60, 90]
          .map(
            (m) =>
              `<button type="button" class="preset-pill${Number(t.countdownMinutes) === m ? ' active' : ''}" data-cd="${m}">${m}분</button>`
          )
          .join('')}
        <input type="number" id="customCountdownInput" class="input-field custom-min-input" min="1" max="300" value="${t.countdownMinutes}" />
        <span style="font-size:0.73rem;color:var(--text-muted)">분</span>
      `;
      el.timerSuboptions.querySelectorAll('[data-cd]').forEach((btn) => {
        btn.addEventListener('click', () => {
          t.countdownMinutes = Number(btn.dataset.cd);
          scheduleSyncState(true);
          renderTimerSuboptions();
          renderTimerDynamic();
        });
      });
      document.getElementById('customCountdownInput').addEventListener('change', (e) => {
        t.countdownMinutes = Math.max(1, Math.min(300, Number(e.target.value) || 30));
        scheduleSyncState(true);
        renderTimerSuboptions();
        renderTimerDynamic();
      });
    } else {
      el.timerSuboptions.innerHTML = `<span style="font-size:0.74rem;color:var(--text-muted)">휴식 전환 시 순공 시간은 멈추고 휴식만 따로 측정돼요</span>`;
    }
  }

  function renderTimerDynamic(now = Date.now()) {
    const t = state.timer;
    const subj = getActiveSubject();
    const sessionElapsed = getCurrentSessionElapsed(now);
    const breakElapsed = getCurrentBreakElapsed(now);
    const totalStudy = getTotalStudySeconds(now);
    const totalBreak = getTotalBreakSeconds(now);

    el.timerHeroCard.setAttribute('data-status', t.status);
    el.activeSubjectDot.style.background = subj.color;
    el.activeSubjectLabel.textContent = `${subj.emoji} ${subj.name}`;

    let mainText = '00:00:00';
    let progress = 0;

    if (t.status === 'break') {
      if (t.mode === 'pomodoro') {
        const target = getTargetSecondsForCurrentMode();
        mainText = formatHMS(Math.max(0, target - breakElapsed));
        progress = Math.min(1, breakElapsed / target);
      } else {
        mainText = formatHMS(breakElapsed);
        progress = (breakElapsed % 1800) / 1800;
      }
      el.timerStatusPill.textContent = '휴식 중';
      el.timerSecondaryReadout.textContent = `이번 세션 ${formatHMS(sessionElapsed)} · 눌러서 재개`;
    } else if (t.mode === 'stopwatch') {
      mainText = formatHMS(sessionElapsed);
      progress = t.status === 'studying' || sessionElapsed > 0 ? (sessionElapsed % 3600) / 3600 || 1 : 0;
      el.timerStatusPill.textContent = t.status === 'studying' ? '집중 중' : '대기 중';
      el.timerSecondaryReadout.textContent = t.status === 'studying' ? '눌러서 일시정지' : '눌러서 시작하기';
    } else {
      const target = getTargetSecondsForCurrentMode();
      mainText = formatHMS(Math.max(0, target - sessionElapsed));
      progress = Math.min(1, sessionElapsed / target);
      el.timerStatusPill.textContent =
        t.status === 'studying'
          ? t.mode === 'pomodoro'
            ? `뽀모도로 ${t.pomodoroCycle}회차`
            : '카운트다운'
          : '대기 중';
      el.timerSecondaryReadout.textContent = `진행 ${formatHMS(sessionElapsed)}`;
    }

    el.timerDigits.textContent = mainText;
    el.timerProgressCircle.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
    el.timerProgressCircle.style.strokeDashoffset = `${RING_CIRCUMFERENCE * (1 - progress)}`;

    if (t.status === 'studying') {
      el.startPauseBtn.classList.add('running');
      el.startPauseIcon.textContent = '⏸';
      el.startPauseText.textContent = '일시정지';
    } else {
      el.startPauseBtn.classList.remove('running');
      el.startPauseIcon.textContent = '▶';
      el.startPauseText.textContent = sessionElapsed > 0 && t.status === 'idle' ? '이어서 공부' : '공부 시작';
    }

    el.toggleBreakBtn.classList.toggle('active', t.status === 'break');
    el.toggleBreakText.textContent = t.status === 'break' ? '공부 재개' : '휴식 전환';
    el.finishSessionBtn.disabled = sessionElapsed === 0 && breakElapsed === 0;

    // 상단 총 순공 배너
    el.heroTotalStudy.textContent = formatHMS(totalStudy);
    const goalSec = Math.max(600, state.dailyGoalSeconds);
    const goalPct = Math.min(100, Math.round((totalStudy / goalSec) * 100));
    el.dailyGoalLabel.textContent = formatDurationKo(goalSec);
    el.dailyGoalPercent.textContent = `${goalPct}%`;
    el.dailyGoalBar.style.width = `${goalPct}%`;

    const denom = totalStudy + totalBreak;
    const eff = denom === 0 ? 100 : Math.round((totalStudy / denom) * 100);
    el.statFocusEfficiency.textContent = `${eff}%`;
    el.statLongestFocus.textContent = formatMS(Math.max(state.longestFocusSeconds, sessionElapsed));
    el.statTotalBreak.textContent = formatHMS(totalBreak);

    // Zen + 상단바 미니 타이머 동기화
    updateTopbarLiveTimer(now);
    el.zenDigits.textContent = mainText;
    el.zenSubjectBadge.textContent = `${subj.emoji} ${subj.name}`;
    el.zenStatusPill.textContent = el.timerStatusPill.textContent;
    el.zenStartPauseBtn.textContent = t.status === 'studying' ? '⏸ 일시정지 (Space)' : '▶ 시작 (Space)';
    el.zenBreakBtn.textContent = t.status === 'break' ? '🔥 공부 재개 (B)' : '☕ 휴식 전환 (B)';

    if (t.status === 'studying') {
      document.title = `🔥 ${mainText} · ${subj.name} — STUDYMATE`;
    } else if (t.status === 'break') {
      document.title = `☕ ${mainText} — STUDYMATE`;
    } else {
      document.title = 'STUDYMATE — 열공 스터디룸';
    }
  }

  function renderSubjects() {
    const now = Date.now();
    const totalStudy = Math.max(1, getTotalStudySeconds(now));
    el.subjectList.innerHTML = '';
    if (el.quickSubjectBar) el.quickSubjectBar.innerHTML = '';

    state.subjects.forEach((subj) => {
      const liveSec = getSubjectLiveSeconds(subj.id, now);
      const pct = Math.min(100, Math.round((liveSec / totalStudy) * 100));
      const isActive = subj.id === state.activeSubjectId;

      if (el.quickSubjectBar) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `quick-subj-chip${isActive ? ' active' : ''}`;
        chip.dataset.quickSubj = subj.id;
        chip.innerHTML = `<span class="quick-subj-dot" style="background:${escapeHtml(subj.color)}"></span><span>${escapeHtml(subj.emoji)} ${escapeHtml(subj.name)}</span>`;
        chip.addEventListener('click', () => switchSubject(subj.id, false));
        el.quickSubjectBar.appendChild(chip);
      }

      const card = document.createElement('div');
      card.className = `subject-item${isActive ? ' active' : ''}`;
      card.dataset.subjectId = subj.id;
      card.innerHTML = `
        <div class="subject-row-top">
          <div class="subject-name-wrap">
            <span class="subject-color-dot" style="background:${escapeHtml(subj.color)}"></span>
            <span class="subject-name">${escapeHtml(subj.emoji)} ${escapeHtml(subj.name)}</span>
          </div>
          <div class="subject-actions-right">
            <span class="subject-time">${formatHMS(liveSec)}</span>
            <span class="subject-play-badge">${isActive && state.timer.status === 'studying' ? '집중중' : '▶'}</span>
            <button type="button" class="subject-edit-btn" data-edit-subj="${escapeHtml(subj.id)}" title="과목 수정">✎</button>
            ${state.subjects.length > 1 ? `<button type="button" class="subject-del-btn" data-del-subj="${escapeHtml(subj.id)}" title="삭제">✕</button>` : ''}
          </div>
        </div>
        <div class="subject-bar-track">
          <div class="subject-bar-fill" style="width:${pct}%; background:${escapeHtml(subj.color)}"></div>
        </div>
      `;

      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-del-subj]') || e.target.closest('[data-edit-subj]')) return;
        switchSubject(subj.id, true);
      });

      const editBtn = card.querySelector('[data-edit-subj]');
      if (editBtn) {
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingSubjectId = subj.id;
          if (el.editSubjectName) el.editSubjectName.value = subj.name;
          if (el.editSubjectEmoji) el.editSubjectEmoji.value = subj.emoji || '📚';
          if (el.editSubjectColorPicker) {
            el.editSubjectColorPicker.querySelectorAll('.color-dot').forEach((d) => {
              d.classList.toggle('active', d.dataset.color === subj.color);
            });
          }
          el.editSubjectModal?.showModal();
          el.editSubjectName?.focus();
        });
      }

      const delBtn = card.querySelector('[data-del-subj]');
      if (delBtn) {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.subjects.length <= 1) return;
          if (state.activeSubjectId === subj.id && state.timer.status === 'studying') {
            commitStudySegment();
            state.timer.status = 'idle';
          }
          state.subjects = state.subjects.filter((s) => s.id !== subj.id);
          if (state.activeSubjectId === subj.id) state.activeSubjectId = state.subjects[0].id;
          scheduleSyncState(true);
          renderAll();
        });
      }
      el.subjectList.appendChild(card);
    });

    [el.todoSubjectSelect, el.manualSubjectSelect].forEach((sel) => {
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = state.subjects
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.emoji)} ${escapeHtml(s.name)}</option>`)
        .join('');
      sel.value = state.subjects.some((s) => s.id === prev) ? prev : state.activeSubjectId;
    });
  }

  function updateSubjectLiveTimes(now = Date.now()) {
    const totalStudy = Math.max(1, getTotalStudySeconds(now));
    el.subjectList.querySelectorAll('.subject-item').forEach((card) => {
      const liveSec = getSubjectLiveSeconds(card.dataset.subjectId, now);
      const pct = Math.min(100, Math.round((liveSec / totalStudy) * 100));
      const tEl = card.querySelector('.subject-time');
      const fEl = card.querySelector('.subject-bar-fill');
      if (tEl) tEl.textContent = formatHMS(liveSec);
      if (fEl) fEl.style.width = `${pct}%`;
    });
  }

  function renderPinnedTaskUI() {
    const pinned = state.todos.find((t) => t.id === state.pinnedTodoId && !t.done);
    if (!pinned) {
      el.pinnedTaskBanner.classList.add('hidden');
      el.zenPinnedTask.classList.add('hidden');
      return;
    }
    el.pinnedTaskBanner.classList.remove('hidden');
    el.pinnedTaskText.textContent = pinned.text;
    el.zenPinnedTask.classList.remove('hidden');
    el.zenPinnedTaskText.textContent = pinned.text;
  }

  function renderTodos() {
    const total = state.todos.length;
    const doneCount = state.todos.filter((t) => t.done).length;
    el.todoBadgeCount.textContent = `${doneCount}/${total}`;
    el.todoProgressText.textContent = `${doneCount} / ${total} 완료 · 📌 핀으로 타이머 고정`;

    if (total === 0) {
      el.todoList.innerHTML = '<li class="empty-hint">오늘 집중해서 끝낼 할 일을 추가해보세요!</li>';
      renderPinnedTaskUI();
      return;
    }

    el.todoList.innerHTML = '';
    state.todos.forEach((todo) => {
      const subj = state.subjects.find((s) => s.id === todo.subjectId) || state.subjects[0];
      const isPinned = state.pinnedTodoId === todo.id && !todo.done;
      const li = document.createElement('li');
      li.className = `todo-item${todo.done ? ' completed' : ''}${isPinned ? ' pinned' : ''}`;
      li.innerHTML = `
        <input type="checkbox" class="todo-checkbox" ${todo.done ? 'checked' : ''} />
        <span class="todo-text">${escapeHtml(todo.text)}</span>
        <span class="todo-tag">${escapeHtml(subj.emoji)}</span>
        <button type="button" class="todo-pin-btn${isPinned ? ' active' : ''}" title="핀 고정">📌</button>
        <button type="button" class="todo-del-btn" title="삭제">✕</button>
      `;
      li.querySelector('.todo-checkbox').addEventListener('change', (e) => {
        todo.done = e.target.checked;
        if (todo.done && state.pinnedTodoId === todo.id) state.pinnedTodoId = null;
        scheduleSyncState();
        renderTodos();
      });
      li.querySelector('.todo-pin-btn').addEventListener('click', () => {
        if (todo.done) return;
        state.pinnedTodoId = state.pinnedTodoId === todo.id ? null : todo.id;
        scheduleSyncState();
        renderTodos();
      });
      li.querySelector('.todo-del-btn').addEventListener('click', () => {
        if (state.pinnedTodoId === todo.id) state.pinnedTodoId = null;
        state.todos = state.todos.filter((t) => t.id !== todo.id);
        scheduleSyncState();
        renderTodos();
      });
      el.todoList.appendChild(li);
    });
    renderPinnedTaskUI();
  }

  function renderSoundMixer() {
    el.muteAllSoundsBtn.textContent = soundTracksState.muted ? '🔇 음소거 해제' : '🔊 소리 끄기';
    el.soundMixerList.innerHTML = '';
    SOUND_DEFS.forEach((def) => {
      const ts = soundTracksState.tracks[def.id];
      const row = document.createElement('div');
      row.className = `sound-row${ts.active ? ' active' : ''}`;
      row.innerHTML = `
        <button type="button" class="sound-toggle-btn"><span>${def.emoji}</span><span>${def.label}</span></button>
        <input type="range" class="sound-slider" min="0" max="100" value="${ts.volume}" />
        <span class="sound-vol-label">${ts.active ? `${ts.volume}%` : 'OFF'}</span>
      `;
      row.querySelector('.sound-toggle-btn').addEventListener('click', () => {
        ts.active = !ts.active;
        if (ts.active) audioEngine.startTrack(def.id, ts.volume);
        else audioEngine.stopTrack(def.id);
        renderSoundMixer();
      });
      row.querySelector('.sound-slider').addEventListener('input', (e) => {
        const val = Number(e.target.value);
        ts.volume = val;
        if (!ts.active && val > 0) {
          ts.active = true;
          audioEngine.startTrack(def.id, val);
          row.classList.add('active');
        } else {
          audioEngine.setVolume(def.id, val);
        }
        row.querySelector('.sound-vol-label').textContent = ts.active ? `${val}%` : 'OFF';
      });
      el.soundMixerList.appendChild(row);
    });
  }

  /* =========================================================
   * [VIEW 2] 스터디룸 (로비 & 비밀번호 방 입장 & 책상 그리드)
   * ========================================================= */
  function renderHomeMyRoomChip() {
    if (!el.homeMyRoomChip) return;
    const joined = allRoomsList.filter((r) => r.isJoined);
    const activeRoom = joined.find((r) => r.roomId === currentRoomId) || joined[0];
    if (!activeRoom) {
      el.homeMyRoomChip.classList.add('hidden');
      return;
    }
    el.homeMyRoomChip.classList.remove('hidden');
    el.homeMyRoomChip.textContent = `${activeRoom.name} · ${activeRoom.studyingCount}명 집중`;
    el.homeMyRoomChip.dataset.quickRoomId = activeRoom.roomId;
  }

  async function refreshRoomsList() {
    try {
      const data = await apiRequest('/api/rooms');
      allRoomsList = data.rooms || [];
      renderHomeMyRoomChip();
      if (activeView === 'rooms' && !currentRoomId) renderRoomsLobby();
    } catch (_) {}
  }

  function renderRoomCardElement(r) {
    const isFull = r.memberCount >= r.maxMembers && !r.isJoined;
    const capPct = Math.min(100, Math.round((r.memberCount / Math.max(1, r.maxMembers)) * 100));
    const card = document.createElement('div');
    card.className = 'room-card';
    card.innerHTML = `
      <div class="room-card-top">
        <h4 class="room-card-title">${escapeHtml(r.name)}</h4>
        <div class="inline-form-row" style="gap:5px">
          ${r.isJoined ? '<span class="room-cat-badge" style="color:var(--accent-text);border-color:var(--accent)">참여 중</span>' : ''}
          ${isFull ? '<span class="room-full-badge">만석</span>' : ''}
          <span class="room-lock-badge">${r.hasPassword ? '🔒 비번' : '공개'}</span>
        </div>
      </div>
      <p class="room-card-desc">${escapeHtml(r.description || '함께 순공 시간을 채워가는 스터디방')}</p>
      <div class="room-cap-track"><div class="room-cap-fill" style="width:${capPct}%"></div></div>
      <div class="room-card-footer">
        <span class="room-cat-badge">${escapeHtml(r.category)}</span>
        <span>${r.studyingCount}명 집중 · ${r.memberCount}/${r.maxMembers}</span>
      </div>
    `;
    card.addEventListener('click', () => attemptEnterRoom(r));
    return card;
  }

  function setRoomLobbyTab(tabName) {
    activeRoomLobbyTab = tabName;
    if (el.roomLobbyTabs) {
      el.roomLobbyTabs.forEach((b) => b.classList.toggle('active', b.dataset.roomLobbyTab === tabName));
    }
    if (el.roomMineSection) el.roomMineSection.classList.toggle('hidden', tabName !== 'mine');
    if (el.roomExploreSection) el.roomExploreSection.classList.toggle('hidden', tabName !== 'explore');
  }

  function renderRoomsLobby() {
    el.roomLobbyView.classList.remove('hidden');
    el.roomInsideView.classList.add('hidden');

    const myRoomsAll = allRoomsList.filter((r) => r.isJoined);
    if (el.myRoomsCountBadge) el.myRoomsCountBadge.textContent = String(myRoomsAll.length);
    if (el.allRoomsCountBadge) el.allRoomsCountBadge.textContent = String(allRoomsList.length);

    setRoomLobbyTab(activeRoomLobbyTab);

    el.myRoomsGrid.innerHTML = '';
    if (myRoomsAll.length === 0) {
      el.myRoomsGrid.innerHTML = '<div class="empty-hint">아직 참여 중인 스터디룸이 없습니다. 새 공부방을 만들거나 "전체 방 탐색"에서 입장해보세요.</div>';
    } else {
      myRoomsAll.forEach((r) => el.myRoomsGrid.appendChild(renderRoomCardElement(r)));
    }

    const q = roomSearchQuery.trim().toLowerCase();
    const filteredExplore = allRoomsList.filter((r) => {
      if (roomCategoryFilter !== 'ALL' && r.category !== roomCategoryFilter) return false;
      if (roomAccessFilter === 'OPEN' && r.hasPassword) return false;
      if (roomAccessFilter === 'LOCKED' && !r.hasPassword) return false;
      if (roomAccessFilter === 'AVAILABLE' && r.memberCount >= r.maxMembers) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.roomId.toLowerCase().includes(q)) return false;
      return true;
    });

    el.allRoomsGrid.innerHTML = '';
    if (filteredExplore.length === 0) {
      el.allRoomsGrid.innerHTML = '<div class="empty-hint">조건에 맞는 스터디방이 없습니다. 첫 번째 방을 만들어보세요.</div>';
    } else {
      filteredExplore.forEach((r) => el.allRoomsGrid.appendChild(renderRoomCardElement(r)));
    }
  }

  async function enterRoomDirectly(roomId, password = '') {
    const res = await apiRequest('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ roomId, password }),
    });
    currentRoomId = res.room.roomId;
    currentRoomDetail = res.room;
    if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
      connectSseStream();
    }
    renderRoomInside();
    refreshRoomsList();
  }

  async function attemptEnterRoom(roomSummary) {
    if (roomSummary.isJoined || !roomSummary.hasPassword) {
      try {
        await enterRoomDirectly(roomSummary.roomId);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    pendingPasswordRoom = roomSummary;
    el.pwModalRoomName.textContent = roomSummary.name;
    el.pwModalError.classList.add('hidden');
    el.joinRoomPasswordInput.value = '';
    el.roomPasswordModal.showModal();
    el.joinRoomPasswordInput.focus();
  }

  function getRoomLiveMembers(now = serverNow()) {
    const rawMembers = (currentRoomDetail?.members || []).filter((m) => !m.isGuest);
    const activeSubj = getActiveSubject();
    return rawMembers.map((m) => {
      const isMe = m.userId === currentUser?.id;
      const running = isUserTimerRunning(m);
      return {
        ...m,
        name: isMe ? (state?.profile?.name || m.name) : m.name,
        avatar: isMe ? (state?.profile?.avatar || m.avatar) : m.avatar,
        liveSec: isMe ? getTotalStudySeconds(now) : computeLiveUserSeconds(m, now),
        liveStatus: running ? 'studying' : isMe ? (state?.timer?.status || 'idle') : m.isOnline ? (m.status || 'idle') : 'offline',
        liveOnline: running || isMe ? true : Boolean(m.isOnline),
        liveSubject: isMe && activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : (m.subjectName || '자율 학습'),
      };
    });
  }

  function renderRoomCoopGoal(now = serverNow()) {
    if (!currentRoomDetail) return;
    const members = getRoomLiveMembers(now);
    const totalSec = members.reduce((sum, m) => sum + m.liveSec, 0);
    const goalSec = Math.max(3600, currentRoomDetail.coopGoalSeconds || 10 * 3600);
    const pct = Math.min(100, Math.round((totalSec / goalSec) * 100));

    el.coopGoalLabel.textContent = formatDurationKo(goalSec);
    el.coopGoalPercent.textContent = `${pct}%`;
    el.coopGoalBar.style.width = `${pct}%`;
    el.coopTotalText.textContent = `방 전체 순공 합계 ${formatHMS(totalSec)}`;
  }

  function renderRoomSprint(now = Date.now()) {
    const spr = currentRoomDetail?.sprint;
    const isOwner = Boolean(currentRoomDetail && currentUser && currentRoomDetail.ownerId === currentUser.id);
    const activeSpr = Boolean(spr && spr.endsAt > now);

    if (el.sprintStartControls) {
      el.sprintStartControls.classList.toggle('hidden', activeSpr || !isOwner);
    }
    if (el.sprintMemberHint) {
      el.sprintMemberHint.classList.toggle('hidden', activeSpr || isOwner);
    }

    if (!activeSpr) {
      el.sprintBanner.classList.add('hidden');
      el.zenSprintReadout.classList.add('hidden');
      el.homeSprintBanner.classList.add('hidden');
      return;
    }

    const rem = Math.max(0, Math.ceil((spr.endsAt - now) / 1000));
    el.sprintBanner.classList.remove('hidden');
    el.sprintLabelText.textContent = spr.label;
    el.sprintStarterText.textContent = `by ${spr.startedBy}`;
    el.sprintCountdownText.textContent = formatMS(rem);
    if (el.stopSprintBtn) el.stopSprintBtn.classList.toggle('hidden', !isOwner);
    if (el.joinSprintTimerBtn) {
      el.joinSprintTimerBtn.classList.toggle('hidden', state?.timer?.status === 'studying');
    }

    el.zenSprintReadout.classList.remove('hidden');
    el.zenSprintReadout.textContent = `${spr.label} · ${formatMS(rem)}`;

    el.homeSprintBanner.classList.remove('hidden');
    el.homeSprintText.textContent = `[${currentRoomDetail.name}] ${spr.label}`;
    el.homeSprintCountdown.textContent = formatMS(rem);
  }

  function renderRoomDesks(now = serverNow()) {
    if (!currentRoomDetail) return;
    const allMembers = getRoomLiveMembers(now);

    // 방 내 Top 3 미니 랭킹 바 (정식 회원만 순위 집계, 게스트 제외)
    const top3 = allMembers
      .filter((m) => !m.isGuest)
      .sort(
        (a, b) =>
          b.liveSec - a.liveSec ||
          (b.liveStatus === 'studying' ? 1 : 0) - (a.liveStatus === 'studying' ? 1 : 0) ||
          (b.liveOnline ? 1 : 0) - (a.liveOnline ? 1 : 0)
      )
      .slice(0, 3);
    const medals = ['🥇', '🥈', '🥉'];
    roomTop3TimerDomMap.clear();
    lastRoomTop3Key = top3.map((m) => m.userId).join(',');
    el.roomInsideTop3Bar.innerHTML = top3.length
      ? top3
          .map(
            (m, i) =>
              `<span class="room-top3-chip">${medals[i]} ${escapeHtml(m.avatar)} ${escapeHtml(m.name)} <strong data-room-top3-user="${escapeHtml(m.userId)}">${formatHMS(m.liveSec)}</strong></span>`
          )
          .join('')
      : '<span class="card-subtitle">참여 중인 정식 회원이 아직 없습니다.</span>';
    el.roomInsideTop3Bar.querySelectorAll('[data-room-top3-user]').forEach((node) => {
      const uid = node.dataset.roomTop3User;
      if (uid) roomTop3TimerDomMap.set(uid, node);
    });

    let members = allMembers.filter((m) => {
      if (deskStatusFilter === 'studying') return m.liveStatus === 'studying';
      if (deskStatusFilter === 'online') return m.liveOnline;
      return true;
    });

    members.sort((a, b) => {
      const ga = a.isGuest ? 1 : 0;
      const gb = b.isGuest ? 1 : 0;
      const sa = a.liveStatus === 'studying' ? 2 : a.liveOnline ? 1 : 0;
      const sb = b.liveStatus === 'studying' ? 2 : b.liveOnline ? 1 : 0;
      return sa !== sb ? sb - sa : ga !== gb ? ga - gb : b.liveSec - a.liveSec;
    });

    el.insideMemberCount.textContent = String(allMembers.length);
    const mobileCount = document.getElementById('mobileInsideMemberCount');
    if (mobileCount) mobileCount.textContent = String(allMembers.length);
    el.deskGrid.innerHTML = '';
    deskTimerDomMap.clear();

    if (members.length === 0) {
      el.deskGrid.innerHTML = '<div class="empty-hint">해당 상태의 멤버가 없습니다.</div>';
      renderRoomCoopGoal(now);
      return;
    }

    const isRoomOwner = Boolean(currentRoomDetail && currentUser && currentRoomDetail.ownerId === currentUser.id);
    members.forEach((m) => {
      const liveSec = m.liveSec;
      const st = m.liveStatus;
      const stLabel =
        st === 'studying'
          ? '🔥 집중 중'
          : st === 'break'
            ? '☕ 휴식'
            : st === 'idle'
              ? '💤 대기'
              : '⚫ 오프라인';
      const isMe = m.userId === currentUser?.id;
      const isMemberOwner = m.userId === currentRoomDetail.ownerId;

      const card = document.createElement('div');
      card.className = `desk-card${m.isGuest ? ' is-guest' : ''}`;
      card.dataset.deskUser = m.userId;
      card.setAttribute('data-status', st);
      card.innerHTML = `
        <div class="desk-top">
          <span class="desk-avatar">${escapeHtml(m.avatar)}</span>
          <span class="desk-status-tag">${stLabel}</span>
        </div>
        <div class="desk-name">${escapeHtml(m.name)}${isMemberOwner ? '<span class="room-owner-badge" title="방장">👑</span>' : ''}${isMe ? ' (나)' : ''} ${m.isGuest ? '<span class="guest-pill-tag">👤 게스트</span>' : ''}</div>
        <div class="desk-subject">${escapeHtml(m.liveSubject || '자율 학습')}</div>
        <div class="desk-timer">${formatHMS(liveSec)}</div>
        ${
          !isMe
            ? `<div class="desk-actions">
                <button type="button" class="mini-cheer-btn" data-d-nudge="1">⚡ 찌르기</button>
                <button type="button" class="mini-cheer-btn" data-d-cheer="🔥">🔥</button>
              </div>`
            : ''
        }
        ${
          isRoomOwner && !isMe
            ? `<div class="desk-host-actions">
                ${!m.isGuest ? '<button type="button" class="desk-host-btn" data-d-host="1">👑 위임</button>' : ''}
                <button type="button" class="desk-host-btn danger" data-d-kick="1">내보내기</button>
              </div>`
            : ''
        }
      `;
      const timerNode = card.querySelector('.desk-timer');
      if (timerNode) deskTimerDomMap.set(m.userId, timerNode);
      const nudgeBtn = card.querySelector('[data-d-nudge]');
      if (nudgeBtn) {
        nudgeBtn.addEventListener('click', () => {
          apiRequest('/api/rooms/action', {
            method: 'POST',
            body: JSON.stringify({ type: 'nudge', roomId: currentRoomId, toId: m.userId, toName: m.name }),
          })
            .then(() => {
              spawnCheerParticles('⚡');
              showToast(`⚡ ${m.name}님을 콕 찔렀습니다!`);
            })
            .catch((err) => showToast(err.message));
        });
      }
      const cheerBtn = card.querySelector('[data-d-cheer]');
      if (cheerBtn) {
        cheerBtn.addEventListener('click', () => {
          apiRequest('/api/rooms/action', {
            method: 'POST',
            body: JSON.stringify({ type: 'cheer', roomId: currentRoomId, toId: m.userId, toName: m.name, emoji: '🔥', label: '화이팅!' }),
          })
            .then(() => {
              spawnCheerParticles('🔥');
              showToast(`🔥 ${m.name}님에게 응원 전송!`);
            })
            .catch((err) => showToast(err.message));
        });
      }
      const hostBtn = card.querySelector('[data-d-host]');
      if (hostBtn) {
        hostBtn.addEventListener('click', async () => {
          if (!confirm(`${m.name}님에게 방장 권한을 위임할까요?`)) return;
          try {
            await apiRequest('/api/rooms/action', {
              method: 'POST',
              body: JSON.stringify({ type: 'transfer-host', roomId: currentRoomId, targetUserId: m.userId }),
            });
            showToast(`👑 ${m.name}님에게 방장을 위임했습니다.`);
          } catch (err) {
            showToast(err.message);
          }
        });
      }
      const kickBtn = card.querySelector('[data-d-kick]');
      if (kickBtn) {
        kickBtn.addEventListener('click', async () => {
          if (!confirm(`${m.name}님을 이 스터디방에서 내보낼까요?`)) return;
          try {
            await apiRequest('/api/rooms/action', {
              method: 'POST',
              body: JSON.stringify({ type: 'kick', roomId: currentRoomId, targetUserId: m.userId }),
            });
            showToast(`🚪 ${m.name}님을 내보냈습니다.`);
          } catch (err) {
            showToast(err.message);
          }
        });
      }
      el.deskGrid.appendChild(card);
    });

    renderRoomCoopGoal(now);
  }

  function renderRoomChat() {
    const list = currentRoomDetail?.chat || [];
    if (list.length === 0) {
      el.roomChatFeed.innerHTML = '<li class="empty-hint">스터디방 멤버들에게 인사를 건네보세요!</li>';
      return;
    }
    el.roomChatFeed.innerHTML = list
      .slice(-40)
      .map((item) => {
        if (item.kind === 'system') {
          return `<li class="feed-item is-system"><span>${escapeHtml(item.text)}</span><span class="feed-time">${formatTimeHM(item.createdAt)}</span></li>`;
        }
        return `<li class="feed-item"><span><strong>${escapeHtml(item.fromAvatar || '⚡')} ${escapeHtml(item.fromName)}:</strong> ${escapeHtml(item.text)}</span><span class="feed-time">${formatTimeHM(item.createdAt)}</span></li>`;
      })
      .join('');
    el.roomChatFeed.scrollTop = el.roomChatFeed.scrollHeight;
  }

  function renderRoomInside() {
    if (!currentRoomDetail) return;
    el.roomLobbyView.classList.add('hidden');
    el.roomInsideView.classList.remove('hidden');

    el.insideRoomName.textContent = currentRoomDetail.name;
    el.insideRoomLockBadge.textContent = currentRoomDetail.hasPassword ? `🔒 비번방 · ${currentRoomDetail.roomId}` : `🌐 공개 · ${currentRoomDetail.roomId}`;
    el.insideRoomCatBadge.textContent = currentRoomDetail.category;
    el.insideRoomDesc.textContent = currentRoomDetail.description || '같은 목표로 함께 집중하는 스터디룸';
    const isRoomOwner = Boolean(currentUser && currentRoomDetail.ownerId === currentUser.id);
    el.deleteRoomBtn.classList.toggle('hidden', !isRoomOwner);

    const noticeText = (currentRoomDetail.notice || '').trim();
    if (el.roomNoticeBanner) {
      el.roomNoticeBanner.classList.toggle('hidden', !noticeText && !isRoomOwner);
      if (el.roomNoticeText) {
        el.roomNoticeText.textContent = noticeText || '방 공지를 등록해 멤버들에게 안내해 보세요.';
      }
      if (el.editRoomNoticeBtn) {
        el.editRoomNoticeBtn.classList.toggle('hidden', !isRoomOwner);
      }
    }

    renderRoomDesks();
    renderRoomSprint();
    renderRoomChat();
  }

  /* =========================================================
   * [VIEW 3] 전체 현황 (현재 시각 · 모든 사용자 공부 시간)
   * ========================================================= */
  let lastLiveUsersSig = '';
  async function refreshLiveUsers(forceRender = false) {
    try {
      const data = await apiRequest('/api/users/live');
      if (data.serverTime) updateClockOffset(data.serverTime);
      const nextUsers = data.users || [];
      const sig = nextUsers.map((u) => `${u.userId}:${u.status}:${u.isOnline}:${u.subjectName}:${u.baseSeconds}:${u.startedAt}:${u.name}`).join('|');
      globalUsers = nextUsers;
      syncLocalUserIntoLiveLists();
      renderGlobalIndicators();
      if (activeView === 'everyone' && (forceRender || sig !== lastLiveUsersSig)) {
        lastLiveUsersSig = sig;
        renderEveryoneBoard(serverNow());
      } else {
        lastLiveUsersSig = sig;
      }
    } catch (_) {}
  }

  function sendGlobalCheerToUser(u) {
    apiRequest('/api/cheer', {
      method: 'POST',
      body: JSON.stringify({ toId: u.userId, toName: u.name, emoji: '🔥' }),
    })
      .then(() => {
        spawnCheerParticles('🔥');
        showToast(`🔥 ${u.name}님에게 응원을 보냈습니다!`);
      })
      .catch(() => {});
  }

  function formatEveryoneStatusLabel(u, compact = false) {
    if (u.liveStatus === 'studying') {
      return compact ? '🔥 집중 중' : '🔥 공부 중';
    }
    if (u.liveStatus === 'break') return compact ? '☕ 휴식' : '☕ 휴식 중';
    if (u.liveOnline) return compact ? '💤 대기' : '💤 대기 중';
    return '⚫ 오프라인';
  }

  function sortEveryoneByRank(list) {
    return [...list].sort(
      (a, b) =>
        b.liveSec - a.liveSec ||
        (b.liveStatus === 'studying' ? 1 : 0) - (a.liveStatus === 'studying' ? 1 : 0) ||
        (b.liveOnline ? 1 : 0) - (a.liveOnline ? 1 : 0) ||
        String(a.name || '').localeCompare(String(b.name || ''), 'ko')
    );
  }

  function getEveryoneLiveList(now = serverNow()) {
    const activeSubj = getActiveSubject();
    const myPeriodMeta = state ? computeLocalPeriodAndStreak(now) : { weeklyBaseSeconds: 0, monthlyBaseSeconds: 0, streakDays: 0 };
    const myTodayLive = state ? getTotalStudySeconds(now) : 0;
    const myRunningNow = state?.timer?.status === 'studying' && Boolean(state?.timer?.sessionStartedAt);
    const myCurrentElapsed = myRunningNow ? Math.max(0, Math.floor((now - Number(state.timer.sessionStartedAt)) / 1000)) : 0;
    const myPeriodLive =
      everyoneRankPeriod === 'week'
        ? myPeriodMeta.weeklyBaseSeconds + myCurrentElapsed
        : everyoneRankPeriod === 'month'
          ? myPeriodMeta.monthlyBaseSeconds + myCurrentElapsed
          : myTodayLive;

    let seenSelf = false;
    const mapped = globalUsers
      .filter((u) => !u.isGuest)
      .map((u) => {
        const isMe = u.userId === currentUser?.id;
        if (isMe) seenSelf = true;
        const running = isUserTimerRunning(u);
        return {
          ...u,
          name: isMe ? (state?.profile?.name || u.name) : u.name,
          avatar: isMe ? (state?.profile?.avatar || u.avatar) : u.avatar,
          category: isMe ? (state?.profile?.category || u.category) : u.category,
          quote: isMe ? (state?.profile?.quote || '') : (u.quote || ''),
          subjectName: isMe && activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : u.subjectName,
          streakDays: isMe ? myPeriodMeta.streakDays : Math.max(0, Number(u.streakDays) || 0),
          liveTodaySec: isMe ? myTodayLive : computeLiveUserSeconds(u, now),
          liveSec: isMe ? myPeriodLive : computeLiveUserPeriodSeconds(u, now, everyoneRankPeriod),
          liveStatus: running ? 'studying' : isMe ? (state?.timer?.status || 'idle') : u.isOnline ? u.status : 'offline',
          liveOnline: running || isMe ? true : Boolean(u.isOnline),
        };
      });
    if (!seenSelf && currentUser && !currentUser.isGuest && state) {
      const selfSummary = buildLocalUserPublicSummary(now);
      if (selfSummary) {
        mapped.push({
          ...selfSummary,
          liveTodaySec: myTodayLive,
          liveSec: myPeriodLive,
          liveStatus: state.timer?.status || 'idle',
          liveOnline: true,
        });
      }
    }
    return mapped;
  }

  function renderEveryoneBoard(now = serverNow()) {
    renderClockDisplays(now);
    const enriched = getEveryoneLiveList(now);
    const periodLabel = everyoneRankPeriod === 'week' ? '최근 7일' : everyoneRankPeriod === 'month' ? '최근 30일' : '오늘';

    const studyingCount = enriched.filter((u) => u.liveStatus === 'studying').length;
    const onlineCount = enriched.filter((u) => u.liveOnline).length;
    const combinedSec = enriched.reduce((sum, u) => sum + u.liveTodaySec, 0);

    const rankedMembers = sortEveryoneByRank(enriched);
    const globalRankMap = new Map(rankedMembers.map((u, i) => [u.userId, i + 1]));
    const myRank = currentUser?.isGuest ? 0 : (globalRankMap.get(currentUser?.id) || 0);
    const myEntry = myRank > 0 ? rankedMembers[myRank - 1] : null;

    el.globalStudyingCount.textContent = `${studyingCount}명`;
    el.globalOnlineTotal.textContent = `${onlineCount} / ${enriched.length}명`;
    el.globalMyRank.textContent = currentUser?.isGuest ? '게스트' : (myRank > 0 ? `${myRank}위` : '-위');
    el.globalCombinedTime.textContent = formatHMS(combinedSec);

    if (currentUser?.isGuest) {
      el.myRankSummaryText.textContent = '👤 게스트로 체험 중 · 정식 회원 전환 시 순위와 현황에 참여할 수 있어요';
      if (el.jumpToMyRankBtn) el.jumpToMyRankBtn.textContent = '회원 전환';
    } else {
      if (el.jumpToMyRankBtn) el.jumpToMyRankBtn.textContent = '내 위치로';
      if (myEntry) {
        el.myRankSummaryText.textContent = `${myEntry.avatar} ${myEntry.name} · 전체 ${rankedMembers.length}명 중 ${myRank}위 · ${periodLabel} ${formatHMS(myEntry.liveSec)}`;
      } else {
        el.myRankSummaryText.textContent = `전체 ${rankedMembers.length}명`;
      }
    }

    // TOP 3 포디움 (정식 회원만)
    const medals = ['🥇', '🥈', '🥉'];
    everyonePodiumTimerDomMap.clear();
    lastEveryoneTop3Key = rankedMembers.slice(0, 3).map((u) => u.userId).join(',');
    el.everyonePodium.innerHTML = rankedMembers.length
      ? rankedMembers
          .slice(0, 3)
          .map((u, idx) => {
            const stTxt = formatEveryoneStatusLabel(u, true);
            const streakTag = (u.streakDays || 0) >= 2 ? `<span class="streak-pill-tag">🔥 ${u.streakDays}일</span>` : '';
            return `
              <div class="podium-card rank-${idx + 1}" data-status="${escapeHtml(u.liveStatus)}" data-podium-user="${escapeHtml(u.userId)}">
                <div class="podium-top">
                  <span><span class="podium-medal">${medals[idx]}</span> ${escapeHtml(u.avatar)} ${escapeHtml(u.name)} ${streakTag}</span>
                  <span class="ev-badge">${escapeHtml(u.category)}</span>
                </div>
                <div class="podium-time">${formatHMS(u.liveSec)}</div>
                <div class="podium-meta">${stTxt} · ${escapeHtml(u.subjectName || '자율 학습')}</div>
              </div>
            `;
          })
          .join('')
      : '<div class="empty-hint">아직 참여 중인 정식 회원이 없습니다.</div>';
    el.everyonePodium.querySelectorAll('[data-podium-user]').forEach((card) => {
      const uid = card.dataset.podiumUser;
      const node = card.querySelector('.podium-time');
      if (uid && node) everyonePodiumTimerDomMap.set(uid, node);
    });

    // 지금 공부 중인 사람들 실시간 리스트 (게스트 완전 제외)
    everyoneStudyingTimerDomMap.clear();
    if (el.everyoneStudyingList && el.everyoneStudyingCountBadge) {
      const studyingNow = [...rankedMembers]
        .filter((u) => u.liveStatus === 'studying')
        .sort((a, b) => b.liveTodaySec - a.liveTodaySec);
      el.everyoneStudyingCountBadge.textContent = `${studyingNow.length}명`;
      if (studyingNow.length === 0) {
        el.everyoneStudyingList.innerHTML = '<div class="empty-hint">현재 공부 중인 사용자가 없습니다. 타이머를 시작해 첫 번째로 올라가 보세요!</div>';
      } else {
        el.everyoneStudyingList.innerHTML = '';
        studyingNow.forEach((u) => {
          const isMe = u.userId === currentUser?.id;
          const card = document.createElement('div');
          card.className = `studying-now-item${isMe ? ' is-me' : ''}`;
          card.innerHTML = `
            <div class="studying-now-item-top">
              <div class="studying-now-user">
                <div class="studying-now-avatar">${escapeHtml(u.avatar)}</div>
                <div style="min-width:0;">
                  <div class="studying-now-name">${escapeHtml(u.name)}${isMe ? ' (나)' : ''}</div>
                  <div class="studying-now-cat">${escapeHtml(u.category)}</div>
                </div>
              </div>
              <span class="ev-badge">${escapeHtml(u.subjectName || '자율 학습')}</span>
            </div>
            <div class="studying-now-item-bottom">
              <div class="studying-now-timer">${formatHMS(u.liveTodaySec)}</div>
              ${!isMe ? '<button type="button" class="mini-cheer-btn" data-studying-cheer="🔥">🔥 응원</button>' : '<span class="ev-status studying">🔥 집중 중</span>'}
            </div>
          `;
          const timerNode = card.querySelector('.studying-now-timer');
          if (timerNode) everyoneStudyingTimerDomMap.set(u.userId, timerNode);
          const btn = card.querySelector('[data-studying-cheer]');
          if (btn) btn.addEventListener('click', () => sendGlobalCheerToUser(u));
          el.everyoneStudyingList.appendChild(card);
        });
      }
    }

    const q = everyoneSearchQuery.trim().toLowerCase();
    let list = enriched.filter((u) => {
      if (everyoneCategoryFilter !== 'ALL' && u.category !== everyoneCategoryFilter) return false;
      if (everyoneStatusFilter === 'studying' && u.liveStatus !== 'studying') return false;
      if (everyoneStatusFilter === 'break' && !(u.liveOnline && u.liveStatus === 'break')) return false;
      if (everyoneStatusFilter === 'online' && !u.liveOnline) return false;
      if (q && !u.name.toLowerCase().includes(q) && !(u.subjectName || '').toLowerCase().includes(q)) return false;
      return true;
    });

    if (everyoneSortBy === 'studying') {
      list.sort((a, b) => {
        const wa = a.liveStatus === 'studying' ? 2 : a.liveOnline ? 1 : 0;
        const wb = b.liveStatus === 'studying' ? 2 : b.liveOnline ? 1 : 0;
        return wb - wa || (a.isGuest ? 1 : 0) - (b.isGuest ? 1 : 0) || b.liveSec - a.liveSec;
      });
    } else if (everyoneSortBy === 'recent') {
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    } else {
      list = sortEveryoneByRank(list);
    }

    everyoneTimerDomMap.clear();
    if (list.length === 0) {
      el.everyoneList.innerHTML = '<div class="empty-hint">해당 조건에 맞는 사용자가 없습니다.</div>';
      el.everyonePagination.classList.add('hidden');
      return;
    }

    const visibleList = list.slice(0, everyonePageLimit);
    if (list.length > visibleList.length) {
      el.everyonePagination.classList.remove('hidden');
      el.everyonePageMeta.textContent = `${visibleList.length} / ${list.length}명 표시 중`;
    } else {
      el.everyonePagination.classList.add('hidden');
    }

    el.everyoneList.innerHTML = '';
    visibleList.forEach((u, idx) => {
      const isMe = u.userId === currentUser?.id;
      const stLabel = formatEveryoneStatusLabel(u, false);
      const rankNum = u.isGuest ? 0 : (globalRankMap.get(u.userId) || idx + 1);
      const rankHtml = u.isGuest
        ? '<span class="ev-rank is-guest-rank" title="게스트는 순위에서 제외됩니다">제외</span>'
        : `<span class="ev-rank">${medals[rankNum - 1] || rankNum}</span>`;

      const row = document.createElement('div');
      row.className = `everyone-row${isMe ? ' is-me' : ''}${u.isGuest ? ' is-guest' : ''}`;
      row.dataset.evUser = u.userId;
      row.setAttribute('data-status', u.liveStatus);
      row.innerHTML = `
        <div class="ev-left">
          ${rankHtml}
          <div class="ev-avatar">${escapeHtml(u.avatar)}</div>
          <div class="ev-info">
            <div class="ev-name-line">
              <span class="ev-name">${escapeHtml(u.name)}${isMe ? ' (나)' : ''}</span>
              ${(u.streakDays || 0) >= 2 ? `<span class="streak-pill-tag">🔥 ${u.streakDays}일</span>` : ''}
              ${u.isGuest ? '<span class="guest-pill-tag">👤 게스트</span>' : ''}
              <span class="ev-badge">${escapeHtml(u.category)}</span>
            </div>
            <div class="ev-meta">${escapeHtml(u.subjectName || '자율 학습')}${u.quote ? ` · "${escapeHtml(u.quote)}"` : ''}</div>
          </div>
        </div>
        <div class="ev-right">
          <div class="ev-time-col">
            <div class="ev-timer">${formatHMS(u.liveSec)}</div>
            <div class="ev-status ${escapeHtml(u.liveStatus)}">${stLabel}</div>
          </div>
          ${!isMe ? `<button type="button" class="mini-cheer-btn" data-g-cheer="🔥">🔥 응원</button>` : ''}
        </div>
      `;
      const timerNode = row.querySelector('.ev-timer');
      if (timerNode) everyoneTimerDomMap.set(u.userId, timerNode);

      const btn = row.querySelector('[data-g-cheer]');
      if (btn) btn.addEventListener('click', () => sendGlobalCheerToUser(u));
      el.everyoneList.appendChild(row);
    });
  }

  function updateEveryoneAndRoomTimersInPlace(now = serverNow()) {
    if (activeView === 'everyone') {
      const enriched = getEveryoneLiveList(now);
      const periodLabel = everyoneRankPeriod === 'week' ? '최근 7일' : everyoneRankPeriod === 'month' ? '최근 30일' : '오늘';
      let combinedToday = 0;
      enriched.forEach((u) => {
        combinedToday += u.liveTodaySec;
        const formatted = formatHMS(u.liveSec);
        const podEl = everyonePodiumTimerDomMap.get(u.userId);
        if (podEl) podEl.textContent = formatted;
        const studEl = everyoneStudyingTimerDomMap.get(u.userId);
        if (studEl) studEl.textContent = formatHMS(u.liveTodaySec);
        const timerEl = everyoneTimerDomMap.get(u.userId);
        if (timerEl) timerEl.textContent = formatted;
      });
      el.globalCombinedTime.textContent = formatHMS(combinedToday);

      const rankedMembers = sortEveryoneByRank(enriched.filter((u) => !u.isGuest));
      const nextTop3Key = rankedMembers.slice(0, 3).map((u) => u.userId).join(',');
      if (lastEveryoneTop3Key && nextTop3Key !== lastEveryoneTop3Key) {
        renderEveryoneBoard(now);
        return;
      }

      if (!currentUser?.isGuest) {
        const myRank = rankedMembers.findIndex((u) => u.userId === currentUser?.id) + 1;
        const myEntry = rankedMembers[myRank - 1];
        if (myEntry) {
          el.globalMyRank.textContent = `${myRank}위`;
          el.myRankSummaryText.textContent = `${myEntry.avatar} ${myEntry.name} · 전체 ${rankedMembers.length}명 중 ${myRank}위 · ${periodLabel} ${formatHMS(myEntry.liveSec)}`;
        }
      }
    }

    if (activeView === 'rooms' && currentRoomId && currentRoomDetail) {
      const allMembers = getRoomLiveMembers(now);
      allMembers.forEach((m) => {
        const formatted = formatHMS(m.liveSec);
        const timerEl = deskTimerDomMap.get(m.userId);
        if (timerEl) timerEl.textContent = formatted;
        const top3El = roomTop3TimerDomMap.get(m.userId);
        if (top3El) top3El.textContent = formatted;
      });
      const nextRoomTop3Key = allMembers
        .filter((m) => !m.isGuest)
        .sort(
          (a, b) =>
            b.liveSec - a.liveSec ||
            (b.liveStatus === 'studying' ? 1 : 0) - (a.liveStatus === 'studying' ? 1 : 0) ||
            (b.liveOnline ? 1 : 0) - (a.liveOnline ? 1 : 0)
        )
        .slice(0, 3)
        .map((m) => m.userId)
        .join(',');
      if (lastRoomTop3Key && nextRoomTop3Key !== lastRoomTop3Key) {
        renderRoomDesks(now);
      } else {
        renderRoomCoopGoal(now);
      }
      renderRoomSprint(now);
    } else if (activeView === 'timer' && currentRoomDetail?.sprint) {
      renderRoomSprint(now);
    }
  }

  /* =========================================================
   * [VIEW 4] 통계 & 플래너 & PNG 인증 카드 (실시간 게이지 반영)
   * ========================================================= */
  function renderStatsKpis(now = serverNow()) {
    if (!state) return;
    const total = getTotalStudySeconds(now);
    const goalSec = Math.max(600, state.dailyGoalSeconds);
    const rawPct = Math.min(100, (total / goalSec) * 100);
    const goalPctText = rawPct > 0 && rawPct < 10 ? `${rawPct.toFixed(1)}%` : `${Math.round(rawPct)}%`;
    const subj = getActiveSubject();

    if (el.statsLiveToday) el.statsLiveToday.textContent = formatHMS(total);
    if (el.statsLiveActiveSubj) el.statsLiveActiveSubj.textContent = subj ? `${subj.emoji} ${subj.name}` : '-';
    if (el.statsLiveGoalPct) el.statsLiveGoalPct.textContent = goalPctText;
    if (el.statsLiveGoalBar) el.statsLiveGoalBar.style.width = `${rawPct.toFixed(2)}%`;
    if (el.statsLiveSessionCount) {
      const hasLive = state.timer.status === 'studying' || getCurrentSessionElapsed(now) > 0;
      el.statsLiveSessionCount.textContent = `${state.sessions.length}회${hasLive ? ' (+진행중)' : ''}`;
    }
  }

  function computeTimetableSlotMap(now = serverNow()) {
    const todayZero = new Date(now);
    todayZero.setHours(0, 0, 0, 0);
    const dayStartMs = todayZero.getTime();
    const slotMap = Array.from({ length: 24 }, () => Array.from({ length: 6 }, () => ({})));

    const addInterval = (startTs, endTs, subjectId) => {
      const cs = Math.max(dayStartMs, startTs);
      const ce = Math.min(dayStartMs + 24 * 3600 * 1000, endTs);
      if (ce <= cs) return;
      const startIdx = Math.floor((cs - dayStartMs) / 600000);
      const endIdx = Math.floor((ce - 1 - dayStartMs) / 600000);
      for (let idx = startIdx; idx <= endIdx; idx++) {
        if (idx < 0 || idx >= 144) continue;
        const h = Math.floor(idx / 6);
        const s = idx % 6;
        const slotStart = dayStartMs + idx * 600000;
        const overlap = Math.max(0, (Math.min(ce, slotStart + 600000) - Math.max(cs, slotStart)) / 1000);
        if (overlap > 0) slotMap[h][s][subjectId] = (slotMap[h][s][subjectId] || 0) + overlap;
      }
    };

    state.sessions.forEach((sess) => addInterval(sess.startTs, sess.endTs, sess.subjectId));
    if (state.timer.status === 'studying' && state.timer.sessionWallStart) {
      addInterval(state.timer.sessionWallStart, now, state.activeSubjectId);
    } else if (state.timer.sessionBaseSeconds > 0) {
      const startApprox = state.timer.sessionWallStart || (now - state.timer.sessionBaseSeconds * 1000);
      addInterval(startApprox, startApprox + state.timer.sessionBaseSeconds * 1000, state.activeSubjectId);
    }
    return slotMap;
  }

  function applySlotFillToCell(cell, slotSubjects, minLabel) {
    let bestId = null;
    let bestSec = 0;
    let totalSlot = 0;
    Object.entries(slotSubjects).forEach(([sid, sec]) => {
      totalSlot += sec;
      if (sec > bestSec) {
        bestSec = sec;
        bestId = sid;
      }
    });
    const fillEl = cell.querySelector('.tt-cell-fill');
    if (bestId && totalSlot >= 1) {
      const subj = state.subjects.find((x) => x.id === bestId) || state.subjects[0];
      const pct = Math.min(100, Math.max(5, (totalSlot / 600) * 100));
      if (fillEl) {
        fillEl.style.width = `${pct.toFixed(2)}%`;
        fillEl.style.background = subj.color;
        fillEl.style.opacity = totalSlot >= 300 ? '0.98' : '0.78';
      }
      cell.title = `${minLabel} · ${subj.name} (${formatDurationKo(totalSlot)} / 10분)`;
    } else {
      if (fillEl) {
        fillEl.style.width = '0%';
      }
      cell.title = `${minLabel} · 기록 없음`;
    }
    return Math.min(600, totalSlot);
  }

  function updateActiveBlockIndicator(slotMap, curHour, curSlot) {
    if (!el.ttActiveBlockInfo || !el.ttActiveBlockFill) return;
    const curObj = slotMap[curHour]?.[curSlot] || {};
    let totalSlot = 0;
    for (const v of Object.values(curObj)) totalSlot += v;
    totalSlot = Math.min(600, Math.floor(totalSlot));
    const pct = Math.min(100, (totalSlot / 600) * 100);
    el.ttActiveBlockInfo.textContent =
      state?.timer?.status === 'studying'
        ? `현재 10분 칸 (${String(curHour).padStart(2, '0')}:${String(curSlot * 10).padStart(2, '0')}): ${formatMS(totalSlot)} / 10:00 (${Math.round(pct)}%)`
        : totalSlot > 0
        ? `현재 10분 칸: ${formatMS(totalSlot)} / 10:00 (${Math.round(pct)}%)`
        : '현재 10분 칸: 대기 중';
    el.ttActiveBlockFill.style.width = `${pct.toFixed(2)}%`;
  }

  function renderTimetable(now = serverNow()) {
    const slotMap = computeTimetableSlotMap(now);

    el.timetableLegend.innerHTML = state.subjects
      .map((s) => `<span class="legend-item"><span class="legend-swatch" style="background:${escapeHtml(s.color)}"></span>${escapeHtml(s.emoji)} ${escapeHtml(s.name)}</span>`)
      .join('');

    const cur = new Date(now);
    const curHour = cur.getHours();
    const curSlot = Math.floor(cur.getMinutes() / 10);
    // 매일 새벽 4시 초기화 기준에 맞춰 04시~23시 -> 익일 00시~03시 순서로 표시
    const hours = Array.from({ length: 24 }, (_, i) => (i + STUDY_DAY_RESET_HOUR_KST) % 24);

    el.timetableGrid.innerHTML = '';

    hours.forEach((h) => {
      const row = document.createElement('div');
      const isNextDay = h < STUDY_DAY_RESET_HOUR_KST;
      row.className = `tt-row${isNextDay ? ' is-next-day' : ''}${h === curHour ? ' current-hour' : ''}`;
      row.dataset.ttHour = String(h);
      const lbl = document.createElement('span');
      lbl.className = 'tt-hour';
      lbl.textContent = isNextDay ? `익일 ${String(h).padStart(2, '0')}시` : `${String(h).padStart(2, '0')}시`;
      row.appendChild(lbl);

      for (let s = 0; s < 6; s++) {
        const cell = document.createElement('div');
        cell.className = `tt-cell${h === curHour && s === curSlot ? ' current-slot' : ''}`;
        cell.dataset.slotKey = `${h}-${s}`;
        cell.innerHTML = '<div class="tt-cell-fill"></div>';
        const minLabel = `${String(h).padStart(2, '0')}:${String(s * 10).padStart(2, '0')}`;
        applySlotFillToCell(cell, slotMap[h][s], minLabel);
        row.appendChild(cell);
      }
      el.timetableGrid.appendChild(row);
    });

    updateActiveBlockIndicator(slotMap, curHour, curSlot);

    if (!timetableScrolledOnce) {
      timetableScrolledOnce = true;
      const curRow = el.timetableGrid.querySelector('.tt-row.current-hour');
      if (curRow) {
        requestAnimationFrame(() => curRow.scrollIntoView({ block: 'center' }));
      }
    }
  }

  function updateTimetableGaugesInPlace(now = serverNow()) {
    if (!el.timetableGrid.children.length) {
      renderTimetable(now);
      return;
    }
    const slotMap = computeTimetableSlotMap(now);
    const cur = new Date(now);
    const curHour = cur.getHours();
    const curSlot = Math.floor(cur.getMinutes() / 10);

    el.timetableGrid.querySelectorAll('.tt-row').forEach((row) => {
      row.classList.toggle('current-hour', Number(row.dataset.ttHour) === curHour);
    });

    for (let h = 0; h < 24; h++) {
      for (let s = 0; s < 6; s++) {
        const cell = el.timetableGrid.querySelector(`[data-slot-key="${h}-${s}"]`);
        if (!cell) continue;
        cell.classList.toggle('current-slot', h === curHour && s === curSlot);
        const minLabel = `${String(h).padStart(2, '0')}:${String(s * 10).padStart(2, '0')}`;
        applySlotFillToCell(cell, slotMap[h][s], minLabel);
      }
    }
    updateActiveBlockIndicator(slotMap, curHour, curSlot);
  }

  function getWeeklyDaysData(now = serverNow()) {
    const todayKey = getTodayKey(new Date(now));
    const history = { ...(state.dailyHistory || {}), [todayKey]: getTotalStudySeconds(now) };
    const weekDayKo = ['일', '월', '화', '수', '목', '금', '토'];
    const days = [];
    for (let offset = 6; offset >= 0; offset--) {
      const targetMs = now - offset * 86400000;
      const key = getTodayKey(new Date(targetMs));
      const dayIdx = new Date(targetMs + STUDY_DAY_SHIFT_MS).getUTCDay();
      days.push({
        key,
        label: offset === 0 ? '오늘' : weekDayKo[dayIdx],
        seconds: Math.max(0, Number(history[key]) || 0),
        isToday: offset === 0,
      });
    }
    let streak = 0;
    const startOffset = (Number(history[todayKey]) || 0) === 0 ? 1 : 0;
    for (let i = startOffset; i < 365; i += 1) {
      const key = getTodayKey(new Date(now - i * 86400000));
      if ((Number(history[key]) || 0) > 0) streak += 1;
      else break;
    }
    const totalWeek = days.reduce((sum, d) => sum + d.seconds, 0);
    const maxSec = Math.max(300, ...days.map((d) => d.seconds));
    return { days, streak, totalWeek, maxSec };
  }

  function renderWeeklyChart(now = serverNow()) {
    const { days, streak, totalWeek, maxSec } = getWeeklyDaysData(now);
    el.streakBadge.textContent = `${streak}일 연속 공부 중`;
    el.weeklySummaryText.textContent = `최근 7일 합계 ${formatDurationKo(totalWeek)}`;

    el.weeklyChartGrid.innerHTML = days
      .map((d) => {
        const pct = d.seconds === 0 ? 4 : Math.max(6, Math.min(100, (d.seconds / maxSec) * 100));
        const val = d.seconds === 0 ? '-' : d.seconds < 60 ? `${d.seconds}초` : d.seconds < 3600 ? `${Math.floor(d.seconds / 60)}분` : `${(d.seconds / 3600).toFixed(1)}h`;
        return `
          <div class="weekly-bar-col${d.isToday ? ' is-today' : ''}" data-day-key="${d.key}">
            <span class="weekly-bar-val">${val}</span>
            <div class="weekly-bar-track"><div class="weekly-bar-fill" style="height:${pct.toFixed(2)}%"></div></div>
            <span class="weekly-bar-day">${d.label}</span>
          </div>
        `;
      })
      .join('');
  }

  function updateWeeklyChartInPlace(now = serverNow()) {
    const { days, streak, totalWeek, maxSec } = getWeeklyDaysData(now);
    const existingCols = el.weeklyChartGrid.querySelectorAll('.weekly-bar-col');
    if (existingCols.length !== 7 || existingCols[6]?.dataset?.dayKey !== days[6].key) {
      renderWeeklyChart(now);
      return;
    }
    el.streakBadge.textContent = `${streak}일 연속 공부 중`;
    el.weeklySummaryText.textContent = `최근 7일 합계 ${formatDurationKo(totalWeek)}`;
    days.forEach((d) => {
      const col = el.weeklyChartGrid.querySelector(`[data-day-key="${CSS.escape(d.key)}"]`);
      if (!col) return;
      const pct = d.seconds === 0 ? 4 : Math.max(6, Math.min(100, (d.seconds / maxSec) * 100));
      const val = d.seconds === 0 ? '-' : d.seconds < 60 ? `${d.seconds}초` : d.seconds < 3600 ? `${Math.floor(d.seconds / 60)}분` : `${(d.seconds / 3600).toFixed(1)}h`;
      const valEl = col.querySelector('.weekly-bar-val');
      const fillEl = col.querySelector('.weekly-bar-fill');
      if (valEl) valEl.textContent = val;
      if (fillEl) fillEl.style.height = `${pct.toFixed(2)}%`;
    });
  }

  function renderSubjectDonut(now = serverNow()) {
    const r = 38;
    const circ = 2 * Math.PI * r;
    const items = state.subjects.map((s) => ({ ...s, live: getSubjectLiveSeconds(s.id, now) }));
    const total = items.reduce((sum, s) => sum + s.live, 0);
    el.donutTotalLabel.textContent = formatHMS(total);

    if (total === 0) {
      el.subjectDonutSvg.innerHTML = `<circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--ring-track)" stroke-width="11" />`;
      el.donutLegendMini.innerHTML = `<span style="font-size:0.75rem;color:var(--text-muted)">공부를 시작하면 과목 분포가 실시간으로 표시됩니다</span>`;
      return;
    }

    let offset = 0;
    const arcs = items
      .map((s) => {
        const dash = (s.live / total) * circ;
        const arc = `<circle data-donut-subj="${escapeHtml(s.id)}" cx="50" cy="50" r="${r}" fill="none" stroke="${escapeHtml(s.color)}" stroke-width="11" stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 50 50)" />`;
        offset += dash;
        return arc;
      })
      .join('');
    el.subjectDonutSvg.innerHTML = `<circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--ring-track)" stroke-width="11" />${arcs}`;
    el.donutLegendMini.innerHTML = items
      .map((s) => {
        const pct = (s.live / total) * 100;
        const pctText = pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
        return `
          <div class="donut-legend-item" data-legend-subj="${escapeHtml(s.id)}">
            <div class="donut-legend-row-top">
              <div class="donut-legend-left"><span class="subject-color-dot" style="background:${escapeHtml(s.color)}"></span><span>${escapeHtml(s.name)}</span></div>
              <span class="donut-legend-pct">${formatDurationKo(s.live)} · ${pctText}</span>
            </div>
            <div class="donut-legend-bar-track"><div class="donut-legend-bar-fill" style="width:${pct.toFixed(2)}%;background:${escapeHtml(s.color)}"></div></div>
          </div>`;
      })
      .join('');
  }

  function updateDonutInPlace(now = serverNow()) {
    const r = 38;
    const circ = 2 * Math.PI * r;
    const items = state.subjects.map((s) => ({ ...s, live: getSubjectLiveSeconds(s.id, now) }));
    const total = items.reduce((sum, s) => sum + s.live, 0);
    el.donutTotalLabel.textContent = formatHMS(total);

    if (total === 0 || el.subjectDonutSvg.querySelectorAll('[data-donut-subj]').length !== items.length) {
      renderSubjectDonut(now);
      return;
    }

    let offset = 0;
    for (const s of items) {
      const circle = el.subjectDonutSvg.querySelector(`[data-donut-subj="${CSS.escape(s.id)}"]`);
      const legend = el.donutLegendMini.querySelector(`[data-legend-subj="${CSS.escape(s.id)}"]`);
      if (!circle || !legend) {
        renderSubjectDonut(now);
        return;
      }
      const dash = (s.live / total) * circ;
      circle.setAttribute('stroke-dasharray', `${dash.toFixed(2)} ${circ.toFixed(2)}`);
      circle.setAttribute('stroke-dashoffset', `${(-offset).toFixed(2)}`);
      offset += dash;

      const pct = (s.live / total) * 100;
      const pctText = pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
      const pctEl = legend.querySelector('.donut-legend-pct');
      const fillEl = legend.querySelector('.donut-legend-bar-fill');
      if (pctEl) pctEl.textContent = `${formatDurationKo(s.live)} · ${pctText}`;
      if (fillEl) fillEl.style.width = `${pct.toFixed(2)}%`;
    }
  }

  function renderSessionLogs(now = serverNow()) {
    renderPastHistory(now);
    const activeElapsed = getCurrentSessionElapsed(now);
    const hasLive = state.timer.status === 'studying' || activeElapsed > 0;
    el.sessionCountBadge.textContent = hasLive ? `${state.sessions.length}+1` : String(state.sessions.length);

    if (state.sessions.length === 0 && !hasLive) {
      el.sessionLogList.innerHTML = '<div class="empty-hint">완료된 공부 세션이 없습니다.</div>';
      return;
    }
    el.sessionLogList.innerHTML = '';

    if (hasLive) {
      const subj = getActiveSubject();
      const isStudying = state.timer.status === 'studying';
      const liveItem = document.createElement('div');
      liveItem.className = 'session-item is-live';
      liveItem.innerHTML = `
        <div>
          <div class="session-title-row"><span class="subject-color-dot" style="background:${escapeHtml(subj.color)}"></span><span>${escapeHtml(subj.emoji)} ${escapeHtml(subj.name)} (${isStudying ? '진행 중' : '일시정지 · 미기록'})</span></div>
          <div class="session-meta">${formatTimeHM(state.timer.sessionWallStart || now)} ~ ${isStudying ? '현재' : '일시정지'}</div>
        </div>
        <div class="session-right">
          <span class="session-duration" id="liveSessionTickDuration">${formatHMS(activeElapsed)}</span>
          ${!isStudying && activeElapsed > 0 ? '<button type="button" class="session-save-inline-btn" id="inlineFinishSessionBtn">기록 저장</button>' : ''}
        </div>
      `;
      const saveInlineBtn = liveItem.querySelector('#inlineFinishSessionBtn');
      if (saveInlineBtn) {
        saveInlineBtn.addEventListener('click', finishCurrentSession);
      }
      el.sessionLogList.appendChild(liveItem);
    }

    state.sessions.forEach((sess) => {
      const subj = state.subjects.find((s) => s.id === sess.subjectId) || state.subjects[0];
      const item = document.createElement('div');
      item.className = 'session-item';
      item.innerHTML = `
        <div>
          <div class="session-title-row"><span class="subject-color-dot" style="background:${escapeHtml(subj.color)}"></span><span>${escapeHtml(subj.emoji)} ${escapeHtml(subj.name)}</span></div>
          <div class="session-meta">${formatTimeHM(sess.startTs)} ~ ${formatTimeHM(sess.endTs)}</div>
          ${sess.memo ? `<div class="session-memo">${escapeHtml(sess.memo)}</div>` : ''}
        </div>
        <div class="session-right">
          <span class="session-duration">${formatDurationKo(sess.durationSeconds)}</span>
          <button type="button" class="session-edit-btn" title="기록 수정">✎</button>
          <button type="button" class="todo-del-btn" title="삭제">✕</button>
        </div>
      `;
      item.querySelector('.session-edit-btn').addEventListener('click', () => {
        if (!el.editSessionModal) return;
        editingSessionId = sess.id;
        el.editSessionSubject.innerHTML = '';
        state.subjects.forEach((s) => {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `${s.emoji} ${s.name}`;
          if (s.id === sess.subjectId) opt.selected = true;
          el.editSessionSubject.appendChild(opt);
        });
        el.editSessionMinutes.value = Math.max(1, Math.round((Number(sess.durationSeconds) || 60) / 60));
        el.editSessionMemo.value = sess.memo || '';
        el.editSessionModal.showModal();
      });
      item.querySelector('.todo-del-btn').addEventListener('click', () => {
        const target = state.subjects.find((s) => s.id === sess.subjectId);
        if (target) target.seconds = Math.max(0, target.seconds - sess.durationSeconds);
        state.sessions = state.sessions.filter((x) => x.id !== sess.id);
        scheduleSyncState(true, { allowDecrease: true });
        renderAll();
      });
      el.sessionLogList.appendChild(item);
    });
  }

  function renderPastHistory(now = serverNow()) {
    if (!el.pastHistoryList || !state) return;
    const history = state.dailyHistory || {};
    const weekDayKo = ['일', '월', '화', '수', '목', '금', '토'];
    el.pastHistoryList.innerHTML = '';

    for (let i = 1; i <= 14; i += 1) {
      const targetMs = now - i * 86400000;
      const dateKey = getTodayKey(new Date(targetMs));
      const dayIdx = new Date(targetMs + STUDY_DAY_SHIFT_MS).getUTCDay();
      const sec = Math.max(0, Number(history[dateKey]) || 0);
      const row = document.createElement('div');
      row.className = 'past-history-row';
      row.innerHTML = `
        <div class="past-history-meta">
          <span class="past-history-date">${escapeHtml(dateKey)}</span>
          <span class="card-subtitle">(${weekDayKo[dayIdx]})</span>
        </div>
        <div class="past-history-right">
          <strong class="session-duration">${sec > 0 ? formatDurationKo(sec) : '기록 없음'}</strong>
          <button type="button" class="session-edit-btn" title="과거 기록 수정">✎</button>
        </div>
      `;
      row.querySelector('.session-edit-btn').addEventListener('click', () => {
        if (!el.editPastDayModal) return;
        editingPastDateKey = dateKey;
        const hrs = Math.floor(sec / 3600);
        const mins = Math.floor((sec % 3600) / 60);
        if (el.editPastDayTitle) el.editPastDayTitle.textContent = `${dateKey} (${weekDayKo[dayIdx]}) 기록 수정`;
        if (el.editPastDayHours) el.editPastDayHours.value = hrs;
        if (el.editPastDayMinutes) el.editPastDayMinutes.value = mins;
        el.editPastDayModal.showModal();
      });
      el.pastHistoryList.appendChild(row);
    }
  }

  function generateShareReport() {
    const now = Date.now();
    const totalStudy = getTotalStudySeconds(now);
    const totalBreak = getTotalBreakSeconds(now);
    const goalPct = Math.min(100, Math.round((totalStudy / Math.max(60, state.dailyGoalSeconds)) * 100));
    const eff = totalStudy + totalBreak === 0 ? 100 : Math.round((totalStudy / (totalStudy + totalBreak)) * 100);
    const subjectLines = state.subjects
      .map((s) => ({ ...s, live: getSubjectLiveSeconds(s.id, now) }))
      .filter((s) => s.live > 0)
      .sort((a, b) => b.live - a.live)
      .map((s) => `  • ${s.emoji} ${s.name}: ${formatHMS(s.live)}`);

    return [
      `[STUDYMATE // DAILY LOG] ${getTodayKey()}`,
      `👤 ${state.profile.avatar} ${state.profile.name} (${state.profile.category}) · ${el.ddayValueText.textContent}`,
      ``,
      `⏱️ 오늘 총 순공: ${formatHMS(totalStudy)} (목표 ${goalPct}% · 집중 효율 ${eff}%)`,
      `☕ 휴식: ${formatHMS(totalBreak)} | 🔥 최장 연속: ${formatMS(Math.max(state.longestFocusSeconds, getCurrentSessionElapsed(now)))}`,
      ``,
      `📌 과목별 순공`,
      ...(subjectLines.length ? subjectLines : ['  • 기록된 과목 없음']),
      ``,
      `💬 "${state.profile.quote || '오늘도 수고했어!'}"`,
    ].join('\n');
  }

  function renderShareCardCanvas() {
    const canvas = el.shareCardCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const accent = ACCENT_HEX[state.accent] || '#ccff00';
    const now = Date.now();
    const totalStudy = getTotalStudySeconds(now);
    const totalBreak = getTotalBreakSeconds(now);
    const eff = totalStudy + totalBreak === 0 ? 100 : Math.round((totalStudy / (totalStudy + totalBreak)) * 100);
    const goalPct = Math.min(100, Math.round((totalStudy / Math.max(60, state.dailyGoalSeconds)) * 100));

    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#111114';
    ctx.fillRect(18, 18, W - 36, H - 36);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(18, 18, W - 36, H - 36);
    ctx.fillStyle = accent;
    ctx.fillRect(18, 18, W - 36, 4);

    ctx.font = '800 17px "Pretendard", sans-serif';
    ctx.fillStyle = accent;
    ctx.fillText('STUDYMATE · 오늘의 공부 기록', 42, 62);

    ctx.font = '600 15px "JetBrains Mono", monospace';
    ctx.fillStyle = '#a1a1aa';
    ctx.textAlign = 'right';
    ctx.fillText(`${getTodayKey()} · ${el.ddayValueText.textContent}`, W - 42, 62);
    ctx.textAlign = 'left';

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath(); ctx.moveTo(42, 82); ctx.lineTo(W - 42, 82); ctx.stroke();

    ctx.font = '600 14px "Pretendard", sans-serif';
    ctx.fillStyle = '#a1a1aa';
    ctx.fillText(`${state.profile.avatar} ${state.profile.name} (${state.profile.category})`, 42, 118);

    ctx.font = '800 66px "JetBrains Mono", monospace';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(formatHMS(totalStudy), 42, 192);

    ctx.font = '700 15px "JetBrains Mono", monospace';
    ctx.fillStyle = accent;
    ctx.fillText(`GOAL ${goalPct}%   ·   EFFICIENCY ${eff}%   ·   BREAK ${formatHMS(totalBreak)}`, 42, 232);

    const topSubjects = state.subjects.map((s) => ({ ...s, live: getSubjectLiveSeconds(s.id, now) })).sort((a, b) => b.live - a.live).slice(0, 4);
    const maxSubj = Math.max(1, ...topSubjects.map((s) => s.live));
    let barY = 276;
    topSubjects.forEach((s) => {
      ctx.font = '600 15px "Pretendard", sans-serif';
      ctx.fillStyle = '#fafafa';
      ctx.fillText(`${s.emoji} ${s.name}`, 42, barY);
      ctx.font = '700 14px "JetBrains Mono", monospace';
      ctx.fillStyle = '#a1a1aa';
      ctx.textAlign = 'right';
      ctx.fillText(formatHMS(s.live), 310, barY);
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.fillRect(330, barY - 12, 388, 12);
      const barW = s.live === 0 ? 0 : Math.max(8, Math.round((s.live / maxSubj) * 388));
      ctx.fillStyle = s.color || accent;
      ctx.fillRect(330, barY - 12, barW, 12);
      barY += 34;
    });

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath(); ctx.moveTo(42, 412); ctx.lineTo(W - 42, 412); ctx.stroke();
    ctx.font = '600 14px "Pretendard", sans-serif';
    ctx.fillStyle = '#a1a1aa';
    ctx.fillText(`"${state.profile.quote || '오늘도 한 걸음 전진.'}"`, 42, 434);
  }

  /* =========================================================
   * [VIEW 5] 설정 동기화
   * ========================================================= */
  function syncSettingsFormValues() {
    el.setProfileName.value = state.profile.name || '';
    el.setProfileAvatar.value = state.profile.avatar || '⚡';
    el.setProfileCategory.value = state.profile.category || '자율 학습';
    el.setProfileQuote.value = state.profile.quote || '';

    el.themePickBtns.forEach((b) => b.classList.toggle('active', b.dataset.themePick === (state.theme || 'dark')));
    el.accentPickBtns.forEach((b) => b.classList.toggle('active', b.dataset.accentPick === (state.accent || 'lime')));
    el.timerStyleBtns.forEach((b) => b.classList.toggle('active', b.dataset.timerStyle === (state.timerStyle || 'ring')));

    el.setGoalHours.value = Math.floor((state.dailyGoalSeconds || 21600) / 3600);
    el.setGoalMinutes.value = Math.floor(((state.dailyGoalSeconds || 21600) % 3600) / 60);
    el.setDdayTitle.value = state.dday.title || '목표 달성';
    el.setDdayDate.value = state.dday.date || getTodayKey();
    el.setPomoFocus.value = state.timer.pomodoroFocusMin || 25;
    el.setPomoBreak.value = state.timer.pomodoroBreakMin || 5;

    el.setNotifyToggle.checked = Boolean(state.notificationsEnabled);
    if (el.setSoundToggle) el.setSoundToggle.checked = state.soundEffectsEnabled === true;
    el.setWakeLockToggle.checked = state.wakeLockEnabled !== false;
    renderPwaSettingsCard();
  }

  function renderPwaSettingsCard() {
    if (!el.settingsPwaCard || !el.settingsPwaInstallBtn || !el.settingsPwaStatus) return;
    const st = typeof window.__pwaHelper?.getState === 'function' ? window.__pwaHelper.getState() : null;
    if (!st) return;

    if (st.isStandalone || st.installed) {
      el.settingsPwaStatus.textContent = st.isStandalone
        ? '✅ 현재 설치된 앱으로 실행 중입니다.'
        : '✅ 이 기기에 앱이 설치되어 있습니다.';
      el.settingsPwaInstallBtn.textContent = '✅ 이미 앱으로 설치됨';
      el.settingsPwaInstallBtn.disabled = true;
      if (el.settingsOpenChromeBtn) el.settingsOpenChromeBtn.classList.add('hidden');
      return;
    }

    el.settingsPwaInstallBtn.disabled = false;
    if (el.settingsOpenChromeBtn) {
      el.settingsOpenChromeBtn.classList.remove('hidden');
      el.settingsOpenChromeBtn.textContent = st.isIos ? '🧭 Safari로 열기 / 복사' : '🌐 Chrome으로 열기';
    }

    if (st.inApp) {
      el.settingsPwaStatus.textContent = '⚠️ 인앱 브라우저(카톡 등)에서는 설치가 제한됩니다. Chrome/Safari로 열어주세요.';
      el.settingsPwaInstallBtn.textContent = st.isAndroid ? '🌐 Chrome으로 열어 설치하기' : '🧭 외부 브라우저로 열기';
    } else if (st.canPrompt) {
      el.settingsPwaStatus.textContent = '📲 지금 바로 홈 화면 앱 바로가기를 설치할 수 있어요!';
      el.settingsPwaInstallBtn.textContent = '📲 앱 바로가기 설치하기';
    } else if (st.isIos) {
      el.settingsPwaStatus.textContent = '📱 Safari 공유(□↑) → "홈 화면에 추가"로 설치할 수 있습니다.';
      el.settingsPwaInstallBtn.textContent = '📲 아이폰 앱 설치 방법 보기';
    } else if (st.isAndroid && !st.isChrome) {
      el.settingsPwaStatus.textContent = '🌐 Chrome으로 접속하면 원탭 설치가 가장 잘 동작합니다.';
      el.settingsPwaInstallBtn.textContent = '🌐 Chrome으로 열기';
    } else {
      el.settingsPwaStatus.textContent = '브라우저 메뉴(⋮) → "앱 설치 / 홈 화면에 추가" 또는 아래 Chrome 버튼을 이용하세요.';
      el.settingsPwaInstallBtn.textContent = '📲 앱 바로가기 설치 안내';
    }
  }

  function renderAll() {
    if (!state) return;
    syncLocalUserIntoLiveLists();
    renderGlobalIndicators();
    renderThemeAndShell();
    renderClockDisplays();
    renderTimerSuboptions();
    renderTimerDynamic();
    renderSubjects();
    renderTodos();
    renderSoundMixer();
    el.scratchpadTextarea.value = state.scratchpad || '';
    if (activeView === 'rooms') {
      if (currentRoomId && currentRoomDetail) renderRoomInside();
      else renderRoomsLobby();
    } else if (activeView === 'everyone') {
      renderEveryoneBoard();
    } else if (activeView === 'stats') {
      renderStatsKpis();
      renderTimetable();
      renderWeeklyChart();
      renderSubjectDonut();
      renderSessionLogs();
      renderShareCardCanvas();
      el.sharePreviewTextarea.value = generateShareReport();
    } else if (activeView === 'settings') {
      syncSettingsFormValues();
    }
  }

  /* =========================================================
   * 앱 부팅 (인증 완료 후)
   * ========================================================= */
  async function bootAuthenticatedApp(userObj) {
    currentUser = userObj;
    state = userObj.state;
    stateVersion = userObj.stateVersion || 1;
    stateDirty = false;
    updateClockOffset(userObj.serverTime);

    const adminLink = document.getElementById('adminPageLink');
    if (adminLink) adminLink.classList.toggle('hidden', !userObj?.isAdmin);
    if (el.settingsAdminLink) el.settingsAdminLink.classList.toggle('hidden', !userObj?.isAdmin);
    if (el.changePasswordBox) el.changePasswordBox.classList.toggle('hidden', Boolean(userObj?.isGuest));
    if (el.guestUpgradeBanner) el.guestUpgradeBanner.classList.toggle('hidden', !userObj?.isGuest);
    if (el.settingsGuestUpgradeBox) el.settingsGuestUpgradeBox.classList.toggle('hidden', !userObj?.isGuest);

    if (el.iosPushGuide) {
      const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
      el.iosPushGuide.classList.toggle('highlight', isIos && !isStandalone);
    }

    el.authScreen.classList.add('hidden');
    el.appShell.classList.remove('hidden');

    // 앱 설치 안내 배너 제어: 실제 앱(standalone)으로 실행 중일 때만 설치 완료로 숨김 (재설치 가능하도록 계정 플래그로 숨기지 않음)
    try {
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
      if (isStandalone && !userObj.pwaInstalled) {
        apiRequest('/api/me/pwa', { method: 'POST', body: JSON.stringify({ installed: true }) }).catch(() => {});
      }
      if (isStandalone && typeof window.__pwaMarkInstalled === 'function') {
        window.__pwaMarkInstalled();
      }
    } catch (_) {}
    renderPwaSettingsCard();

    renderAll();
    connectSseStream();
    loadUserNotifications();
    if (state.notificationsEnabled && !userObj.isGuest && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      subscribeWebPush(false).catch(() => {});
    }
    refreshRoomsList().then(() => {
      const hasJoined = allRoomsList.some((r) => r.isJoined);
      activeRoomLobbyTab = hasJoined ? 'mine' : 'explore';
      if (activeView === 'rooms' && !currentRoomId) renderRoomsLobby();
    });

    if (state.timer.status === 'studying') requestWakeLock();

    if (pendingOpenRoomId) {
      const targetCode = pendingOpenRoomId;
      pendingOpenRoomId = null;
      try {
        const p = new URLSearchParams(window.location.search);
        p.delete('openRoom');
        const nextQs = p.toString();
        history.replaceState(null, '', window.location.pathname + (nextQs ? `?${nextQs}` : ''));
      } catch (_) {}
      await openRoomByCode(targetCode);
    }

    // URL 초대 링크 (?join=ROOM_ID) 처리
    try {
      const params = new URLSearchParams(window.location.search);
      const joinCode = params.get('join') || params.get('room');
      if (joinCode) {
        switchView('rooms');
        const listData = await apiRequest('/api/rooms');
        allRoomsList = listData.rooms || [];
        renderHomeMyRoomChip();
        const target = allRoomsList.find((r) => r.roomId === joinCode.toUpperCase());
        if (target) {
          await attemptEnterRoom(target);
        } else {
          showToast(`스터디방 [${joinCode}]을 찾을 수 없습니다.`);
        }
      }
    } catch (_) {}
  }

  function showAuthError(msg) {
    el.authErrorBox.textContent = msg;
    el.authErrorBox.classList.remove('hidden');
  }

  function clearAuthError() {
    el.authErrorBox.classList.add('hidden');
  }

  async function logoutUser(showLoginToast = false) {
    const tokenToLogout = authToken;
    const now = Date.now();
    if (state?.timer) {
      if (state.timer.status === 'studying') {
        state.timer.sessionBaseSeconds = getCurrentSessionElapsed(now);
        state.timer.sessionStartedAt = null;
        if (state.timer.sessionBaseSeconds > (state.longestFocusSeconds || 0)) {
          state.longestFocusSeconds = state.timer.sessionBaseSeconds;
        }
        state.timer.status = 'idle';
        stateDirty = true;
      } else if (state.timer.status === 'break') {
        commitBreakSegment();
        state.timer.status = 'idle';
        stateDirty = true;
      }
      state.dailyHistory = state.dailyHistory || {};
      state.dailyHistory[state.dateKey] = getTotalStudySeconds(now);
    }

    if (tokenToLogout) {
      try {
        await fetch(`/api/auth/logout?token=${encodeURIComponent(tokenToLogout)}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenToLogout}` },
          keepalive: true,
        });
      } catch (_) {}
    }

    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    releaseWakeLock();
    localStorage.removeItem(TOKEN_KEY);
    authToken = '';
    currentUser = null;
    state = null;
    stateVersion = 1;
    stateDirty = false;
    currentRoomId = null;
    currentRoomDetail = null;
    allRoomsList = [];
    const adminLink = document.getElementById('adminPageLink');
    if (adminLink) adminLink.classList.add('hidden');
    if (el.settingsAdminLink) el.settingsAdminLink.classList.add('hidden');
    if (el.changePasswordBox) el.changePasswordBox.classList.add('hidden');
    if (el.guestUpgradeBanner) el.guestUpgradeBanner.classList.add('hidden');
    if (el.settingsGuestUpgradeBox) el.settingsGuestUpgradeBox.classList.add('hidden');
    el.appShell.classList.add('hidden');
    el.authScreen.classList.remove('hidden');
    document.title = 'STUDYMATE — 집중 공부 타이머';
    clearAuthError();
    if (showLoginToast) showToast('로그아웃되었습니다.');
  }

  /* =========================================================
   * 이벤트 바인딩
   * ========================================================= */
  function toggleZenMode(force) {
    zenModeOpen = typeof force === 'boolean' ? force : !zenModeOpen;
    el.zenOverlay.classList.toggle('hidden', !zenModeOpen);
  }

  function bindEvents() {
    // 모달 닫기
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlg = document.getElementById(btn.dataset.closeModal);
        if (dlg && dlg.open) dlg.close();
      });
    });
    document.querySelectorAll('dialog.app-modal').forEach((dlg) => {
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) dlg.close();
      });
    });

    // 로그인 / 회원가입 탭
    el.authTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.authTab;
        el.authTabs.forEach((t) => t.classList.toggle('active', t === tab));
        el.loginForm.classList.toggle('hidden', target !== 'login');
        el.registerForm.classList.toggle('hidden', target !== 'register');
        clearAuthError();
      });
    });

    document.querySelectorAll('#regAvatarPresets .avatar-pick').forEach((btn) => {
      btn.addEventListener('click', () => { el.regAvatar.value = btn.textContent; });
    });

    el.loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearAuthError();
      try {
        const res = await apiRequest('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            username: el.loginUsername.value.trim(),
            password: el.loginPassword.value,
            tracking: collectTrackingPayload(),
          }),
        });
        authToken = res.token;
        localStorage.setItem(TOKEN_KEY, authToken);
        await bootAuthenticatedApp(res.user);
      } catch (err) {
        showAuthError(err.message);
      }
    });

    el.registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearAuthError();
      try {
        const res = await apiRequest('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            username: el.regUsername.value.trim(),
            password: el.regPassword.value,
            name: el.regName.value.trim(),
            avatar: el.regAvatar.value.trim(),
            category: el.regCategory.value,
            goalHours: Number(el.regGoalHours.value) || 6,
            quote: el.regQuote.value.trim(),
            tracking: collectTrackingPayload(),
          }),
        });
        authToken = res.token;
        localStorage.setItem(TOKEN_KEY, authToken);
        await bootAuthenticatedApp(res.user);
        showToast('🎉 회원가입을 환영합니다!');
      } catch (err) {
        showAuthError(err.message);
      }
    });

    el.guestLoginBtn.addEventListener('click', async () => {
      clearAuthError();
      try {
        const res = await apiRequest('/api/auth/guest', {
          method: 'POST',
          body: JSON.stringify({ tracking: collectTrackingPayload() }),
        });
        authToken = res.token;
        localStorage.setItem(TOKEN_KEY, authToken);
        await bootAuthenticatedApp(res.user);
        showToast('⚡ 게스트로 입장했습니다! 설정에서 닉네임을 바꿀 수 있습니다.');
      } catch (err) {
        showAuthError(err.message);
      }
    });

    el.logoutBtn.addEventListener('click', () => logoutUser());
    if (el.settingsLogoutBtn) el.settingsLogoutBtn.addEventListener('click', () => logoutUser(true));
    if (el.topbarAccountBtn) el.topbarAccountBtn.addEventListener('click', () => switchView('settings'));
    if (el.topbarLiveTimerPill) el.topbarLiveTimerPill.addEventListener('click', () => switchView('timer'));
    if (el.guestGoLoginBtn) {
      el.guestGoLoginBtn.addEventListener('click', () => {
        logoutUser(true);
        const loginTab = document.querySelector('[data-auth-tab="login"]');
        if (loginTab) loginTab.click();
      });
    }

    const openUpgradeModal = () => {
      if (!el.upgradeGuestModal) return;
      if (el.upgradeGuestError) {
        el.upgradeGuestError.textContent = '';
        el.upgradeGuestError.classList.add('hidden');
      }
      if (el.upgradeUsername) el.upgradeUsername.value = '';
      if (el.upgradePassword) el.upgradePassword.value = '';
      if (el.upgradeName) el.upgradeName.value = state?.profile?.name || '';
      el.upgradeGuestModal.showModal();
      el.upgradeUsername?.focus();
    };
    if (el.guestOpenUpgradeBtn) el.guestOpenUpgradeBtn.addEventListener('click', openUpgradeModal);
    if (el.settingsUpgradeGuestBtn) el.settingsUpgradeGuestBtn.addEventListener('click', openUpgradeModal);
    if (el.upgradeGuestForm) {
      el.upgradeGuestForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (el.upgradeGuestError) el.upgradeGuestError.classList.add('hidden');
        try {
          const res = await apiRequest('/api/auth/upgrade-guest', {
            method: 'POST',
            body: JSON.stringify({
              username: el.upgradeUsername?.value.trim(),
              password: el.upgradePassword?.value,
              name: el.upgradeName?.value.trim(),
            }),
          });
          el.upgradeGuestModal.close();
          await bootAuthenticatedApp(res.user);
          showToast('정식 회원으로 전환되었습니다! 이제 다른 기기에서도 로그인할 수 있습니다.');
        } catch (err) {
          if (el.upgradeGuestError) {
            el.upgradeGuestError.textContent = err.message || '전환에 실패했습니다.';
            el.upgradeGuestError.classList.remove('hidden');
          }
        }
      });
    }

    if (el.homeMyRoomChip) {
      el.homeMyRoomChip.addEventListener('click', () => {
        const rid = el.homeMyRoomChip.dataset.quickRoomId;
        switchView('rooms');
        if (rid && currentRoomId !== rid) {
          enterRoomDirectly(rid).catch(() => {});
        } else if (rid && currentRoomDetail) {
          renderRoomInside();
        }
      });
    }

    // 5개 카테고리 내비게이션 (사이드바 + 모바일 바)
    el.navButtons.forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });

    el.topDdayBadge.addEventListener('click', () => switchView('settings'));

    // Zen 모드
    el.openZenModeBtn.addEventListener('click', () => toggleZenMode(true));
    el.zenExitBtn.addEventListener('click', () => toggleZenMode(false));
    el.zenStartPauseBtn.addEventListener('click', () => (state.timer.status === 'studying' ? pauseStudying() : startStudying()));
    el.zenBreakBtn.addEventListener('click', toggleBreakMode);

    // 타이머 모드 & 컨트롤
    el.modeTabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.mode;
        if (state.timer.mode === nextMode) return;
        if (state.timer.status === 'studying') commitStudySegment();
        else if (state.timer.status === 'break') commitBreakSegment();
        state.timer.status = 'idle';
        state.timer.mode = nextMode;
        scheduleSyncState(true);
        renderAll();
      });
    });

    const toggleRing = () => (state.timer.status === 'studying' ? pauseStudying() : startStudying());
    el.timerRingToggle.addEventListener('click', toggleRing);
    el.timerRingToggle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); toggleRing(); }
    });
    el.startPauseBtn.addEventListener('click', toggleRing);
    el.toggleBreakBtn.addEventListener('click', toggleBreakMode);
    el.finishSessionBtn.addEventListener('click', finishCurrentSession);

    // 타이머 하단 서브탭 (과목 / 할 일 / 사운드 랩)
    el.homeTabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.dataset.homeTab;
        el.homeTabBtns.forEach((b) => b.classList.toggle('active', b === btn));
        el.homeSubjectsPanel.classList.toggle('active', t === 'subjects');
        el.homeTodosPanel.classList.toggle('active', t === 'todos');
        el.homeSoundsPanel.classList.toggle('active', t === 'sounds');
        el.toggleAddSubjectBtn.classList.toggle('hidden', t !== 'subjects');
      });
    });

    // 과목 추가
    let selectedSubjectColor = '#ccff00';
    el.toggleAddSubjectBtn.addEventListener('click', () => {
      el.addSubjectForm.classList.toggle('hidden');
      if (!el.addSubjectForm.classList.contains('hidden')) el.newSubjectName.focus();
    });
    el.subjectColorPicker.querySelectorAll('.color-dot').forEach((dot) => {
      dot.addEventListener('click', () => {
        el.subjectColorPicker.querySelectorAll('.color-dot').forEach((d) => d.classList.remove('active'));
        dot.classList.add('active');
        selectedSubjectColor = dot.dataset.color;
      });
    });
    el.addSubjectForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = el.newSubjectName.value.trim();
      if (!name) return;
      const emoji = el.newSubjectEmoji.value.trim() || '📚';
      state.subjects.push({ id: `subj-${Date.now().toString(36)}`, name, emoji, color: selectedSubjectColor, seconds: 0 });
      el.newSubjectName.value = '';
      el.addSubjectForm.classList.add('hidden');
      scheduleSyncState(true);
      renderSubjects();
      showToast(`📚 [${emoji} ${name}] 과목이 추가되었습니다.`);
    });

    // 과목 수정 모달
    if (el.editSubjectColorPicker) {
      el.editSubjectColorPicker.querySelectorAll('.color-dot').forEach((dot) => {
        dot.addEventListener('click', () => {
          el.editSubjectColorPicker.querySelectorAll('.color-dot').forEach((d) => d.classList.remove('active'));
          dot.classList.add('active');
        });
      });
    }
    if (el.editSubjectForm) {
      el.editSubjectForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const subj = state?.subjects?.find((s) => s.id === editingSubjectId);
        if (!subj) return;
        const newName = el.editSubjectName.value.trim();
        if (!newName) return;
        const newEmoji = el.editSubjectEmoji.value.trim() || '📚';
        const activeDot = el.editSubjectColorPicker?.querySelector('.color-dot.active');
        subj.name = newName;
        subj.emoji = newEmoji;
        if (activeDot?.dataset?.color) subj.color = activeDot.dataset.color;
        el.editSubjectModal.close();
        scheduleSyncState(true);
        renderAll();
        showToast(`[${newEmoji} ${newName}] 과목이 저장되었습니다.`);
      });
    }

    // 할 일 & 핀 고정
    el.addTodoForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = el.todoInput.value.trim();
      if (!text) return;
      state.todos.unshift({ id: `todo-${Date.now().toString(36)}`, text, subjectId: el.todoSubjectSelect.value || state.activeSubjectId, done: false });
      el.todoInput.value = '';
      scheduleSyncState();
      renderTodos();
    });
    el.clearCompletedTodosBtn.addEventListener('click', () => {
      state.todos = state.todos.filter((t) => !t.done);
      scheduleSyncState();
      renderTodos();
    });
    el.completePinnedTaskBtn.addEventListener('click', () => {
      const pinned = state.todos.find((t) => t.id === state.pinnedTodoId);
      if (pinned) {
        pinned.done = true;
        state.pinnedTodoId = null;
        scheduleSyncState();
        renderTodos();
        spawnCheerParticles('✨');
      }
    });
    el.unpinTaskBtn.addEventListener('click', () => {
      state.pinnedTodoId = null;
      scheduleSyncState();
      renderTodos();
    });

    // 사운드 랩
    el.muteAllSoundsBtn.addEventListener('click', () => {
      soundTracksState.muted = !soundTracksState.muted;
      audioEngine.setMuted(soundTracksState.muted);
      renderSoundMixer();
    });

    // 수동 기록 모달
    el.openManualRecordBtn.addEventListener('click', () => {
      const d = new Date(Date.now() - 30 * 60000);
      el.manualStartTime.value = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      el.manualDurationMinutes.value = 30;
      el.manualMemoInput.value = '';
      el.manualModal.showModal();
    });
    el.manualForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const subjId = el.manualSubjectSelect.value || state.activeSubjectId;
      const [hh, mm] = (el.manualStartTime.value || '09:00').split(':').map(Number);
      const durMin = Math.max(1, Math.min(600, Number(el.manualDurationMinutes.value) || 30));
      const durSec = durMin * 60;
      const start = new Date();
      start.setHours(hh || 0, mm || 0, 0, 0);
      const subj = state.subjects.find((s) => s.id === subjId) || state.subjects[0];
      subj.seconds += durSec;
      if (durSec > state.longestFocusSeconds) state.longestFocusSeconds = durSec;
      state.sessions.unshift({
        id: `manual-${Date.now()}`,
        subjectId: subj.id,
        startTs: start.getTime(),
        endTs: start.getTime() + durSec * 1000,
        durationSeconds: durSec,
        memo: el.manualMemoInput.value.trim() || '수동 기록',
      });
      state.sessions.sort((a, b) => b.startTs - a.startTs);
      scheduleSyncState(true);
      renderAll();
      el.manualModal.close();
      showToast(`📝 ${subj.name} ${durMin}분 기록이 추가되었습니다.`);
    });

    // [VIEW 2] 스터디룸 이벤트
    el.openCreateRoomBtn.addEventListener('click', () => {
      el.createRoomName.value = '';
      el.createRoomPassword.value = '';
      el.createRoomCode.value = '';
      el.createRoomDesc.value = '';
      el.createRoomCategory.value = state.profile.category || '개발/코딩';
      el.createRoomModal.showModal();
    });

    el.createRoomForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiRequest('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({
            name: el.createRoomName.value.trim(),
            category: el.createRoomCategory.value,
            maxMembers: Number(el.createRoomMax.value) || 15,
            password: el.createRoomPassword.value,
            coopGoalHours: Number(el.createRoomGoalHours.value) || 10,
            roomId: el.createRoomCode.value.trim(),
            description: el.createRoomDesc.value.trim(),
          }),
        });
        currentRoomId = res.room.roomId;
        currentRoomDetail = res.room;
        el.createRoomModal.close();
        if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
          connectSseStream();
        }
        renderRoomInside();
        refreshRoomsList();
        showToast(`🎉 [${res.room.name}] 공부방이 개설되었습니다!`);
      } catch (err) {
        showToast(err.message);
      }
    });

    el.roomPasswordForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!pendingPasswordRoom) return;
      try {
        await enterRoomDirectly(pendingPasswordRoom.roomId, el.joinRoomPasswordInput.value);
        el.roomPasswordModal.close();
        pendingPasswordRoom = null;
      } catch (err) {
        el.pwModalError.textContent = err.message;
        el.pwModalError.classList.remove('hidden');
      }
    });

    if (el.roomLobbyTabs) {
      el.roomLobbyTabs.forEach((btn) => {
        btn.addEventListener('click', () => {
          setRoomLobbyTab(btn.dataset.roomLobbyTab);
        });
      });
    }
    if (el.roomCategorySelect) {
      el.roomCategorySelect.addEventListener('change', (e) => {
        roomCategoryFilter = e.target.value;
        renderRoomsLobby();
      });
    }
    document.querySelectorAll('[data-room-mobile-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeRoomMobileTab = btn.dataset.roomMobileTab;
        document.querySelectorAll('[data-room-mobile-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        const grid = document.getElementById('roomWorkspaceGrid');
        if (grid) grid.setAttribute('data-mobile-pane', activeRoomMobileTab);
      });
    });
    document.querySelectorAll('[data-room-access]').forEach((btn) => {
      btn.addEventListener('click', () => {
        roomAccessFilter = btn.dataset.roomAccess;
        document.querySelectorAll('[data-room-access]').forEach((b) => b.classList.toggle('active', b === btn));
        renderRoomsLobby();
      });
    });
    document.querySelectorAll('[data-desk-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        deskStatusFilter = btn.dataset.deskFilter;
        document.querySelectorAll('[data-desk-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderRoomDesks();
      });
    });
    document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.togglePw);
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '숨김' : '보기';
        btn.setAttribute('aria-pressed', show ? 'true' : 'false');
        btn.setAttribute('aria-label', show ? '비밀번호 숨기기' : '비밀번호 보기');
      });
    });
    const homeSprintGoBtn = document.getElementById('homeSprintGoBtn');
    if (homeSprintGoBtn) {
      homeSprintGoBtn.addEventListener('click', () => {
        switchView('rooms');
        if (currentRoomId && (!currentRoomDetail || currentRoomDetail.roomId !== currentRoomId)) {
          enterRoomDirectly(currentRoomId).catch(() => {});
        }
      });
    }
    const openJoinByCodeBtn = document.getElementById('openJoinByCodeBtn');
    const joinByCodeModal = document.getElementById('joinByCodeModal');
    const joinByCodeForm = document.getElementById('joinByCodeForm');
    const joinCodeRoomId = document.getElementById('joinCodeRoomId');
    const joinCodePassword = document.getElementById('joinCodePassword');
    const joinCodeError = document.getElementById('joinCodeError');
    if (openJoinByCodeBtn && joinByCodeModal) {
      openJoinByCodeBtn.addEventListener('click', () => {
        if (joinCodeError) {
          joinCodeError.textContent = '';
          joinCodeError.classList.add('hidden');
        }
        if (joinCodeRoomId) joinCodeRoomId.value = '';
        if (joinCodePassword) joinCodePassword.value = '';
        joinByCodeModal.showModal();
        if (joinCodeRoomId) joinCodeRoomId.focus();
      });
    }
    if (joinByCodeForm) {
      joinByCodeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const code = (joinCodeRoomId?.value || '').trim().toUpperCase();
        const pw = (joinCodePassword?.value || '').trim();
        if (!code) {
          if (joinCodeError) {
            joinCodeError.textContent = '방 코드를 입력하세요.';
            joinCodeError.classList.remove('hidden');
          }
          return;
        }
        if (joinCodeError) joinCodeError.classList.add('hidden');
        try {
          await enterRoomDirectly(code, pw);
          joinByCodeModal?.close();
        } catch (err) {
          if (joinCodeError) {
            joinCodeError.textContent = err?.message || '입장에 실패했습니다.';
            joinCodeError.classList.remove('hidden');
          }
        }
      });
    }
    el.roomSearchInput.addEventListener('input', (e) => {
      roomSearchQuery = e.target.value;
      renderRoomsLobby();
    });

    el.backToLobbyBtn.addEventListener('click', () => {
      el.roomInsideView.classList.add('hidden');
      el.roomLobbyView.classList.remove('hidden');
      refreshRoomsList();
    });

    el.copyRoomInviteBtn.addEventListener('click', async () => {
      if (!currentRoomId) return;
      const inviteUrl = `${window.location.origin}/?join=${encodeURIComponent(currentRoomId)}`;
      try {
        await navigator.clipboard.writeText(inviteUrl);
        showToast(`🔗 초대 링크(${inviteUrl})가 복사되었습니다!`);
      } catch (_) {
        showToast(`방 코드: ${currentRoomId}`);
      }
    });

    el.leaveRoomBtn.addEventListener('click', async () => {
      if (!currentRoomId) return;
      try {
        await apiRequest('/api/rooms/leave', { method: 'POST', body: JSON.stringify({ roomId: currentRoomId }) });
        currentRoomId = null;
        currentRoomDetail = null;
        connectSseStream();
        await refreshRoomsList();
        renderRoomsLobby();
        showToast('스터디방에서 나왔습니다.');
      } catch (err) {
        showToast(err.message);
      }
    });

    el.deleteRoomBtn.addEventListener('click', async () => {
      if (!currentRoomId) return;
      try {
        await apiRequest('/api/rooms/delete', { method: 'POST', body: JSON.stringify({ roomId: currentRoomId }) });
        currentRoomId = null;
        currentRoomDetail = null;
        connectSseStream();
        await refreshRoomsList();
        renderRoomsLobby();
        showToast('스터디방을 삭제했습니다.');
      } catch (err) {
        showToast(err.message);
      }
    });

    el.coopGoalBtn.addEventListener('click', () => {
      el.coopGoalHoursInput.value = Math.max(1, Math.round((currentRoomDetail?.coopGoalSeconds || 36000) / 3600));
      el.coopGoalModal.showModal();
    });
    el.coopGoalForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!currentRoomId) return;
      const hrs = Math.max(1, Math.min(200, Number(el.coopGoalHoursInput.value) || 10));
      await apiRequest('/api/rooms/action', {
        method: 'POST',
        body: JSON.stringify({ type: 'coop-goal', roomId: currentRoomId, goalSeconds: hrs * 3600 }),
      }).catch(() => {});
      el.coopGoalModal.close();
    });

    if (el.startSprintBtn) {
      el.startSprintBtn.addEventListener('click', async () => {
        if (!currentRoomId || el.startSprintBtn.disabled) return;
        const mins = Number(el.sprintDurationSelect?.value) || 25;
        el.startSprintBtn.disabled = true;
        try {
          const res = await apiRequest('/api/rooms/action', {
            method: 'POST',
            body: JSON.stringify({
              type: 'sprint',
              action: 'start',
              roomId: currentRoomId,
              durationSeconds: mins * 60,
              label: `${mins}분 같이 달리기`,
            }),
          });
          if (currentRoomDetail) {
            currentRoomDetail.sprint = res.sprint || null;
            if (res.chatMsg) {
              currentRoomDetail.chat = currentRoomDetail.chat || [];
              if (!currentRoomDetail.chat.some((c) => c.id === res.chatMsg.id)) {
                currentRoomDetail.chat.push(res.chatMsg);
                renderRoomChat();
              }
            }
            renderRoomSprint(Date.now());
          }
          showToast(`${mins}분 같이 달리기를 시작했습니다.`);
        } catch (err) {
          showToast(err.message);
        } finally {
          el.startSprintBtn.disabled = false;
        }
      });
    }

    if (el.joinSprintTimerBtn) {
      el.joinSprintTimerBtn.addEventListener('click', () => {
        if (state?.timer?.status !== 'studying') startStudying();
        renderRoomSprint(Date.now());
      });
    }

    el.stopSprintBtn.addEventListener('click', async () => {
      if (!currentRoomId) return;
      try {
        const res = await apiRequest('/api/rooms/action', {
          method: 'POST',
          body: JSON.stringify({ type: 'sprint', action: 'stop', roomId: currentRoomId }),
        });
        if (currentRoomDetail) {
          currentRoomDetail.sprint = null;
          if (res.chatMsg) {
            currentRoomDetail.chat = currentRoomDetail.chat || [];
            if (!currentRoomDetail.chat.some((c) => c.id === res.chatMsg.id)) {
              currentRoomDetail.chat.push(res.chatMsg);
              renderRoomChat();
            }
          }
          renderRoomSprint(Date.now());
        }
        showToast('방 같이 달리기를 중단했습니다.');
      } catch (err) {
        showToast(err.message);
      }
    });

    document.querySelectorAll('[data-room-cheer]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!currentRoomId) return;
        spawnCheerParticles(btn.dataset.roomCheer);
        try {
          const res = await apiRequest('/api/rooms/action', {
            method: 'POST',
            body: JSON.stringify({ type: 'cheer', roomId: currentRoomId, emoji: btn.dataset.roomCheer, label: btn.dataset.label }),
          });
          if (currentRoomDetail && res.cheer) {
            currentRoomDetail.chat = currentRoomDetail.chat || [];
            if (!currentRoomDetail.chat.some((c) => c.id === res.cheer.id)) {
              currentRoomDetail.chat.push(res.cheer);
              renderRoomChat();
            }
          }
        } catch (_) {}
      });
    });

    el.roomChatInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
    });

    el.roomChatForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!currentRoomId || chatSending) return;
      const text = el.roomChatInput.value.trim();
      if (!text) return;
      chatSending = true;
      const tempId = `local-${Date.now()}`;
      const localMsg = {
        id: tempId,
        roomId: currentRoomId,
        kind: 'chat',
        fromId: currentUser?.id,
        fromName: state?.profile?.name || currentUser?.username || '나',
        fromAvatar: state?.profile?.avatar || '⚡',
        text,
        createdAt: Date.now(),
      };
      if (currentRoomDetail) {
        currentRoomDetail.chat = currentRoomDetail.chat || [];
        currentRoomDetail.chat.push(localMsg);
        renderRoomChat();
      }
      el.roomChatInput.value = '';
      try {
        const res = await apiRequest('/api/rooms/action', {
          method: 'POST',
          body: JSON.stringify({ type: 'chat', roomId: currentRoomId, text }),
        });
        if (currentRoomDetail && res.msg) {
          currentRoomDetail.chat = currentRoomDetail.chat.filter((c) => c.id !== tempId);
          if (!currentRoomDetail.chat.some((c) => c.id === res.msg.id)) {
            currentRoomDetail.chat.push(res.msg);
          }
          renderRoomChat();
        }
      } catch (err) {
        if (currentRoomDetail) {
          currentRoomDetail.chat = currentRoomDetail.chat.filter((c) => c.id !== tempId);
          renderRoomChat();
        }
        el.roomChatInput.value = text;
        showToast(err.message);
      } finally {
        chatSending = false;
      }
    });

    // [VIEW 3] 전체 현황 필터 & 정렬
    el.everyonePeriodTabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        everyoneRankPeriod = btn.dataset.evPeriod || 'today';
        everyonePageLimit = 20;
        el.everyonePeriodTabs.forEach((b) => b.classList.toggle('active', b === btn));
        renderEveryoneBoard();
      });
    });
    if (el.notifBellBtn) {
      el.notifBellBtn.addEventListener('click', () => {
        if (!el.notifModal) return;
        el.notifModal.showModal();
        renderNotificationsUi();
        loadUserNotifications();
      });
    }
    if (el.notifMarkAllReadBtn) {
      el.notifMarkAllReadBtn.addEventListener('click', async () => {
        await markNotificationsRead({ all: true });
        showToast('모든 알림을 읽음 처리했습니다.');
      });
    }
    if (el.notifEnablePushBtn) {
      el.notifEnablePushBtn.addEventListener('click', async () => {
        const ok = await subscribeWebPush(true);
        if (ok) {
          state.notificationsEnabled = true;
          if (el.setNotifyToggle) el.setNotifyToggle.checked = true;
          scheduleSyncState(true);
          showToast('📲 앱/폰 푸시 알림이 활성화되었습니다.');
        } else {
          showToast('푸시 알림을 켜지 못했습니다. 브라우저 알림 권한을 확인해 주세요.');
        }
      });
    }
    if (el.arrivalNotifGoBtn) {
      el.arrivalNotifGoBtn.addEventListener('click', async () => {
        const roomId = el.arrivalNotifGoBtn.dataset.roomId;
        const notifId = el.arrivalNotifGoBtn.dataset.notifId;
        if (notifId) await markNotificationsRead({ id: notifId });
        if (roomId) await openRoomByCode(roomId);
      });
    }
    if (el.arrivalNotifDismissBtn) {
      el.arrivalNotifDismissBtn.addEventListener('click', async () => {
        const notifId = el.arrivalNotifDismissBtn.dataset.notifId;
        dismissedArrivalNotifId = notifId || '';
        if (notifId) await markNotificationsRead({ id: notifId });
        else if (el.arrivalNotifBanner) el.arrivalNotifBanner.classList.add('hidden');
      });
    }
    el.editSessionQuickBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.adjustMin) || 0;
        const cur = Number(el.editSessionMinutes.value) || 0;
        el.editSessionMinutes.value = Math.max(1, Math.min(1440, cur + delta));
      });
    });
    if (el.editSessionForm) {
      el.editSessionForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!state || !editingSessionId) return;
        const sess = (state.sessions || []).find((x) => x.id === editingSessionId);
        if (!sess) {
          el.editSessionModal.close();
          return;
        }
        const nextSubjId = el.editSessionSubject.value || sess.subjectId;
        const nextMinutes = Math.max(1, Math.min(1440, Math.round(Number(el.editSessionMinutes.value) || 1)));
        const nextDuration = nextMinutes * 60;
        const prevDuration = Math.max(0, Number(sess.durationSeconds) || 0);
        const prevSubj = state.subjects.find((s) => s.id === sess.subjectId);
        const nextSubj = state.subjects.find((s) => s.id === nextSubjId) || prevSubj;
        if (prevSubj) prevSubj.seconds = Math.max(0, (Number(prevSubj.seconds) || 0) - prevDuration);
        if (nextSubj) nextSubj.seconds = Math.max(0, (Number(nextSubj.seconds) || 0) + nextDuration);
        sess.subjectId = nextSubj ? nextSubj.id : sess.subjectId;
        sess.durationSeconds = nextDuration;
        sess.endTs = (Number(sess.startTs) || Date.now()) + nextDuration * 1000;
        sess.memo = el.editSessionMemo.value.trim();
        editingSessionId = null;
        el.editSessionModal.close();
        scheduleSyncState(true, { allowDecrease: true });
        renderAll();
        showToast('공부 기록을 수정했습니다.');
      });
    }

    el.editPastDayQuickBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const deltaMin = Number(btn.dataset.pastAdjust) || 0;
        const curMin = (Number(el.editPastDayHours?.value) || 0) * 60 + (Number(el.editPastDayMinutes?.value) || 0);
        const nextMin = Math.max(0, Math.min(1440, curMin + deltaMin));
        if (el.editPastDayHours) el.editPastDayHours.value = Math.floor(nextMin / 60);
        if (el.editPastDayMinutes) el.editPastDayMinutes.value = nextMin % 60;
      });
    });

    if (el.editPastDayForm) {
      el.editPastDayForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!state || !editingPastDateKey) return;
        const hrs = Math.max(0, Math.min(24, Number(el.editPastDayHours.value) || 0));
        const mins = Math.max(0, Math.min(59, Number(el.editPastDayMinutes.value) || 0));
        const totalSec = Math.min(24 * 3600, hrs * 3600 + mins * 60);
        state.dailyHistory = state.dailyHistory || {};
        if (totalSec > 0) state.dailyHistory[editingPastDateKey] = totalSec;
        else delete state.dailyHistory[editingPastDateKey];
        const savedKey = editingPastDateKey;
        editingPastDateKey = null;
        el.editPastDayModal.close();
        scheduleSyncState(true, { allowDecrease: true });
        renderAll();
        showToast(`${savedKey} 기록을 저장했습니다.`);
      });
    }

    if (el.editRoomNoticeBtn && el.roomNoticeModal) {
      el.editRoomNoticeBtn.addEventListener('click', () => {
        if (!currentRoomDetail) return;
        if (el.roomNoticeInput) el.roomNoticeInput.value = currentRoomDetail.notice || '';
        el.roomNoticeModal.showModal();
      });
    }

    if (el.roomNoticeForm) {
      el.roomNoticeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!currentRoomId || !currentRoomDetail) return;
        const notice = el.roomNoticeInput ? el.roomNoticeInput.value.trim() : '';
        try {
          const res = await apiRequest('/api/rooms/action', {
            method: 'POST',
            body: JSON.stringify({ type: 'notice', roomId: currentRoomId, notice }),
          });
          currentRoomDetail.notice = res.notice || '';
          el.roomNoticeModal.close();
          renderRoomInside();
          showToast(notice ? '📌 방 공지를 저장했습니다.' : '방 공지를 내렸습니다.');
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    if (el.everyoneCategorySelect) {
      el.everyoneCategorySelect.addEventListener('change', (e) => {
        everyoneCategoryFilter = e.target.value;
        everyonePageLimit = 20;
        renderEveryoneBoard();
      });
    }
    el.everyoneCategoryFilters.forEach((btn) => {
      btn.addEventListener('click', () => {
        everyoneCategoryFilter = btn.dataset.evCat;
        everyonePageLimit = 20;
        el.everyoneCategoryFilters.forEach((b) => b.classList.toggle('active', b === btn));
        renderEveryoneBoard();
      });
    });
    document.querySelectorAll('[data-ev-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        everyoneStatusFilter = btn.dataset.evStatus;
        everyonePageLimit = 20;
        document.querySelectorAll('[data-ev-status]').forEach((b) => b.classList.toggle('active', b === btn));
        renderEveryoneBoard();
      });
    });
    el.everyoneSortSelect.addEventListener('change', (e) => {
      everyoneSortBy = e.target.value;
      everyonePageLimit = 20;
      renderEveryoneBoard();
    });
    el.everyoneSearchInput.addEventListener('input', (e) => {
      everyoneSearchQuery = e.target.value;
      everyonePageLimit = 20;
      renderEveryoneBoard();
    });
    const everyoneLoadMoreBtn = document.getElementById('everyoneLoadMoreBtn');
    const everyoneShowAllBtn = document.getElementById('everyoneShowAllBtn');
    const jumpToMyRankBtn = document.getElementById('jumpToMyRankBtn');
    if (everyoneLoadMoreBtn) {
      everyoneLoadMoreBtn.addEventListener('click', () => {
        everyonePageLimit += 20;
        renderEveryoneBoard();
      });
    }
    if (everyoneShowAllBtn) {
      everyoneShowAllBtn.addEventListener('click', () => {
        everyonePageLimit = Infinity;
        renderEveryoneBoard();
      });
    }
    if (jumpToMyRankBtn) {
      jumpToMyRankBtn.addEventListener('click', () => {
        if (!currentUser) return;
        if (currentUser.isGuest) {
          switchView('settings');
          openUpgradeModal();
          return;
        }
        let myRow = document.querySelector(`[data-ev-user="${CSS.escape(currentUser.id)}"]`);
        if (!myRow) {
          everyonePageLimit = Infinity;
          renderEveryoneBoard();
          myRow = document.querySelector(`[data-ev-user="${CSS.escape(currentUser.id)}"]`);
        }
        if (myRow) {
          myRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }

    // [VIEW 4] 통계 & 플래너 서브탭
    el.statsTabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.dataset.statsTab;
        el.statsTabBtns.forEach((b) => b.classList.toggle('active', b === btn));
        el.statsTimetablePanel.classList.toggle('active', t === 'timetable');
        el.statsWeeklyPanel.classList.toggle('active', t === 'weekly');
        el.statsLogsPanel.classList.toggle('active', t === 'logs');
        el.statsCardPanel.classList.toggle('active', t === 'card');
        if (t === 'weekly') { renderWeeklyChart(); renderSubjectDonut(); }
        if (t === 'card') { renderShareCardCanvas(); el.sharePreviewTextarea.value = generateShareReport(); }
      });
    });

    el.scratchpadTextarea.addEventListener('input', () => {
      state.scratchpad = el.scratchpadTextarea.value;
      scheduleSyncState();
    });
    el.insertTimeMemoBtn.addEventListener('click', () => {
      const stamp = `[${formatTimeHM(Date.now())}] `;
      const ta = el.scratchpadTextarea;
      const start = ta.selectionStart || 0;
      ta.value = ta.value.slice(0, start) + stamp + ta.value.slice(ta.selectionEnd || 0);
      state.scratchpad = ta.value;
      scheduleSyncState();
      ta.focus();
    });
    el.copyMemoBtn.addEventListener('click', async () => {
      if (!el.scratchpadTextarea.value) return;
      await navigator.clipboard.writeText(el.scratchpadTextarea.value).catch(() => {});
      showToast('📋 메모를 복사했습니다.');
    });
    el.clearMemoBtn.addEventListener('click', () => {
      state.scratchpad = '';
      el.scratchpadTextarea.value = '';
      scheduleSyncState();
    });

    el.copyShareTextBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(el.sharePreviewTextarea.value).catch(() => {});
      showToast('📋 공부 인증 텍스트가 복사되었습니다!');
    });
    el.downloadSharePngBtn.addEventListener('click', () => {
      renderShareCardCanvas();
      const a = document.createElement('a');
      a.href = el.shareCardCanvas.toDataURL('image/png');
      a.download = `studymate-${getTodayKey()}.png`;
      a.click();
      showToast('🖼️ 공부 인증 PNG가 저장되었습니다!');
    });

    // [VIEW 5] 설정 이벤트
    if (window.__pwaHelper && typeof window.__pwaHelper.onChange === 'function') {
      window.__pwaHelper.onChange(renderPwaSettingsCard);
    }

    if (el.settingsPwaInstallBtn) {
      el.settingsPwaInstallBtn.addEventListener('click', async () => {
        if (!window.__pwaHelper) return;
        const res = await window.__pwaHelper.triggerInstall();
        if (res.status === 'already-installed') {
          showToast('✅ 이미 앱으로 설치되어 실행 중입니다.');
        } else if (res.status === 'accepted') {
          showToast('🎉 홈 화면에 STUDYMATE 앱이 설치되었습니다!');
        } else if (res.status === 'dismissed') {
          showToast('설치를 취소했습니다. 브라우저 메뉴(⋮) → 앱 설치에서도 다시 설치할 수 있어요.');
        } else if (res.status === 'opened-chrome') {
          showToast('🌐 Chrome으로 이동합니다. 열린 화면에서 설치를 눌러주세요!');
        } else if (res.status === 'opened-safari') {
          showToast('🧭 Safari로 이동합니다. 공유(□↑) → 홈 화면에 추가를 눌러주세요!');
        } else if (res.status === 'ios-manual') {
          showToast('📱 하단 Safari 공유 버튼(□↑) → "홈 화면에 추가" → "추가"를 눌러주세요!');
        } else if (res.status === 'need-chrome') {
          window.__pwaHelper.openInChrome();
          showToast('🌐 Chrome으로 열어 설치해 주세요!');
        } else if (res.status === 'inapp-manual') {
          showToast('우측 상단 ⋮ 메뉴에서 "다른 브라우저로 열기"를 누른 뒤 설치해 주세요.');
        } else {
          showToast('브라우저 우측 상단 메뉴(⋮) → "앱 설치" 또는 "홈 화면에 추가"를 눌러주세요! (재설치 직후엔 수동 메뉴가 필요할 수 있어요)');
        }
        renderPwaSettingsCard();
      });
    }

    if (el.settingsOpenChromeBtn) {
      el.settingsOpenChromeBtn.addEventListener('click', async () => {
        const res = window.__pwaHelper ? window.__pwaHelper.openInChrome() : { opened: 'manual' };
        if (res.opened === 'manual') {
          await navigator.clipboard.writeText(window.location.origin).catch(() => {});
          showToast('📋 주소를 복사했습니다! Chrome 주소창에 붙여넣어 열어주세요.');
        }
      });
    }

    if (el.settingsCopyAppUrlBtn) {
      el.settingsCopyAppUrlBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(window.location.origin).catch(() => {});
        showToast('📋 고정 주소를 복사했습니다! Chrome 주소창에 붙여넣어 설치하세요.');
      });
    }

    document.querySelectorAll('#setAvatarPresets .avatar-pick').forEach((btn) => {
      btn.addEventListener('click', () => { el.setProfileAvatar.value = btn.textContent; });
    });

    el.settingsProfileForm.addEventListener('submit', (e) => {
      e.preventDefault();
      state.profile.name = el.setProfileName.value.trim() || state.profile.name;
      state.profile.avatar = el.setProfileAvatar.value.trim() || '⚡';
      state.profile.category = el.setProfileCategory.value;
      state.profile.quote = el.setProfileQuote.value.trim();
      scheduleSyncState(true);
      renderThemeAndShell();
      showToast('✅ 프로필이 저장되었습니다.');
    });

    el.themePickBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.theme = btn.dataset.themePick;
        scheduleSyncState(true);
        renderThemeAndShell();
        syncSettingsFormValues();
      });
    });

    el.accentPickBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.accent = btn.dataset.accentPick;
        scheduleSyncState(true);
        renderThemeAndShell();
        syncSettingsFormValues();
      });
    });

    el.timerStyleBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.timerStyle = btn.dataset.timerStyle;
        scheduleSyncState(true);
        renderThemeAndShell();
        syncSettingsFormValues();
      });
    });

    el.settingsGoalForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const hrs = Math.max(0, Math.min(20, Number(el.setGoalHours.value) || 0));
      const mins = Math.max(0, Math.min(59, Number(el.setGoalMinutes.value) || 0));
      state.dailyGoalSeconds = Math.max(600, hrs * 3600 + mins * 60);
      state.dday.title = el.setDdayTitle.value.trim() || '목표 달성';
      state.dday.date = el.setDdayDate.value || getTodayKey();
      state.timer.pomodoroFocusMin = Math.max(5, Math.min(180, Number(el.setPomoFocus.value) || 25));
      state.timer.pomodoroBreakMin = Math.max(1, Math.min(60, Number(el.setPomoBreak.value) || 5));
      scheduleSyncState(true);
      renderAll();
      showToast('🎯 목표 및 타이머 설정이 저장되었습니다.');
    });

    el.setNotifyToggle.addEventListener('change', async () => {
      if (el.setNotifyToggle.checked) {
        if ('Notification' in window && Notification.permission === 'default') {
          const p = await Notification.requestPermission();
          if (p !== 'granted') {
            el.setNotifyToggle.checked = false;
            showToast('브라우저 알림 권한이 거부되었습니다.');
            return;
          }
        }
        state.notificationsEnabled = true;
        const pushOk = await subscribeWebPush(false);
        showToast(pushOk ? '📲 앱/폰 푸시 알림이 활성화되었습니다.' : '🔔 브라우저 알림이 활성화되었습니다.');
      } else {
        state.notificationsEnabled = false;
        unsubscribeWebPush();
        showToast('알림이 꺼졌습니다.');
      }
      scheduleSyncState(true);
    });

    if (el.setSoundToggle) {
      el.setSoundToggle.addEventListener('change', () => {
        state.soundEffectsEnabled = el.setSoundToggle.checked;
        if (state.soundEffectsEnabled) audioEngine.playChime();
        scheduleSyncState(true);
        showToast(state.soundEffectsEnabled ? '🔊 효과음이 켜졌습니다.' : '🔇 무음 알림 모드로 전환했습니다.');
      });
    }

    if (el.changePasswordForm) {
      el.changePasswordForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const currentPassword = el.curPasswordInput ? el.curPasswordInput.value : '';
        const newPassword = el.newPasswordInput ? el.newPasswordInput.value : '';
        try {
          await apiRequest('/api/auth/change-password', {
            method: 'POST',
            body: JSON.stringify({ currentPassword, newPassword }),
          });
          if (el.curPasswordInput) el.curPasswordInput.value = '';
          if (el.newPasswordInput) el.newPasswordInput.value = '';
          if (el.changePasswordBox) el.changePasswordBox.open = false;
          showToast('🔑 비밀번호가 변경되었습니다.');
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    el.setWakeLockToggle.addEventListener('change', () => {
      state.wakeLockEnabled = el.setWakeLockToggle.checked;
      if (state.wakeLockEnabled && state.timer.status === 'studying') requestWakeLock();
      else if (!state.wakeLockEnabled) releaseWakeLock();
      scheduleSyncState(true);
    });

    // Ctrl+K 커맨드 팔레트
    let cmdIdx = 0;
    let cmdFiltered = [];
    const buildCommands = () => {
      if (!state) return [];
      return [
        { title: state.timer.status === 'studying' ? '⏸ 타이머 일시정지' : '▶ 공부 타이머 시작', cat: 'TIMER', run: toggleRing },
        { title: '☕ 공부 ↔ 휴식 전환', cat: 'TIMER', run: toggleBreakMode },
        { title: '⏱️ 카테고리: 타이머', cat: 'NAV', run: () => switchView('timer') },
        { title: '👥 카테고리: 스터디룸', cat: 'NAV', run: () => switchView('rooms') },
        { title: '🌐 카테고리: 전체 현황 (현재 시각·모두의 시간)', cat: 'NAV', run: () => switchView('everyone') },
        { title: '📊 카테고리: 통계 & 플래너', cat: 'NAV', run: () => switchView('stats') },
        { title: '⚙️ 카테고리: 설정', cat: 'NAV', run: () => switchView('settings') },
        { title: '⛶ 풀스크린 몰입 모드', cat: 'VIEW', run: () => toggleZenMode() },
        ...state.subjects.map((s) => ({ title: `${s.emoji} 과목 시작: ${s.name}`, cat: 'SUBJECT', run: () => switchSubject(s.id, true) })),
        ...Object.keys(ACCENT_HEX).map((k) => ({
          title: `🎨 포인트 컬러: ${k.toUpperCase()}`,
          cat: 'THEME',
          run: () => { state.accent = k; scheduleSyncState(true); renderThemeAndShell(); },
        })),
      ];
    };

    const renderCommandList = () => {
      const q = el.commandSearchInput.value.trim().toLowerCase();
      const all = buildCommands();
      cmdFiltered = q ? all.filter((c) => c.title.toLowerCase().includes(q) || c.cat.toLowerCase().includes(q)) : all;
      if (cmdIdx >= cmdFiltered.length) cmdIdx = 0;
      el.commandList.innerHTML = '';
      if (cmdFiltered.length === 0) {
        el.commandList.innerHTML = '<div class="empty-hint">일치하는 명령이 없습니다.</div>';
        return;
      }
      cmdFiltered.forEach((cmd, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `command-item${i === cmdIdx ? ' active' : ''}`;
        btn.innerHTML = `<span>${escapeHtml(cmd.title)}</span><span class="command-item-cat">${cmd.cat}</span>`;
        btn.addEventListener('click', () => { el.commandModal.close(); cmd.run(); });
        el.commandList.appendChild(btn);
      });
    };

    const openCommandPalette = () => {
      if (!state) return;
      el.commandSearchInput.value = '';
      cmdIdx = 0;
      renderCommandList();
      el.commandModal.showModal();
      el.commandSearchInput.focus();
    };

    el.openCommandPaletteBtn.addEventListener('click', openCommandPalette);
    el.commandSearchInput.addEventListener('input', () => { cmdIdx = 0; renderCommandList(); });
    el.commandSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && cmdFiltered.length) { e.preventDefault(); cmdIdx = (cmdIdx + 1) % cmdFiltered.length; renderCommandList(); }
      else if (e.key === 'ArrowUp' && cmdFiltered.length) { e.preventDefault(); cmdIdx = (cmdIdx - 1 + cmdFiltered.length) % cmdFiltered.length; renderCommandList(); }
      else if (e.key === 'Enter' && cmdFiltered[cmdIdx]) { e.preventDefault(); el.commandModal.close(); cmdFiltered[cmdIdx].run(); }
    });

    // 키보드 단축키
    document.addEventListener('keydown', (e) => {
      if (!state) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        if (el.commandModal.open) el.commandModal.close();
        else openCommandPalette();
        return;
      }
      const tag = (e.target && e.target.tagName) || '';
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
      if (document.querySelector('dialog[open]')) return;

      if (e.key === 'Escape' && zenModeOpen) { toggleZenMode(false); return; }
      if (e.code === 'Space') { e.preventDefault(); toggleRing(); }
      else if (e.key === 'b' || e.key === 'B') { e.preventDefault(); toggleBreakMode(); }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleZenMode(); }
      else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); el.muteAllSoundsBtn.click(); }
    });

    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'hidden') {
        flushStateOnExit();
        return;
      }
      if (document.visibilityState === 'visible' && state?.timer?.status === 'studying') {
        requestWakeLock();
      }
      if (document.visibilityState === 'visible' && authToken && !stateDirty) {
        loadUserNotifications();
        try {
          const res = await apiRequest('/api/auth/me');
          if (res.user && (res.user.stateVersion || 1) > stateVersion) {
            state = res.user.state;
            stateVersion = res.user.stateVersion || stateVersion;
            renderAll();
          }
        } catch (_) {}
      }
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'open-room' && event.data.roomId) {
          openRoomByCode(event.data.roomId);
        }
      });
    }

    window.addEventListener('pagehide', flushStateOnExit);
    window.addEventListener('beforeunload', flushStateOnExit);
  }

  /* =========================================================
   * 메인 1초 루프 & 초기 부팅
   * ========================================================= */
  function startMainLoops() {
    let statsTickCounter = 0;
    let syncTickCounter = 0;
    setInterval(() => {
      const now = serverNow();
      renderClockDisplays(now);
      if (!state) return;

      const todayKey = getTodayKey(new Date(now));
      if (todayKey !== state.dateKey) {
        if (state.timer.status === 'studying') commitStudySegment('새벽 4시 정산');
        state.dailyHistory[state.dateKey] = getTotalStudySeconds(now);
        state.dateKey = todayKey;
        state.subjects.forEach((s) => { s.seconds = 0; });
        state.sessions = [];
        state.totalBreakSeconds = 0;
        state.longestFocusSeconds = 0;
        scheduleSyncState(true);
        renderAll();
      }

      checkTimerCompletion(now);
      checkStudyPresencePrompt(now);
      renderTimerDynamic(now);
      updateSubjectLiveTimes(now);
      updateEveryoneAndRoomTimersInPlace(now);

      if (activeView === 'stats') {
        statsTickCounter += 1;
        renderStatsKpis(now);
        const liveSessEl = document.getElementById('liveSessionTickDuration');
        if (liveSessEl) liveSessEl.textContent = formatHMS(getCurrentSessionElapsed(now));
        if (el.statsWeeklyPanel?.classList.contains('active')) {
          updateDonutInPlace(now);
          updateWeeklyChartInPlace(now);
        }
        if (el.statsTimetablePanel?.classList.contains('active')) {
          updateTimetableGaugesInPlace(now);
        }
      }

      if (activeView === 'rooms' && currentRoomId && currentRoomDetail && document.visibilityState === 'visible') {
        statsTickCounter += 1;
        if (statsTickCounter % 3 === 0) {
          apiRequest(`/api/rooms?roomId=${encodeURIComponent(currentRoomId)}`)
            .then((res) => {
              if (!res.room || res.room.roomId !== currentRoomId || !currentRoomDetail) return;
              const serverChat = res.room.chat || [];
              const existingIds = new Set((currentRoomDetail.chat || []).map((c) => c.id));
              let chatChanged = false;
              for (const m of serverChat) {
                if (!existingIds.has(m.id)) {
                  currentRoomDetail.chat.push(m);
                  chatChanged = true;
                }
              }
              const sprChanged =
                Boolean(res.room.sprint?.id) !== Boolean(currentRoomDetail.sprint?.id) ||
                res.room.sprint?.id !== currentRoomDetail.sprint?.id;
              const sig = (arr) =>
                (arr || [])
                  .map((m) => `${m.userId}:${m.status}:${m.isOnline}:${m.subjectName}:${m.baseSeconds}:${m.startedAt}:${m.name}`)
                  .join('|');
              const membersChanged = sig(currentRoomDetail.members) !== sig(res.room.members);
              currentRoomDetail.sprint = res.room.sprint || null;
              currentRoomDetail.members = res.room.members || currentRoomDetail.members;
              if (membersChanged) renderRoomDesks(serverNow());
              if (chatChanged) renderRoomChat();
              if (sprChanged) renderRoomSprint(serverNow());
            })
            .catch(() => {});
        }
      }

      // 2초마다 가벼운 다기기 실시간 상태 동기화 (PC <-> 모바일)
      syncTickCounter += 1;
      if (syncTickCounter % 6 === 0 && activeView === 'everyone' && authToken && document.visibilityState === 'visible') {
        refreshLiveUsers(false);
      }
      if (syncTickCounter % 2 === 0 && authToken && !stateDirty && !syncInFlight && !syncPollInFlight && document.visibilityState === 'visible') {
        syncPollInFlight = true;
        apiRequest(`/api/me/sync?v=${encodeURIComponent(stateVersion)}`)
          .then((res) => {
            updateClockOffset(res.serverTime);
            if (res.changed && res.state && !stateDirty && (res.stateVersion || 0) > stateVersion) {
              state = res.state;
              stateVersion = res.stateVersion;
              renderAll();
            }
          })
          .catch(() => {})
          .finally(() => {
            syncPollInFlight = false;
          });
      }
    }, 1000);
  }

  async function init() {
    sendVisitPing();
    bindEvents();
    startMainLoops();

    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('logged_out') === '1') {
        params.delete('logged_out');
        const nextQs = params.toString();
        history.replaceState(null, '', window.location.pathname + (nextQs ? `?${nextQs}` : ''));
        showToast('로그아웃되었습니다.');
      }
    } catch (_) {}

    if (authToken) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const res = await apiRequest('/api/auth/me');
          await bootAuthenticatedApp(res.user);
          return;
        } catch (err) {
          if (err && (err.status === 401 || err.status === 403)) {
            localStorage.removeItem(TOKEN_KEY);
            authToken = '';
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
      if (authToken) {
        showToast('서버 연결을 재시도하고 있습니다. 잠시 후 새로고침해 주세요.');
      }
    }

    el.authScreen.classList.remove('hidden');
    el.appShell.classList.add('hidden');
  }

  init();
})();
