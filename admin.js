(() => {
  'use strict';

  const ADMIN_TOKEN_KEY = 'studymate_admin_token_v1';
  const APP_TOKEN_KEY = 'studymate_token_v4';

  let adminToken = localStorage.getItem(ADMIN_TOKEN_KEY) || localStorage.getItem(APP_TOKEN_KEY) || '';
  let overviewData = null;
  let adminEventSource = null;
  let activeTab = 'overview';
  let activityFilter = 'all';
  let sseRefreshTimer = null;
  let adminClockOffset = 0;
  let lastAdminTop3Key = '';

  function adminNow() {
    return Date.now() + adminClockOffset;
  }

  function updateAdminClockOffset(serverTime) {
    if (typeof serverTime === 'number' && Number.isFinite(serverTime) && serverTime > 1e12) {
      adminClockOffset = serverTime - Date.now();
    }
  }

  const el = {
    toastContainer: document.getElementById('adminToastContainer'),
    loginScreen: document.getElementById('adminLoginScreen'),
    shell: document.getElementById('adminShell'),
    authTabs: document.querySelectorAll('[data-admin-auth-tab]'),
    authError: document.getElementById('adminAuthError'),
    accountForm: document.getElementById('adminAccountForm'),
    keyForm: document.getElementById('adminKeyForm'),
    adminUsername: document.getElementById('adminUsername'),
    adminPassword: document.getElementById('adminPassword'),
    adminKeyInput: document.getElementById('adminKeyInput'),

    liveStatus: document.getElementById('adminLiveStatus'),
    clock: document.getElementById('adminClock'),
    sessionTag: document.getElementById('adminSessionTag'),
    refreshBtn: document.getElementById('refreshAdminBtn'),
    exportCsvBtn: document.getElementById('exportCsvBtn'),
    logoutBtn: document.getElementById('adminLogoutBtn'),

    tabBtns: document.querySelectorAll('[data-admin-tab]'),
    panels: document.querySelectorAll('.admin-panel'),

    overviewKpiGrid: document.getElementById('overviewKpiGrid'),
    adminTop3Grid: document.getElementById('adminTop3Grid'),
    adminStudyingNowList: document.getElementById('adminStudyingNowList'),
    adminStudyingNowBadge: document.getElementById('adminStudyingNowBadge'),
    overallGradePill: document.getElementById('overallGradePill'),
    overallScoreValue: document.getElementById('overallScoreValue'),
    overallScoreLabel: document.getElementById('overallScoreLabel'),
    tierDistRow: document.getElementById('tierDistRow'),
    featureAdoptionList: document.getElementById('featureAdoptionList'),
    usageInsightList: document.getElementById('usageInsightList'),
    overviewChannelList: document.getElementById('overviewChannelList'),
    overviewActivityFeed: document.getElementById('overviewActivityFeed'),

    userSearchInput: document.getElementById('userSearchInput'),
    userStatusFilter: document.getElementById('userStatusFilter'),
    userGradeFilter: document.getElementById('userGradeFilter'),
    userSortSelect: document.getElementById('userSortSelect'),
    userTableMeta: document.getElementById('userTableMeta'),
    usersTableBody: document.getElementById('usersTableBody'),

    channelStatsBody: document.getElementById('channelStatsBody'),
    deviceBreakdownList: document.getElementById('deviceBreakdownList'),
    accessTypeBreakdownList: document.getElementById('accessTypeBreakdownList'),
    recentVisitsBody: document.getElementById('recentVisitsBody'),

    activityFilterChips: document.querySelectorAll('[data-act-filter]'),
    fullActivityFeed: document.getElementById('fullActivityFeed'),

    roomsTableMeta: document.getElementById('roomsTableMeta'),
    roomsTableBody: document.getElementById('roomsTableBody'),

    userDetailModal: document.getElementById('userDetailModal'),
    detailUserHeader: document.getElementById('detailUserHeader'),
    userDetailBody: document.getElementById('userDetailBody'),

    shareLinkModal: document.getElementById('shareLinkModal'),
    openShareLinkBtn: document.getElementById('openShareLinkBtn'),
    openShareLinkBtn2: document.getElementById('openShareLinkBtn2'),
    shareChannelSelect: document.getElementById('shareChannelSelect'),
    shareCustomField: document.getElementById('shareCustomField'),
    shareCustomSource: document.getElementById('shareCustomSource'),
    shareCampaignInput: document.getElementById('shareCampaignInput'),
    shareJoinRoomInput: document.getElementById('shareJoinRoomInput'),
    generatedShareUrl: document.getElementById('generatedShareUrl'),
    copyGeneratedUrlBtn: document.getElementById('copyGeneratedUrlBtn'),

    adminSystemBadges: document.getElementById('adminSystemBadges'),
    adminKeySecurityWarn: document.getElementById('adminKeySecurityWarn'),
    adminHealthUrlInput: document.getElementById('adminHealthUrlInput'),
    adminHealthCopyUrlBtn: document.getElementById('adminHealthCopyUrlBtn'),
  };

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatHMS(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
  }

  function formatDurationKo(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    if (s === 0) return '0분';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h === 0 && m === 0) return `${s}초`;
    if (h === 0) return `${m}분`;
    return `${h}시간 ${String(m).padStart(2, '0')}분`;
  }

  function formatDateTime(ts) {
    if (!ts) return '-';
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${mm}.${dd} ${hh}:${mi}:${ss}`;
  }

  function formatRelative(ts) {
    if (!ts) return '-';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return `${diffSec}초 전`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`;
    return `${Math.floor(diffSec / 86400)}일 전`;
  }

  function showToast(msg) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = msg;
    el.toastContainer.appendChild(node);
    setTimeout(() => node.remove(), 3200);
  }

  function showAuthError(msg) {
    el.authError.textContent = msg;
    el.authError.classList.remove('hidden');
  }

  function clearAuthError() {
    el.authError.classList.add('hidden');
  }

  async function adminApi(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function isAdminUserStudying(u) {
    return Boolean(u && (u.status === 'studying' || u.startedAt));
  }

  function getLiveUserTodaySeconds(u, now = adminNow()) {
    let sec = Number(u.usage?.todaySeconds) || 0;
    if (isAdminUserStudying(u) && u.startedAt) {
      const base = Number(u.baseSeconds) || 0;
      sec = base + Math.max(0, Math.floor((now - u.startedAt) / 1000));
    }
    return sec;
  }

  function switchTab(tabName) {
    activeTab = tabName;
    el.tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.adminTab === tabName));
    el.panels.forEach((p) => p.classList.toggle('active', p.id === `panel-${tabName}`));
  }

  /* =========================================================
   * 렌더링 함수
   * ========================================================= */
  function renderAdminLiveBoard(now = adminNow()) {
    if (!overviewData || !el.adminTop3Grid || !el.adminStudyingNowList) return;
    const allWithLive = (overviewData.users || [])
      .map((u) => ({ ...u, liveSec: getLiveUserTodaySeconds(u, now), liveStudying: isAdminUserStudying(u) }));

    // TOP 3는 정식 회원만 순위 집계 (게스트 제외)
    const rankedOnly = [...allWithLive]
      .filter((u) => !u.isGuest)
      .sort((a, b) => b.liveSec - a.liveSec || (b.liveStudying ? 1 : 0) - (a.liveStudying ? 1 : 0));

    const medals = ['🥇', '🥈', '🥉'];
    const top3 = rankedOnly.slice(0, 3);
    lastAdminTop3Key = top3.map((u) => u.userId).join(',');

    el.adminTop3Grid.innerHTML = top3.length
      ? top3
          .map((u, idx) => {
            const stTxt = u.liveStudying
              ? '🔥 공부 중'
              : u.status === 'break' ? '☕ 휴식' : u.isOnline ? '🟢 대기' : '⚫ 오프라인';
            return `
              <div class="admin-podium-card rank-${idx + 1}" data-status="${u.liveStudying ? 'studying' : escapeHtml(u.status)}" data-view-user="${escapeHtml(u.userId)}">
                <div class="admin-podium-top">
                  <span>${medals[idx]} ${escapeHtml(u.avatar)} ${escapeHtml(u.name)}</span>
                  <span class="mini-tag">${escapeHtml(u.category)}</span>
                </div>
                <div class="admin-podium-timer" data-admin-live-timer="${escapeHtml(u.userId)}">${formatHMS(u.liveSec)}</div>
                <div class="admin-podium-meta">${stTxt} · ${escapeHtml(u.subjectName || '자율 학습')}</div>
              </div>`;
          })
          .join('')
      : '<div class="empty-state">순위 집계 대상 정식 회원이 없습니다.</div>';

    const studyingNow = [...allWithLive]
      .filter((u) => u.liveStudying)
      .sort((a, b) => (a.isGuest ? 1 : 0) - (b.isGuest ? 1 : 0) || b.liveSec - a.liveSec);
    if (el.adminStudyingNowBadge) {
      el.adminStudyingNowBadge.textContent = `🔥 ${studyingNow.length}명 공부 중`;
    }
    el.adminStudyingNowList.innerHTML = studyingNow.length
      ? studyingNow
          .map((u) => {
            const dev = u.lastVisit?.device || u.acquisition?.device || '-';
            const ch = u.acquisition?.channel || '직접 접속';
            return `
              <div class="admin-studying-card" data-view-user="${escapeHtml(u.userId)}">
                <div class="admin-studying-left">
                  <div class="user-avatar-sm">${escapeHtml(u.avatar)}</div>
                  <div class="admin-studying-info">
                    <strong>${escapeHtml(u.name)} ${u.isGuest ? '<span class="guest-badge-pill">👤 게스트</span>' : ''} <span style="color:var(--text-muted);font-weight:500;">(@${escapeHtml(u.username)})</span></strong>
                    <small>${escapeHtml(u.subjectName || '자율 학습')} · 🔥 공부 중</small>
                    <small>${escapeHtml(ch)} · ${escapeHtml(dev)}</small>
                  </div>
                </div>
                <div class="admin-studying-timer" data-admin-live-timer="${escapeHtml(u.userId)}">${formatHMS(u.liveSec)}</div>
              </div>`;
          })
          .join('')
      : '<div class="empty-state">현재 공부 중인 사용자가 없습니다.</div>';
  }

  function renderOverview() {
    if (!overviewData) return;
    const { kpis, usageSummary, channelStats, activityLogs } = overviewData;
    const now = adminNow();
    const liveTotalToday = (overviewData.users || []).reduce((sum, u) => sum + getLiveUserTodaySeconds(u, now), 0);

    el.overviewKpiGrid.innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">전체 사용자 (정식 / 게스트)</div>
        <div class="kpi-value">${kpis.totalUsers}명</div>
        <div class="kpi-sub">회원 ${kpis.registeredUsers} · 게스트 ${kpis.guestUsers} · 24h 신규 +${kpis.newSignups24h}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">실시간 접속 · 공부 중</div>
        <div class="kpi-value mint">${kpis.onlineUsers}명 온라인</div>
        <div class="kpi-sub">🔥 지금 공부 중 ${kpis.studyingUsers}명</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">누적 유입(페이지 방문)</div>
        <div class="kpi-value">${kpis.totalVisits}회</div>
        <div class="kpi-sub">개설 스터디룸 ${kpis.totalRooms}개</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">오늘 전체 공부 시간</div>
        <div class="kpi-value neon" id="adminKpiTotalToday">${formatHMS(liveTotalToday || kpis.totalTodaySeconds)}</div>
        <div class="kpi-sub">전체 유저 오늘 순공 합산</div>
      </div>
    `;

    renderAdminLiveBoard(now);

    el.overallGradePill.className = `grade-pill grade-${usageSummary.overallGrade}`;
    el.overallGradePill.textContent = usageSummary.overallGrade;
    el.overallScoreValue.textContent = `${usageSummary.avgScore} / 100점`;
    el.overallScoreLabel.textContent = usageSummary.overallLabel;

    const grades = ['S', 'A', 'B', 'C', 'D'];
    el.tierDistRow.innerHTML = grades
      .map(
        (g) => `
      <div class="tier-chip">
        <span class="grade-pill grade-${g}" style="height:22px;font-size:11px;">${g}</span>
        <strong>${usageSummary.tierDistribution[g] || 0}명</strong>
      </div>`
      )
      .join('');

    el.featureAdoptionList.innerHTML = (usageSummary.featureAdoption || [])
      .map(
        (f) => `
      <div class="bar-row">
        <div class="bar-row-top">
          <span>${escapeHtml(f.label)}</span>
          <strong>${f.count}명 (${f.rate}%)</strong>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${f.rate}%"></div></div>
      </div>`
      )
      .join('');

    el.usageInsightList.innerHTML = (usageSummary.insights || [])
      .map((msg) => `<li>${escapeHtml(msg)}</li>`)
      .join('');

    const topChannels = (channelStats || []).slice(0, 5);
    const maxChanVal = Math.max(1, ...topChannels.map((c) => c.signups + c.guests + c.visits));
    el.overviewChannelList.innerHTML = topChannels.length
      ? topChannels
          .map((c) => {
            const total = c.signups + c.guests;
            const pct = Math.min(100, Math.round(((total + c.visits) / maxChanVal) * 100));
            return `
            <div class="bar-row">
              <div class="bar-row-top">
                <span>${escapeHtml(c.channel)}</span>
                <strong>가입 ${c.signups} · 방문 ${c.visits} · 평균 ${c.avgScore}점</strong>
              </div>
              <div class="bar-track"><div class="bar-fill mint" style="width:${pct}%"></div></div>
            </div>`;
          })
          .join('')
      : '<div class="empty-state">수집된 유입 경로 데이터가 없습니다.</div>';

    renderActivityItems(el.overviewActivityFeed, (activityLogs || []).slice(0, 8));

    if (el.adminHealthUrlInput) {
      el.adminHealthUrlInput.value = `${window.location.origin}/api/health`;
    }
    if (el.adminSystemBadges && overviewData.systemInfo) {
      const si = overviewData.systemInfo;
      el.adminSystemBadges.innerHTML = [
        `<span class="mini-tag ok">${escapeHtml(si.storage || 'sqlite')}</span>`,
        si.tursoSchema ? `<span class="mini-tag channel">${escapeHtml(si.tursoSchema)}</span>` : '',
        `<span class="mini-tag">초기화 0${si.resetHourKst || 4}:00 KST</span>`,
      ].join('');
    }
    if (el.adminKeySecurityWarn && overviewData.systemInfo) {
      el.adminKeySecurityWarn.classList.toggle('hidden', !overviewData.systemInfo.usingDefaultAdminKey);
    }
  }

  function classifyActivityCategory(type) {
    if (['register', 'login', 'guest'].includes(type)) return 'auth';
    if (type === 'visit') return 'visit';
    if (type.startsWith('study_')) return 'study';
    return 'room';
  }

  function getActivityBadgeLabel(type) {
    const map = {
      register: '회원가입',
      login: '로그인',
      guest: '게스트',
      visit: '방문',
      study_start: '공부시작',
      study_break: '휴식',
      study_pause: '일시정지',
      study_finish: '세션완료',
      room_create: '방생성',
      room_join: '방입장',
      room_leave: '방퇴장',
      room_delete: '방삭제',
      room_chat: '채팅',
      room_sprint: '스프린트',
      cheer: '응원',
    };
    return map[type] || type;
  }

  function renderActivityItems(container, logs) {
    if (!logs || logs.length === 0) {
      container.innerHTML = '<div class="empty-state">기록된 활동 로그가 아직 없습니다.</div>';
      return;
    }
    container.innerHTML = logs
      .map((item) => {
        const cat = classifyActivityCategory(item.type);
        const badgeCls = cat === 'auth' ? 'register' : cat;
        return `
        <div class="activity-item">
          <div class="activity-item-main">
            <span class="activity-type-badge ${badgeCls}">${escapeHtml(getActivityBadgeLabel(item.type))}</span>
            <div>
              <strong>${escapeHtml(item.avatar || '⚡')} ${escapeHtml(item.userName || '방문자')}</strong>
              ${item.username ? `<span style="color:var(--text-muted)">(@${escapeHtml(item.username)})</span>` : ''}
              <div style="color:#d4d4d8;margin-top:2px;">${escapeHtml(item.detail)}</div>
            </div>
          </div>
          <span class="activity-time" title="${formatDateTime(item.createdAt)}">${formatRelative(item.createdAt)}</span>
        </div>`;
      })
      .join('');
  }

  function renderUsersTable() {
    if (!overviewData) return;
    const q = el.userSearchInput.value.trim().toLowerCase();
    const statusFilter = el.userStatusFilter.value;
    const gradeFilter = el.userGradeFilter.value;
    const sortBy = el.userSortSelect.value;
    const now = adminNow();

    let list = (overviewData.users || []).filter((u) => {
      if (statusFilter === 'online' && !(u.isOnline || isAdminUserStudying(u))) return false;
      if (statusFilter === 'studying' && !isAdminUserStudying(u)) return false;
      if (statusFilter === 'registered' && u.isGuest) return false;
      if (statusFilter === 'guest' && !u.isGuest) return false;
      if (statusFilter === 'atrisk' && !['C', 'D'].includes(u.usage.grade)) return false;
      if (gradeFilter !== 'all' && u.usage.grade !== gradeFilter) return false;

      if (q) {
        const hay = [
          u.name,
          u.username,
          u.category,
          u.acquisition?.channel,
          u.acquisition?.utmSource,
          u.acquisition?.ref,
          u.usage?.diagnosis,
          ...(u.usage?.tags || []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (sortBy === 'score') return b.usage.score - a.usage.score || b.usage.totalStudySeconds - a.usage.totalStudySeconds;
      if (sortBy === 'today') return getLiveUserTodaySeconds(b, now) - getLiveUserTodaySeconds(a, now);
      if (sortBy === 'total') return b.usage.totalStudySeconds - a.usage.totalStudySeconds;
      if (sortBy === 'signup') return b.createdAt - a.createdAt;
      return b.usage.lastActiveAt - a.usage.lastActiveAt;
    });

    el.userTableMeta.textContent = `표시 중 ${list.length}명 / 전체 ${overviewData.users.length}명`;

    if (list.length === 0) {
      el.usersTableBody.innerHTML = '<tr><td colspan="6" class="empty-state">조건에 맞는 사용자가 없습니다.</td></tr>';
      return;
    }

    el.usersTableBody.innerHTML = list
      .map((u) => {
        const studying = isAdminUserStudying(u);
        const dotCls = studying ? 'studying' : !u.isOnline ? 'offline' : 'online';
        const statusText = studying
          ? '🔥 공부 중'
          : !u.isOnline ? '오프라인' : u.status === 'break' ? '☕ 휴식' : '🟢 대기';
        const todayLive = getLiveUserTodaySeconds(u, now);
        const ch = u.acquisition?.channel || '직접 접속 (Direct)';
        const accType = u.lastVisit?.accessType || u.acquisition?.accessType || '-';
        const dev = u.lastVisit?.device || u.acquisition?.device || '-';
        const browser = u.lastVisit?.browser || u.acquisition?.browser || '-';
        const b = u.usage.breakdown;

        return `
        <tr>
          <td>
            <div class="user-cell">
              <div class="user-avatar-sm">${escapeHtml(u.avatar)}</div>
              <div>
                <strong>${escapeHtml(u.name)}</strong>
                ${u.isAdmin ? '<span class="mini-tag channel">ADMIN</span>' : ''}
                ${u.isGuest ? '<span class="guest-badge-pill">👤 게스트 · 순위 제외</span>' : ''}
                <div style="font-size:11.5px;color:var(--text-muted);">@${escapeHtml(u.username)} · ${escapeHtml(u.category)}</div>
                <div style="font-size:11.5px;margin-top:2px;"><span class="status-dot ${dotCls}"></span>${statusText}</div>
              </div>
            </div>
          </td>
          <td>
            <div class="tag-row" style="margin-top:0;">
              <span class="mini-tag channel">${escapeHtml(ch)}</span>
              <span class="mini-tag">${escapeHtml(accType)}</span>
            </div>
            <div style="font-size:11.5px;color:var(--text-muted);margin-top:4px;">${escapeHtml(dev)} · ${escapeHtml(browser)} · ${escapeHtml(u.lastVisit?.ipMasked || '-')}</div>
          </td>
          <td>
            <div>가입: ${formatDateTime(u.createdAt)}</div>
            <div style="font-size:11.5px;color:var(--text-muted);">최근: ${formatRelative(u.usage.lastActiveAt)} · 로그인 ${u.metrics?.loginCount || 1}회</div>
          </td>
          <td>
            <strong style="font-variant-numeric:tabular-nums;" data-admin-user-timer="${escapeHtml(u.userId)}">${formatHMS(todayLive)}</strong>
            <div style="font-size:11.5px;color:var(--text-muted);">누적: ${formatDurationKo(u.usage.totalStudySeconds)} (${u.usage.activeDays}일)</div>
          </td>
          <td class="score-cell">
            <div class="score-head">
              <span class="grade-pill grade-${u.usage.grade}">${u.usage.grade}</span>
              <strong>${u.usage.score}점</strong>
              <span style="font-size:11px;color:var(--text-muted);">${escapeHtml(u.usage.tierLabel)}</span>
            </div>
            <div class="axis-mini-grid">
              <span>학습 ${b.study}/35</span>
              <span>지속 ${b.retention}/25</span>
              <span>기능 ${b.feature}/25</span>
              <span>실시간 ${b.live}/15</span>
            </div>
          </td>
          <td>
            <div class="tag-row" style="margin-top:0;margin-bottom:6px;">
              ${(u.usage.tags || [])
                .map((t) => `<span class="mini-tag ${t.includes('위험') || t.includes('미실행') || t.includes('미접속') ? 'warn' : 'ok'}">${escapeHtml(t)}</span>`)
                .join('')}
            </div>
            <button type="button" class="btn-ghost-sm" data-view-user="${escapeHtml(u.userId)}">상세 분석 →</button>
          </td>
        </tr>`;
      })
      .join('');
  }

  function renderAcquisition() {
    if (!overviewData) return;
    const { channelStats, deviceStats, recentVisits } = overviewData;

    el.channelStatsBody.innerHTML = channelStats.length
      ? channelStats
          .map(
            (c) => `
          <tr>
            <td><strong>${escapeHtml(c.channel)}</strong></td>
            <td>${c.visits}회</td>
            <td>${c.signups}명</td>
            <td>${c.guests}명</td>
            <td><strong>${c.conversionRate}%</strong></td>
            <td><span class="mini-tag channel">${c.avgScore}점</span></td>
            <td>${formatDurationKo(c.avgStudySeconds)}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="7" class="empty-state">유입 채널 데이터가 없습니다.</td></tr>';

    const renderMapBars = (container, mapObj) => {
      const entries = Object.entries(mapObj || {}).sort((a, b) => b[1] - a[1]);
      const total = Math.max(1, entries.reduce((sum, [, v]) => sum + v, 0));
      container.innerHTML = entries.length
        ? entries
            .map(([k, v]) => {
              const pct = Math.round((v / total) * 100);
              return `
              <div class="bar-row">
                <div class="bar-row-top"><span>${escapeHtml(k)}</span><strong>${v}명 (${pct}%)</strong></div>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              </div>`;
            })
            .join('')
        : '<div class="empty-state">데이터 없음</div>';
    };

    renderMapBars(el.deviceBreakdownList, deviceStats.devices);
    renderMapBars(el.accessTypeBreakdownList, deviceStats.accessTypes);

    el.recentVisitsBody.innerHTML = recentVisits.length
      ? recentVisits
          .map((v) => {
            const utmParts = [v.utmSource && `utm=${v.utmSource}`, v.ref && `ref=${v.ref}`, v.utmCampaign && `camp=${v.utmCampaign}`]
              .filter(Boolean)
              .join(' · ');
            return `
            <tr>
              <td>${formatDateTime(v.createdAt)}</td>
              <td><span class="mini-tag channel">${escapeHtml(v.channel)}</span></td>
              <td><div>${escapeHtml(v.accessType)}</div><div style="font-size:11px;color:var(--text-muted);">${escapeHtml(v.host || '-')}</div></td>
              <td><div>${escapeHtml(v.refHost || '직접 입력')}</div><div style="font-size:11px;color:var(--text-muted);">${escapeHtml(utmParts || v.landingPath || '/')}</div></td>
              <td>${escapeHtml(v.device)} / ${escapeHtml(v.os)} / ${escapeHtml(v.browser)} <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(v.ipMasked || '-')}</div></td>
              <td>${v.username ? `<span class="mini-tag ok">@${escapeHtml(v.username)}</span>` : '<span class="mini-tag">미가입 방문</span>'}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="6" class="empty-state">방문 로그가 아직 없습니다.</td></tr>';
  }

  function renderFullActivity() {
    if (!overviewData) return;
    const logs = (overviewData.activityLogs || []).filter((item) => {
      if (activityFilter === 'all') return true;
      return classifyActivityCategory(item.type) === activityFilter;
    });
    renderActivityItems(el.fullActivityFeed, logs);
  }

  function renderRooms() {
    if (!overviewData) return;
    const rooms = overviewData.rooms || [];
    el.roomsTableMeta.textContent = `총 ${rooms.length}개 스터디룸`;

    el.roomsTableBody.innerHTML = rooms.length
      ? rooms
          .map(
            (r) => `
          <tr>
            <td><strong>${escapeHtml(r.name)}</strong><div style="font-size:11.5px;color:var(--text-muted);">코드: ${escapeHtml(r.roomId)}</div></td>
            <td>${escapeHtml(r.category)} ${r.hasPassword ? '<span class="mini-tag warn">🔒 비번방</span>' : '<span class="mini-tag ok">공개방</span>'}</td>
            <td>${escapeHtml(r.ownerName)} <span style="color:var(--text-muted);">(@${escapeHtml(r.ownerUsername)})</span></td>
            <td>${r.memberCount}/${r.maxMembers}명 · 온라인 ${r.onlineCount} · 공부 ${r.studyingCount}</td>
            <td>${r.sprintActive ? '<span class="mini-tag channel">🔥 진행 중</span>' : '<span class="mini-tag">없음</span>'}</td>
            <td>
              <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:4px;">${formatDateTime(r.createdAt)}</div>
              <button type="button" class="btn-ghost-sm btn-danger-outline" data-admin-delete-room="${escapeHtml(r.roomId)}">삭제</button>
            </td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="6" class="empty-state">개설된 스터디룸이 없습니다.</td></tr>';
  }

  function renderAll() {
    renderOverview();
    renderUsersTable();
    renderAcquisition();
    renderFullActivity();
    renderRooms();
  }

  /* =========================================================
   * 사용자 상세 모달
   * ========================================================= */
  async function openUserDetailModal(userId) {
    try {
      const res = await adminApi(`/api/admin/user?userId=${encodeURIComponent(userId)}`);
      const u = res.user;
      const acq = u.acquisition || {};
      const last = u.lastVisit || acq;
      const b = u.usage.breakdown;

      el.detailUserHeader.innerHTML = `
        <div class="user-avatar-sm" style="width:44px;height:44px;font-size:22px;">${escapeHtml(u.avatar)}</div>
        <div>
          <h2 style="margin:0;display:flex;align-items:center;gap:8px;">
            ${escapeHtml(u.name)}
            ${u.isGuest ? '<span class="guest-badge-pill">👤 게스트</span>' : ''}
            <span class="grade-pill grade-${u.usage.grade}">${u.usage.grade} · ${u.usage.score}점</span>
          </h2>
          <div style="font-size:12.5px;color:var(--text-muted);">@${escapeHtml(u.username)} · ${escapeHtml(u.category)} · ${u.status === 'studying' ? '🔥 공부 중' : u.isOnline ? '🟢 온라인' : '⚫ 오프라인'}</div>
        </div>
      `;

      el.userDetailBody.innerHTML = `
        <div class="detail-grid">
          <div class="detail-box">
            <h3>🧭 유입 경로 &amp; 접속 환경 (First-Touch &amp; Recent)</h3>
            <div class="kv-list">
              <div class="kv-row"><span>첫 유입 채널</span><strong>${escapeHtml(acq.channel || '직접 접속')}</strong></div>
              <div class="kv-row"><span>접속 방식 / Host</span><strong>${escapeHtml(acq.accessType || '-')} (${escapeHtml(acq.host || '-')})</strong></div>
              <div class="kv-row"><span>Referrer / Ref</span><strong>${escapeHtml(acq.refHost || acq.ref || acq.utmSource || '없음')}</strong></div>
              <div class="kv-row"><span>초기 랜딩 URL</span><strong>${escapeHtml(acq.landingPath || '/')}</strong></div>
              <div class="kv-row"><span>최근 기기 / OS / 브라우저</span><strong>${escapeHtml(last.device || '-')} / ${escapeHtml(last.os || '-')} / ${escapeHtml(last.browser || '-')}</strong></div>
              <div class="kv-row"><span>IP (마스킹)</span><strong>${escapeHtml(last.ipMasked || '-')}</strong></div>
              <div class="kv-row"><span>가입 일시</span><strong>${formatDateTime(u.createdAt)}</strong></div>
              <div class="kv-row"><span>로그인 횟수 / 동기화</span><strong>${u.metrics?.loginCount || 1}회 / ${u.metrics?.stateSyncCount || 0}회</strong></div>
            </div>
          </div>

          <div class="detail-box">
            <h3>⭐ 사용도 평가 (${u.usage.score}/100 · ${escapeHtml(u.usage.tierLabel)})</h3>
            <div class="mini-bars-list">
              <div class="bar-row"><div class="bar-row-top"><span>학습 몰입도</span><strong>${b.study} / 35</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((b.study / 35) * 100)}%"></div></div></div>
              <div class="bar-row"><div class="bar-row-top"><span>지속성 &amp; 리텐션</span><strong>${b.retention} / 25</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((b.retention / 25) * 100)}%"></div></div></div>
              <div class="bar-row"><div class="bar-row-top"><span>기능 활용도 (${u.usage.usedFeaturesCount}/8)</span><strong>${b.feature} / 25</strong></div><div class="bar-track"><div class="bar-fill mint" style="width:${Math.round((b.feature / 25) * 100)}%"></div></div></div>
              <div class="bar-row"><div class="bar-row-top"><span>실시간 활동성</span><strong>${b.live} / 15</strong></div><div class="bar-track"><div class="bar-fill mint" style="width:${Math.round((b.live / 15) * 100)}%"></div></div></div>
            </div>
            <p style="font-size:12.5px;margin:10px 0 6px;color:#e4e4e7;">💡 ${escapeHtml(u.usage.diagnosis)}</p>
            <div class="feature-badge-grid">
              ${(u.usage.features || [])
                .map((f) => `<div class="feature-badge ${f.used ? 'used' : ''}">${f.used ? '✓' : '·'} ${escapeHtml(f.label)}</div>`)
                .join('')}
            </div>
          </div>
        </div>

        <div class="detail-grid" style="margin-top:14px;">
          <div class="detail-box">
            <h3>📚 학습 과목 &amp; 참여 방</h3>
            <div class="kv-list">
              <div class="kv-row"><span>오늘 순공 / 목표</span><strong>${formatHMS(u.usage.todaySeconds)} / ${formatDurationKo(u.dailyGoalSeconds)}</strong></div>
              <div class="kv-row"><span>누적 공부 / 활동일</span><strong>${formatDurationKo(u.usage.totalStudySeconds)} / ${u.usage.activeDays}일</strong></div>
              <div class="kv-row"><span>할 일 완료</span><strong>${u.usage.completedTodos} / ${u.usage.totalTodos}개</strong></div>
              <div class="kv-row"><span>참여 스터디룸</span><strong>${u.rooms.length ? u.rooms.map((r) => escapeHtml(r.name)).join(', ') : '없음'}</strong></div>
            </div>
            <div class="tag-row" style="margin-top:10px;">
              ${(u.subjects || []).map((s) => `<span class="mini-tag">${escapeHtml(s.emoji)} ${escapeHtml(s.name)} (${formatDurationKo(s.seconds)})</span>`).join('')}
            </div>
          </div>

          <div class="detail-box">
            <h3>⚡ 개인 최근 활동 타임라인</h3>
            <div class="activity-feed compact" style="max-height:220px;">
              ${
                (u.logs || []).length
                  ? u.logs
                      .map(
                        (l) => `
                  <div class="activity-item" style="padding:7px 10px;">
                    <div><strong>${escapeHtml(getActivityBadgeLabel(l.type))}</strong> · ${escapeHtml(l.detail)}</div>
                    <span class="activity-time">${formatDateTime(l.createdAt)}</span>
                  </div>`
                      )
                      .join('')
                  : '<div class="empty-state">기록된 활동 로그가 없습니다.</div>'
              }
            </div>
            ${
              !u.isGuest
                ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.08);">
                    <div style="font-size:12px;font-weight:700;margin-bottom:6px;">🔑 임시 비밀번호 재설정 (기존 세션 자동 로그아웃)</div>
                    <div style="display:flex;gap:8px;">
                      <input type="text" id="adminResetPwInput" class="search-input" style="min-width:0;flex:1;padding:6px 10px;font-size:12px;" placeholder="새 임시 비밀번호 (4자 이상)" minlength="4" maxlength="64" />
                      <button type="button" class="btn-neon-sm" id="adminResetPwBtn">비밀번호 변경</button>
                    </div>
                  </div>`
                : ''
            }
          </div>
        </div>
      `;

      const resetBtn = document.getElementById('adminResetPwBtn');
      const resetInput = document.getElementById('adminResetPwInput');
      if (resetBtn && resetInput) {
        resetBtn.addEventListener('click', async () => {
          const nextPw = resetInput.value.trim();
          if (nextPw.length < 4) {
            showToast('임시 비밀번호는 4자 이상 입력해 주세요.');
            return;
          }
          try {
            await adminApi('/api/admin/users/reset-password', {
              method: 'POST',
              body: JSON.stringify({ userId: u.userId, newPassword: nextPw }),
            });
            resetInput.value = '';
            showToast(`🔑 @${u.username} 비밀번호가 재설정되었습니다.`);
          } catch (err) {
            showToast(err.message);
          }
        });
      }

      el.userDetailModal.showModal();
    } catch (err) {
      showToast(err.message);
    }
  }

  /* =========================================================
   * 추적 공유 링크 생성기 & CSV 내보내기
   * ========================================================= */
  function updateGeneratedShareUrl() {
    const sel = el.shareChannelSelect.value;
    const isCustom = sel === 'custom';
    el.shareCustomField.classList.toggle('hidden', !isCustom);
    const source = isCustom ? (el.shareCustomSource.value.trim() || 'share') : sel;
    const url = new URL(window.location.origin + '/');
    url.searchParams.set('ref', source);
    url.searchParams.set('utm_source', source);
    url.searchParams.set('utm_medium', 'share');
    const camp = el.shareCampaignInput.value.trim();
    if (camp) url.searchParams.set('utm_campaign', camp);
    const joinRoom = el.shareJoinRoomInput.value.trim().toUpperCase();
    if (joinRoom) url.searchParams.set('join', joinRoom);
    el.generatedShareUrl.value = url.toString();
  }

  function exportUsersCsv() {
    if (!overviewData || !overviewData.users.length) {
      showToast('내보낼 사용자 데이터가 없습니다.');
      return;
    }
    const header = ['아이디', '닉네임', '카테고리', '유형', '상태', '유입채널', '접속방식', '기기', '오늘공부(초)', '누적공부(초)', '사용도점수', '등급', '진단'];
    const rows = overviewData.users.map((u) => [
      u.username,
      u.name,
      u.category,
      u.isGuest ? '게스트' : '정식회원',
      u.isOnline ? u.status : 'offline',
      u.acquisition?.channel || '',
      u.lastVisit?.accessType || '',
      u.lastVisit?.device || '',
      u.usage.todaySeconds,
      u.usage.totalStudySeconds,
      u.usage.score,
      u.usage.grade,
      u.usage.diagnosis,
    ]);
    const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `studymate-users-eval-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    showToast('📥 사용자·사용도 평가 CSV를 다운로드했습니다.');
  }

  /* =========================================================
   * 데이터 로드 & 실시간 SSE
   * ========================================================= */
  async function loadOverview() {
    const res = await adminApi('/api/admin/overview');
    overviewData = res;
    updateAdminClockOffset(res.serverTime);
    el.sessionTag.textContent = `관리자: ${res.adminName || 'Admin'}`;
    renderAll();
  }

  function scheduleSseRefresh() {
    if (sseRefreshTimer) return;
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      loadOverview().catch(() => {});
    }, 600);
  }

  function connectAdminSse() {
    if (adminEventSource) {
      adminEventSource.close();
      adminEventSource = null;
    }
    adminEventSource = new EventSource(`/api/admin/events?token=${encodeURIComponent(adminToken)}`);
    adminEventSource.addEventListener('admin-snapshot', (e) => {
      try {
        const data = JSON.parse(e.data);
        updateAdminClockOffset(data.serverTime);
      } catch (_) {}
      el.liveStatus.textContent = '● LIVE 실시간 감시 중';
      el.liveStatus.classList.remove('offline');
      if (overviewData) scheduleSseRefresh();
    });
    adminEventSource.addEventListener('admin-activity', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (overviewData && data.activity) {
          overviewData.activityLogs.unshift(data.activity);
          if (overviewData.activityLogs.length > 150) overviewData.activityLogs.pop();
          renderActivityItems(el.overviewActivityFeed, overviewData.activityLogs.slice(0, 8));
          renderFullActivity();
        }
      } catch (_) {}
      scheduleSseRefresh();
    });
    adminEventSource.addEventListener('admin-presence', () => {
      scheduleSseRefresh();
    });
    adminEventSource.onerror = () => {
      el.liveStatus.textContent = '● 재연결 중';
      el.liveStatus.classList.add('offline');
    };
  }

  async function bootAdmin() {
    await loadOverview();
    el.loginScreen.classList.add('hidden');
    el.shell.classList.remove('hidden');
    connectAdminSse();
  }

  function logoutAdmin() {
    if (adminEventSource) {
      adminEventSource.close();
      adminEventSource = null;
    }
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    adminToken = '';
    overviewData = null;
    el.shell.classList.add('hidden');
    el.loginScreen.classList.remove('hidden');
  }

  /* =========================================================
   * 이벤트 바인딩 & 초기화
   * ========================================================= */
  function bindEvents() {
    el.authTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.adminAuthTab;
        el.authTabs.forEach((t) => t.classList.toggle('active', t === tab));
        el.accountForm.classList.toggle('hidden', target !== 'account');
        el.keyForm.classList.toggle('hidden', target !== 'key');
        clearAuthError();
      });
    });

    document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inp = document.getElementById(btn.dataset.togglePw);
        if (!inp) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.textContent = show ? '숨김' : '보기';
      });
    });

    el.accountForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearAuthError();
      try {
        const res = await adminApi('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({
            username: el.adminUsername.value.trim(),
            password: el.adminPassword.value,
          }),
        });
        adminToken = res.token;
        localStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
        await bootAdmin();
      } catch (err) {
        showAuthError(err.message);
      }
    });

    el.keyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearAuthError();
      try {
        const res = await adminApi('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({ adminKey: el.adminKeyInput.value.trim() }),
        });
        adminToken = res.token;
        localStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
        await bootAdmin();
      } catch (err) {
        showAuthError(err.message);
      }
    });

    el.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.adminTab));
    });

    document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab));
    });

    el.refreshBtn.addEventListener('click', async () => {
      try {
        await loadOverview();
        showToast('🔄 최신 데이터를 불러왔습니다.');
      } catch (err) {
        showToast(err.message);
      }
    });

    el.exportCsvBtn.addEventListener('click', exportUsersCsv);
    el.logoutBtn.addEventListener('click', logoutAdmin);

    [el.userSearchInput, el.userStatusFilter, el.userGradeFilter, el.userSortSelect].forEach((node) => {
      node.addEventListener(node.tagName === 'INPUT' ? 'input' : 'change', renderUsersTable);
    });

    el.activityFilterChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        activityFilter = chip.dataset.actFilter;
        el.activityFilterChips.forEach((c) => c.classList.toggle('active', c === chip));
        renderFullActivity();
      });
    });

    document.addEventListener('click', async (e) => {
      const userBtn = e.target.closest('[data-view-user]');
      if (userBtn) {
        openUserDetailModal(userBtn.dataset.viewUser);
        return;
      }
      const delRoomBtn = e.target.closest('[data-admin-delete-room]');
      if (delRoomBtn) {
        const roomId = delRoomBtn.dataset.adminDeleteRoom;
        try {
          await adminApi('/api/admin/rooms/delete', {
            method: 'POST',
            body: JSON.stringify({ roomId }),
          });
          showToast(`🗑️ 스터디방 [${roomId}] 삭제 완료`);
          await loadOverview();
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlg = document.getElementById(btn.dataset.closeModal);
        if (dlg && dlg.open) dlg.close();
      });
    });

    document.querySelectorAll('dialog.admin-modal').forEach((dlg) => {
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) dlg.close();
      });
    });

    const openShareModal = () => {
      updateGeneratedShareUrl();
      el.shareLinkModal.showModal();
    };
    el.openShareLinkBtn.addEventListener('click', openShareModal);
    if (el.openShareLinkBtn2) el.openShareLinkBtn2.addEventListener('click', openShareModal);
    [el.shareChannelSelect, el.shareCustomSource, el.shareCampaignInput, el.shareJoinRoomInput].forEach((inp) => {
      inp.addEventListener(inp.tagName === 'SELECT' ? 'change' : 'input', updateGeneratedShareUrl);
    });
    el.copyGeneratedUrlBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(el.generatedShareUrl.value).catch(() => {});
      showToast('📋 유입 추적 링크가 복사되었습니다!');
    });
    if (el.adminHealthCopyUrlBtn && el.adminHealthUrlInput) {
      el.adminHealthCopyUrlBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(el.adminHealthUrlInput.value).catch(() => {});
        showToast('📋 Keep-Alive(/api/health) URL이 복사되었습니다!');
      });
    }
  }

  function startClockAndLiveTimers() {
    setInterval(() => {
      const now = adminNow();
      const d = new Date(now);
      el.clock.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
      if (!overviewData) return;

      let totalToday = 0;
      const withLive = overviewData.users.map((u) => {
        const liveSec = getLiveUserTodaySeconds(u, now);
        totalToday += liveSec;
        return { u, liveSec };
      });

      const totalKpiEl = document.getElementById('adminKpiTotalToday');
      if (totalKpiEl) totalKpiEl.textContent = formatHMS(totalToday);

      const nextTop3Key = [...withLive]
        .filter((item) => !item.u.isGuest)
        .sort((a, b) => b.liveSec - a.liveSec)
        .slice(0, 3)
        .map((item) => item.u.userId)
        .join(',');
      if (lastAdminTop3Key && nextTop3Key !== lastAdminTop3Key) {
        renderAdminLiveBoard(now);
      }

      for (const { u, liveSec } of withLive) {
        if (isAdminUserStudying(u)) {
          const escapedId = CSS.escape(u.userId);
          const formatted = formatHMS(liveSec);
          document.querySelectorAll(`[data-admin-live-timer="${escapedId}"], [data-admin-user-timer="${escapedId}"]`).forEach((cell) => {
            cell.textContent = formatted;
          });
        }
      }
    }, 1000);
  }

  async function init() {
    bindEvents();
    startClockAndLiveTimers();

    if (adminToken) {
      try {
        await bootAdmin();
        return;
      } catch (_) {
        adminToken = '';
      }
    }

    el.loginScreen.classList.remove('hidden');
    el.shell.classList.add('hidden');
  }

  init();
})();
