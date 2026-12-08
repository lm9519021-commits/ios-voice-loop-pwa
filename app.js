/**
 * app.js
 * 多条独立循环提醒控制器（零外部依赖，零 setInterval / setTimeout 定时触发播放）
 * 核心体验：
 * - 每条录音都是独立提醒卡片，自带独立名称、自由备注、独立分秒间隔、独立循环顺序、独立一键开关
 * - 可随时关闭其中一条、打开另一条，也支持同时打开多条不同时间的提醒并发锁屏循环
 * - 所有开关切换均严格在用户点击手势栈内同步解锁 <audio> + 强制 playback 媒体声道，绝不报 NotAllowedError
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    DISMISS_TIP: 'vlr_dismiss_install_tip'
  };

  // DOM 引用
  const loopPlayer = document.getElementById('loop-player');
  const previewPlayer = document.getElementById('preview-player');

  const pwaStatusText = document.getElementById('pwa-status-text');
  const installTip = document.getElementById('install-tip');
  const closeInstallTipBtn = document.getElementById('close-install-tip');

  const runStatusPill = document.getElementById('run-status-pill');
  const runStatusLabel = document.getElementById('run-status-label');
  const wavReadyTag = document.getElementById('wav-ready-tag');
  const heroSummaryText = document.getElementById('hero-summary-text');

  const cycleProgressBox = document.getElementById('cycle-progress-box');
  const cyclePhaseText = document.getElementById('cycle-phase-text');
  const cycleCountdownText = document.getElementById('cycle-countdown-text');
  const cycleProgressBar = document.getElementById('cycle-progress-bar');

  const btnRestoreEnabled = document.getElementById('btn-restore-enabled');
  const restoreBtnText = document.getElementById('restore-btn-text');
  const runningControls = document.getElementById('running-controls');
  const btnPauseResume = document.getElementById('btn-pause-resume');
  const pauseResumeIcon = document.getElementById('pause-resume-icon');
  const pauseResumeText = document.getElementById('pause-resume-text');
  const btnStopAll = document.getElementById('btn-stop-all');

  const btnRecordToggle = document.getElementById('btn-record-toggle');
  const recordBtnText = document.getElementById('record-btn-text');
  const recordTimerEl = document.getElementById('record-timer');

  const recordingCountEl = document.getElementById('recording-count');
  const reminderListEl = document.getElementById('reminder-list');

  // 编辑设置与备注弹窗 DOM
  const modalEdit = document.getElementById('modal-edit');
  const modalEditTitle = document.getElementById('modal-edit-title');
  const btnEditCloseX = document.getElementById('btn-edit-close-x');
  const editNameInput = document.getElementById('edit-name');
  const editNoteInput = document.getElementById('edit-note');
  const editIntervalPreview = document.getElementById('edit-interval-preview');
  const editMinutesInput = document.getElementById('edit-minutes');
  const editSecondsInput = document.getElementById('edit-seconds');
  const editPresetBtns = Array.from(modalEdit.querySelectorAll('.preset-btn'));
  const editStepBtns = Array.from(modalEdit.querySelectorAll('.step-btn'));
  const editOrderBtns = Array.from(modalEdit.querySelectorAll('.order-option'));
  const btnEditCancel = document.getElementById('btn-edit-cancel');
  const btnEditSave = document.getElementById('btn-edit-save');

  // 删除确认弹窗 DOM
  const modalDelete = document.getElementById('modal-delete');
  const modalDeleteDesc = document.getElementById('modal-delete-desc');
  const btnDeleteCancel = document.getElementById('btn-delete-cancel');
  const btnDeleteConfirm = document.getElementById('btn-delete-confirm');

  const toastContainer = document.getElementById('toast-container');

  // 应用状态
  const state = {
    recordings: [],

    // 播放引擎状态：'idle' | 'playing' | 'paused'
    runState: 'idle',
    isSynthesizing: false,
    isSwitchingSrc: false,

    // 录音状态
    recorder: new AudioEngine.SafariRecorder(),
    isRecording: false,
    recordRafId: 0,

    // 试听状态
    previewingId: null,
    previewBlobUrl: null,

    // 多条录音 16kHz 单声道 Float32 PCM 内存缓存 Map<id, { samples, duration }>
    decodedMap: new Map(),

    // 后台预合成 WAV 缓存：{ key, url, meta }
    preparedWav: {
      key: null,
      url: null,
      meta: null
    },
    mountedLoopBlobUrl: null,
    activeLoopMeta: null,
    synthJobSeq: 0,

    // 进度条帧动画 ID
    cycleRafId: 0,

    // 弹窗编辑态
    editingId: null,
    editDraftSeconds: 60,
    editDraftOrder: 'play-first',
    deletingId: null
  };

  /* ==================== 工具函数 ==================== */

  function clampInterval(sec) {
    if (!Number.isFinite(sec) || sec < 1) return 1;
    if (sec > 7200) return 7200;
    return Math.round(sec);
  }

  function formatMMSS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return String(m).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
  }

  function formatIntervalCN(totalSec) {
    const s = Math.max(1, Math.round(totalSec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m === 0) return `${rem}秒`;
    if (rem === 0) return `${m}分00秒`;
    return `${m}分${String(rem).padStart(2, '0')}秒`;
  }

  function formatIntervalCompact(totalSec) {
    const s = Math.max(1, Math.round(totalSec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m === 0) return `${rem}秒`;
    if (rem === 0) return `${m}分钟`;
    return `${m}分${rem}秒`;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = 'toast-item' + (isError ? ' toast-error' : '');
    el.textContent = message;
    el.addEventListener('animationend', () => el.remove());
    toastContainer.appendChild(el);
  }

  function getEnabledRecords() {
    return state.recordings.filter((r) => r.enabled);
  }

  function buildActiveSynthesisKey(enabledList) {
    if (!enabledList || enabledList.length === 0) return null;
    return enabledList
      .map((r) => `${r.id}:${r.intervalSeconds}:${r.orderMode}`)
      .join('|');
  }

  /* ==================== Blob URL 内存回收管理 ==================== */

  function safeRevokeBlobUrl(url) {
    if (url && typeof url === 'string' && url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    }
  }

  function clearPreviewPlayback() {
    if (!previewPlayer.paused) previewPlayer.pause();
    previewPlayer.removeAttribute('src');
    previewPlayer.load();
    if (state.previewBlobUrl) {
      safeRevokeBlobUrl(state.previewBlobUrl);
      state.previewBlobUrl = null;
    }
    if (state.previewingId !== null) {
      state.previewingId = null;
      renderReminderList();
    }
  }

  function mountBlobUrlToLoopPlayer(newBlobUrl, meta) {
    const prevMounted = state.mountedLoopBlobUrl;
    state.mountedLoopBlobUrl = newBlobUrl;
    state.activeLoopMeta = meta;

    if (loopPlayer.src !== newBlobUrl) {
      loopPlayer.src = newBlobUrl;
    }
    loopPlayer.loop = true;
    loopPlayer.muted = false;
    loopPlayer.volume = 1.0;

    if (prevMounted && prevMounted !== newBlobUrl && prevMounted !== state.preparedWav.url) {
      safeRevokeBlobUrl(prevMounted);
    }
  }

  function unmountLoopPlayerBlobUrl() {
    const prevMounted = state.mountedLoopBlobUrl;
    state.mountedLoopBlobUrl = null;
    state.activeLoopMeta = null;

    state.isSwitchingSrc = true;
    loopPlayer.pause();
    loopPlayer.removeAttribute('src');
    loopPlayer.load();
    state.isSwitchingSrc = false;

    if (prevMounted && prevMounted !== state.preparedWav.url) {
      safeRevokeBlobUrl(prevMounted);
    }
  }

  /* ==================== 16kHz PCM 缓存与单/多路 WAV 合成 ==================== */

  async function ensureDecoded16k(rec) {
    if (state.decodedMap.has(rec.id)) {
      return state.decodedMap.get(rec.id);
    }
    const decoded = await AudioEngine.decodeToMono16k(rec.audioBuffer);
    const entry = { samples: decoded.samples, duration: decoded.duration };
    state.decodedMap.set(rec.id, entry);
    return entry;
  }

  /**
   * 后台预解码所有录音，并针对当前已开启的提醒预合成 WAV（供一键启动秒播）
   */
  async function prewarmEnabledWav() {
    const enabled = getEnabledRecords();
    if (enabled.length === 0) {
      if (state.preparedWav.url && state.preparedWav.url !== state.mountedLoopBlobUrl) {
        safeRevokeBlobUrl(state.preparedWav.url);
      }
      state.preparedWav = { key: null, url: null, meta: null };
      renderHeroPanel();
      return null;
    }

    const key = buildActiveSynthesisKey(enabled);
    if (state.preparedWav.key === key && state.preparedWav.url) {
      renderHeroPanel();
      return state.preparedWav;
    }

    const jobSeq = ++state.synthJobSeq;
    state.isSynthesizing = true;
    renderHeroPanel();

    try {
      const items = [];
      for (const rec of enabled) {
        const dec = await ensureDecoded16k(rec);
        if (jobSeq !== state.synthJobSeq) return null;
        items.push({
          id: rec.id,
          name: rec.name,
          samples: dec.samples,
          intervalSeconds: rec.intervalSeconds,
          orderMode: rec.orderMode
        });
      }

      const wavRes = AudioEngine.buildMultiLoopWavBlob(items);
      if (jobSeq !== state.synthJobSeq) return null;

      const newUrl = URL.createObjectURL(wavRes.blob);
      const oldPreparedUrl = state.preparedWav.url;

      const newPrepared = {
        key,
        url: newUrl,
        meta: {
          enabledCount: enabled.length,
          enabledRecords: enabled.map((r) => ({
            id: r.id,
            name: r.name,
            intervalSeconds: r.intervalSeconds,
            orderMode: r.orderMode
          })),
          byteSize: wavRes.byteSize,
          totalDuration: wavRes.totalDuration,
          isMulti: wavRes.isMulti,
          isWindowCapped: wavRes.isWindowCapped,
          timeline: wavRes.timeline
        }
      };

      state.preparedWav = newPrepared;
      state.isSynthesizing = false;

      if (oldPreparedUrl && oldPreparedUrl !== newUrl && oldPreparedUrl !== state.mountedLoopBlobUrl) {
        safeRevokeBlobUrl(oldPreparedUrl);
      }

      renderHeroPanel();
      return newPrepared;
    } catch (err) {
      if (jobSeq === state.synthJobSeq) {
        state.isSynthesizing = false;
        renderHeroPanel();
        showToast(err.message || '音频合成失败，请重试', true);
      }
      return null;
    }
  }

  /* ==================== MediaSession 锁屏与灵动岛控制 ==================== */

  function syncMediaSessionMetadata() {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const enabled = getEnabledRecords();
    if (enabled.length === 0) return;

    let title;
    let artist;
    let album;

    if (enabled.length === 1) {
      const rec = enabled[0];
      title = rec.name;
      artist = `每 ${formatIntervalCN(rec.intervalSeconds)} 循环提醒`;
      album = rec.note ? rec.note.slice(0, 40) : (rec.orderMode === 'play-first' ? '立即播报首遍 · 离线运行' : '先等间隔播报 · 离线运行');
    } else {
      title = `${enabled.length} 条循环提醒运行中`;
      artist = enabled.map((r) => `${r.name}(${formatIntervalCompact(r.intervalSeconds)})`).join(' · ');
      album = '多条语音并发循环提醒 · 离线运行';
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork: [
          { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' }
        ]
      });
    } catch (_) {
      try {
        const fallbackIcon = AudioEngine.getGeneratedAppIconDataUrl(256);
        navigator.mediaSession.metadata = new MediaMetadata({
          title,
          artist,
          album,
          artwork: [{ src: fallbackIcon, sizes: '256x256', type: 'image/png' }]
        });
      } catch (_) {}
    }
  }

  function updateMediaSessionPlaybackState(playbackState) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playbackState;
    } catch (_) {}
  }

  function bindMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    const safeSet = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch (_) {}
    };
    safeSet('play', () => resumeAllActive());
    safeSet('pause', () => pauseAllActive());
    safeSet('stop', () => stopAllAndDisableSwitches());
    safeSet('previoustrack', null);
    safeSet('nexttrack', null);
    safeSet('seekbackward', null);
    safeSet('seekforward', null);
  }

  /* ==================== 核心播放与开关驱动（100% 用户手势同步解锁） ==================== */

  /**
   * 必须在用户 click 同步事件栈内调用：
   * 根据当前所有 enabled === true 的提醒记录，立即同步启动或无缝切换循环音频流！
   */
  function syncPlaybackFromUserGesture(autoStartIfEnabled = true) {
    const enabled = getEnabledRecords();

    // 若没有任何开启的提醒，直接彻底停止并释放音频流
    if (enabled.length === 0) {
      state.runState = 'idle';
      stopCycleProgressAnimation();
      unmountLoopPlayerBlobUrl();
      updateMediaSessionPlaybackState('none');
      renderHeroPanel();
      return;
    }

    if (!autoStartIfEnabled && state.runState === 'idle') {
      prewarmEnabledWav();
      return;
    }

    clearPreviewPlayback();
    AudioEngine.enforcePlaybackAudioSession();

    const neededKey = buildActiveSynthesisKey(enabled);

    // 路径 A：已提前预合成匹配当前开启集合的 WAV，纯同步秒响！
    if (state.preparedWav.key === neededKey && state.preparedWav.url) {
      state.isSwitchingSrc = true;
      mountBlobUrlToLoopPlayer(state.preparedWav.url, state.preparedWav.meta);
      loopPlayer.currentTime = 0;
      state.runState = 'playing';
      syncMediaSessionMetadata();
      updateMediaSessionPlaybackState('playing');
      startCycleProgressAnimation();
      renderHeroPanel();

      const p = loopPlayer.play();
      if (p && typeof p.then === 'function') {
        p.then(
          () => {
            state.isSwitchingSrc = false;
          },
          (err) => {
            state.isSwitchingSrc = false;
            state.runState = 'idle';
            stopCycleProgressAnimation();
            updateMediaSessionPlaybackState('none');
            renderHeroPanel();
            showToast('播放启动受阻，请点一下上方恢复按钮：' + (err.message || ''), true);
          }
        );
      } else {
        state.isSwitchingSrc = false;
      }
      return;
    }

    // 路径 B：需要全新合成（例如刚拨开一条新开关，或同时多开混音），
    // 第一时间在当前 click 同步栈内播放极短内联静音 Base64 WAV 牢牢解锁 <audio> 手势！
    state.isSwitchingSrc = true;
    loopPlayer.src = AudioEngine.UNLOCK_WAV_DATA_URI;
    loopPlayer.loop = true;
    loopPlayer.muted = false;
    loopPlayer.volume = 1.0;
    state.runState = 'playing';
    syncMediaSessionMetadata();
    updateMediaSessionPlaybackState('playing');
    renderHeroPanel();

    const unlockPromise = loopPlayer.play();
    if (unlockPromise && typeof unlockPromise.catch === 'function') {
      unlockPromise.catch(() => {});
    }

    prewarmEnabledWav().then((prepared) => {
      if (!prepared || state.runState === 'idle') {
        state.isSwitchingSrc = false;
        return;
      }

      // 确保合成结果与当前最新开关集合一致
      const latestKey = buildActiveSynthesisKey(getEnabledRecords());
      if (prepared.key !== latestKey) {
        return;
      }

      if (prepared.meta && prepared.meta.isWindowCapped) {
        showToast('多条组合周期较长，已自动启用 30 分钟安全循环窗口');
      }

      AudioEngine.enforcePlaybackAudioSession();
      mountBlobUrlToLoopPlayer(prepared.url, prepared.meta);
      loopPlayer.currentTime = 0;
      syncMediaSessionMetadata();

      if (state.runState === 'playing') {
        startCycleProgressAnimation();
        const p = loopPlayer.play();
        if (p && typeof p.then === 'function') {
          p.then(
            () => {
              state.isSwitchingSrc = false;
            },
            (err) => {
              state.isSwitchingSrc = false;
              state.runState = 'paused';
              updateMediaSessionPlaybackState('paused');
              renderHeroPanel();
              showToast('音频切换被中断，请点继续：' + (err.message || ''), true);
            }
          );
        } else {
          state.isSwitchingSrc = false;
        }
      } else {
        state.isSwitchingSrc = false;
      }
      renderHeroPanel();
    });
  }

  /**
   * 单条提醒开关点击事件（一拨即开、一拨即关，完全独立互不干扰！）
   */
  function toggleReminderSwitch(id) {
    if (state.isRecording) {
      showToast('请先停止当前录音，再操作提醒开关', true);
      return;
    }

    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;

    const nextEnabled = !rec.enabled;
    rec.enabled = nextEnabled;

    // 异步持久化到 IndexedDB（不阻塞当前用户点击手势的同步音频解锁！）
    VoiceDB.updateRecordingFields(id, { enabled: nextEnabled }).catch(() => {});

    renderReminderList();

    // 同步触发硬件播放 / 切换 / 停止
    const enabledCount = getEnabledRecords().length;
    if (enabledCount === 0) {
      syncPlaybackFromUserGesture(false);
      showToast(`已关闭「${rec.name}」`);
    } else {
      syncPlaybackFromUserGesture(true);
      if (nextEnabled) {
        showToast(
          enabledCount === 1
            ? `已开启「${rec.name}」· 每 ${formatIntervalCN(rec.intervalSeconds)}`
            : `已同时运行 ${enabledCount} 条提醒`
        );
      } else {
        showToast(`已关闭「${rec.name}」，其余 ${enabledCount} 条继续运行`);
      }
    }
  }

  function pauseAllActive() {
    if (state.runState !== 'playing') return;
    loopPlayer.pause();
    state.runState = 'paused';
    stopCycleProgressAnimation();
    updateCycleProgressOnce();
    updateMediaSessionPlaybackState('paused');
    renderHeroPanel();
  }

  function resumeAllActive() {
    const enabled = getEnabledRecords();
    if (enabled.length === 0) return;

    if (state.runState === 'idle' || !state.mountedLoopBlobUrl) {
      syncPlaybackFromUserGesture(true);
      return;
    }

    AudioEngine.enforcePlaybackAudioSession();
    loopPlayer.muted = false;
    loopPlayer.volume = 1.0;
    state.runState = 'playing';
    updateMediaSessionPlaybackState('playing');
    startCycleProgressAnimation();
    renderHeroPanel();

    const p = loopPlayer.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        state.runState = 'paused';
        stopCycleProgressAnimation();
        updateMediaSessionPlaybackState('paused');
        renderHeroPanel();
        showToast('恢复播放失败：' + (err.message || ''), true);
      });
    }
  }

  function stopAllAndDisableSwitches() {
    state.recordings.forEach((r) => {
      r.enabled = false;
    });
    VoiceDB.setAllEnabled(false).catch(() => {});

    state.runState = 'idle';
    stopCycleProgressAnimation();
    unmountLoopPlayerBlobUrl();
    updateMediaSessionPlaybackState('none');
    renderReminderList();
    renderHeroPanel();
    showToast('已关闭全部循环提醒');
  }

  // 双向同步锁屏 / 耳机 / 来电打断的原生暂停与恢复
  loopPlayer.addEventListener('pause', () => {
    if (state.isSwitchingSrc || state.isSynthesizing) return;
    if (state.runState === 'playing' && loopPlayer.paused && loopPlayer.src) {
      state.runState = 'paused';
      stopCycleProgressAnimation();
      updateCycleProgressOnce();
      updateMediaSessionPlaybackState('paused');
      renderHeroPanel();
    }
  });

  loopPlayer.addEventListener('play', () => {
    if (state.runState === 'paused') {
      state.runState = 'playing';
      startCycleProgressAnimation();
      updateMediaSessionPlaybackState('playing');
      renderHeroPanel();
    }
  });

  /* ==================== 实时进度条与下一次播报计算（基于 audio.currentTime） ==================== */

  function updateCycleProgressOnce() {
    const meta = state.activeLoopMeta;
    if (!meta || !meta.totalDuration || !meta.timeline || meta.timeline.length === 0 || state.runState === 'idle') {
      cycleProgressBox.classList.add('hidden');
      return;
    }

    cycleProgressBox.classList.remove('hidden');
    const total = meta.totalDuration;
    const cur = Math.max(0, loopPlayer.currentTime % total);
    const pct = Math.min(100, Math.max(0, (cur / total) * 100));
    cycleProgressBar.style.width = pct.toFixed(1) + '%';

    // 1. 检查当前时刻是否正在播报某条语音
    let activeEv = null;
    let nextEv = null;
    for (const ev of meta.timeline) {
      if (cur >= ev.startSec && cur < ev.endSec) {
        activeEv = ev;
        break;
      }
      if (!nextEv && ev.startSec > cur) {
        nextEv = ev;
      }
    }

    if (activeEv) {
      const rem = Math.ceil(activeEv.endSec - cur);
      cyclePhaseText.textContent = `🔊 正在播报「${activeEv.name}」`;
      cycleCountdownText.textContent = `剩余 ${formatMMSS(rem)}`;
    } else {
      // 如果本轮后面没有事件了，下一次就是循环回到开头后的第一条事件
      let waitSec;
      let nextName;
      if (nextEv) {
        waitSec = Math.ceil(nextEv.startSec - cur);
        nextName = nextEv.name;
      } else {
        const firstEv = meta.timeline[0];
        waitSec = Math.ceil(total - cur + firstEv.startSec);
        nextName = firstEv.name;
      }
      cyclePhaseText.textContent = `⏳ 下次播报「${nextName}」`;
      cycleCountdownText.textContent = `倒计时 ${formatMMSS(waitSec)}`;
    }
  }

  function startCycleProgressAnimation() {
    stopCycleProgressAnimation();
    const tick = () => {
      if (state.runState !== 'playing') return;
      updateCycleProgressOnce();
      state.cycleRafId = requestAnimationFrame(tick);
    };
    state.cycleRafId = requestAnimationFrame(tick);
  }

  function stopCycleProgressAnimation() {
    if (state.cycleRafId) {
      cancelAnimationFrame(state.cycleRafId);
      state.cycleRafId = 0;
    }
  }

  /* ==================== 录制新语音提醒与试听 ==================== */

  async function toggleRecording() {
    if (!state.isRecording) {
      // 【关键防音量衰减】开始第 2、3…N 条录音前，必须彻底卸载所有 <audio> 元素上的音频流（而非仅 pause），
      // 防止 iOS WebKit 检测到活跃 MediaElement 与麦克风并存而触发系统级 Audio Ducking 压低麦克风与扬声器音量！
      if (state.runState !== 'idle' || state.mountedLoopBlobUrl) {
        state.runState = 'idle';
        stopCycleProgressAnimation();
        unmountLoopPlayerBlobUrl();
        updateMediaSessionPlaybackState('none');
        renderHeroPanel();
      }
      clearPreviewPlayback();

      try {
        await state.recorder.start();
        state.isRecording = true;
        renderRecordButton();
        startRecordTimerRaf();
      } catch (err) {
        state.isRecording = false;
        renderRecordButton();
        showToast(err.message || '无法启动麦克风，请检查 Safari 麦克风权限', true);
      }
    } else {
      stopRecordTimerRaf();
      btnRecordToggle.disabled = true;
      recordBtnText.textContent = '正在编码保存…';

      try {
        const result = await state.recorder.stop();
        state.isRecording = false;
        btnRecordToggle.disabled = false;

        const nextIndex = state.recordings.length + 1;
        const id = 'rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const newRecord = {
          id,
          name: `提醒语音 ${nextIndex}`,
          note: '',
          intervalSeconds: 60,
          orderMode: 'play-first',
          enabled: false,
          createdAt: Date.now(),
          duration: result.duration,
          mimeType: result.mimeType,
          size: result.size,
          audioBuffer: result.arrayBuffer
        };

        await VoiceDB.saveRecording(newRecord);
        state.decodedMap.set(newRecord.id, {
          samples: result.samples16k,
          duration: result.duration
        });

        state.recordings.unshift(newRecord);
        renderRecordButton();
        renderReminderList();
        renderHeroPanel();

        // 录完顺手弹出专属设置框，方便直接填标题、自由备注和定时时间
        openEditModal(newRecord.id, true);
        showToast('录音已保存，请设置名称、备注与间隔');
      } catch (err) {
        state.isRecording = false;
        btnRecordToggle.disabled = false;
        renderRecordButton();
        showToast(err.message || '保存录音失败，请重试', true);
      }
    }
  }

  function startRecordTimerRaf() {
    stopRecordTimerRaf();
    const startTs = performance.now();
    const step = () => {
      if (!state.isRecording) return;
      recordTimerEl.textContent = formatMMSS((performance.now() - startTs) / 1000);
      state.recordRafId = requestAnimationFrame(step);
    };
    recordTimerEl.textContent = '00:00';
    state.recordRafId = requestAnimationFrame(step);
  }

  function stopRecordTimerRaf() {
    if (state.recordRafId) {
      cancelAnimationFrame(state.recordRafId);
      state.recordRafId = 0;
    }
  }

  function togglePreviewRecording(id) {
    if (state.isRecording) {
      showToast('正在录音中，请先停止录音', true);
      return;
    }

    if (state.previewingId === id) {
      clearPreviewPlayback();
      return;
    }

    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;

    if (state.runState === 'playing') {
      pauseAllActive();
    }

    clearPreviewPlayback();
    AudioEngine.enforcePlaybackAudioSession();
    previewPlayer.muted = false;
    previewPlayer.volume = 1.0;

    state.previewingId = id;
    renderReminderList();

    // 优先使用已做响度归一化的 16kHz 缓存样本同步生成 WAV 试听，确保试听与循环播放音量 100% 饱满一致
    if (state.decodedMap.has(rec.id)) {
      const dec = state.decodedMap.get(rec.id);
      const wavBlob = AudioEngine.buildSinglePreviewWavBlob(dec.samples);
      const url = URL.createObjectURL(wavBlob);
      state.previewBlobUrl = url;
      previewPlayer.loop = false;
      previewPlayer.src = url;
      const p = previewPlayer.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          clearPreviewPlayback();
          showToast('试听失败：' + (err.message || ''), true);
        });
      }
      return;
    }

    // 若尚未预解码，先在用户点击同步栈播放极短静音 WAV 解锁手势，解码归一化完成后立即无缝播放
    previewPlayer.loop = true;
    previewPlayer.src = AudioEngine.UNLOCK_WAV_DATA_URI;
    const unlockP = previewPlayer.play();
    if (unlockP && typeof unlockP.catch === 'function') {
      unlockP.catch(() => {});
    }

    ensureDecoded16k(rec)
      .then((dec) => {
        if (state.previewingId !== id) return;
        AudioEngine.enforcePlaybackAudioSession();
        const wavBlob = AudioEngine.buildSinglePreviewWavBlob(dec.samples);
        const url = URL.createObjectURL(wavBlob);
        state.previewBlobUrl = url;
        previewPlayer.loop = false;
        previewPlayer.muted = false;
        previewPlayer.volume = 1.0;
        previewPlayer.src = url;
        return previewPlayer.play();
      })
      .catch((err) => {
        if (state.previewingId === id) {
          clearPreviewPlayback();
          showToast('试听失败：' + (err.message || ''), true);
        }
      });
  }

  previewPlayer.addEventListener('ended', clearPreviewPlayback);
  previewPlayer.addEventListener('error', clearPreviewPlayback);

  /* ==================== 单条专属设置与自由备注抽屉 ==================== */

  function syncEditTimeInputs() {
    const mins = Math.floor(state.editDraftSeconds / 60);
    const secs = state.editDraftSeconds % 60;
    editMinutesInput.value = String(mins);
    editSecondsInput.value = String(secs).padStart(2, '0');
    editIntervalPreview.textContent = `每 ${formatIntervalCN(state.editDraftSeconds)}`;

    editPresetBtns.forEach((btn) => {
      const s = parseInt(btn.dataset.seconds, 10);
      btn.classList.toggle('active', s === state.editDraftSeconds);
    });
  }

  function syncEditOrderButtons() {
    editOrderBtns.forEach((btn) => {
      const active = btn.dataset.order === state.editDraftOrder;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function readEditInputsToDraft() {
    let mins = parseInt(editMinutesInput.value, 10);
    let secs = parseInt(editSecondsInput.value, 10);
    if (!Number.isFinite(mins) || mins < 0) mins = 0;
    if (mins > 120) mins = 120;
    if (!Number.isFinite(secs) || secs < 0) secs = 0;
    if (secs > 59) {
      mins = Math.min(120, mins + Math.floor(secs / 60));
      secs = secs % 60;
    }
    let total = mins * 60 + secs;
    if (total < 1) total = 1;
    if (total > 7200) total = 7200;
    state.editDraftSeconds = total;
    syncEditTimeInputs();
  }

  function openEditModal(id, isNewlyRecorded = false) {
    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;

    state.editingId = id;
    state.editDraftSeconds = clampInterval(rec.intervalSeconds);
    state.editDraftOrder = rec.orderMode === 'wait-first' ? 'wait-first' : 'play-first';

    modalEditTitle.textContent = isNewlyRecorded ? '新录音设置与备注' : '设置提醒与备注';
    editNameInput.value = rec.name;
    editNoteInput.value = rec.note || '';
    syncEditTimeInputs();
    syncEditOrderButtons();

    modalEdit.classList.remove('hidden');
  }

  function closeEditModal() {
    state.editingId = null;
    modalEdit.classList.add('hidden');
    editNameInput.blur();
    editNoteInput.blur();
  }

  function saveEditModal() {
    const id = state.editingId;
    if (!id) return;
    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;

    readEditInputsToDraft();
    const newName = editNameInput.value.trim() || rec.name;
    const newNote = editNoteInput.value.trim();
    const newInterval = state.editDraftSeconds;
    const newOrder = state.editDraftOrder;

    const audioParamsChanged =
      rec.intervalSeconds !== newInterval || rec.orderMode !== newOrder;

    rec.name = newName;
    rec.note = newNote;
    rec.intervalSeconds = newInterval;
    rec.orderMode = newOrder;

    // 异步持久化到 IndexedDB
    VoiceDB.updateRecordingFields(id, {
      name: newName,
      note: newNote,
      intervalSeconds: newInterval,
      orderMode: newOrder
    }).catch((err) => {
      showToast(err.message || '保存设置失败', true);
    });

    closeEditModal();
    renderReminderList();
    renderHeroPanel();

    // 若这条提醒当前正处于开启状态：
    if (rec.enabled) {
      if (state.runState === 'playing') {
        if (audioParamsChanged) {
          // 在本次点击「保存设置」的用户手势栈内直接无缝重合成并热更新音频流！
          syncPlaybackFromUserGesture(true);
          showToast(`已更新「${rec.name}」并同步生效`);
          return;
        } else {
          syncMediaSessionMetadata();
        }
      } else {
        prewarmEnabledWav();
      }
    }

    showToast(`已保存「${rec.name}」设置`);
  }

  /* ==================== 删除确认弹窗 ==================== */

  function openDeleteModal(id) {
    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;
    state.deletingId = id;
    modalDeleteDesc.textContent = `确定要删除「${rec.name}」吗？删除后本地语音与备注将无法恢复。`;
    modalDelete.classList.remove('hidden');
  }

  function closeDeleteModal() {
    state.deletingId = null;
    modalDelete.classList.add('hidden');
  }

  function confirmDelete() {
    const id = state.deletingId;
    if (!id) return;

    const target = state.recordings.find((r) => r.id === id);
    const wasEnabled = target ? target.enabled : false;

    if (state.previewingId === id) {
      clearPreviewPlayback();
    }
    state.decodedMap.delete(id);
    state.recordings = state.recordings.filter((r) => r.id !== id);

    VoiceDB.deleteRecording(id).catch((err) => {
      showToast(err.message || '删除数据库记录失败', true);
    });

    closeDeleteModal();
    renderReminderList();

    if (wasEnabled) {
      const stillEnabled = getEnabledRecords();
      if (stillEnabled.length === 0) {
        syncPlaybackFromUserGesture(false);
      } else if (state.runState === 'playing') {
        syncPlaybackFromUserGesture(true);
      } else {
        prewarmEnabledWav();
      }
    } else {
      renderHeroPanel();
    }

    showToast('已删除该条提醒');
  }

  /* ==================== UI 渲染 ==================== */

  function renderRecordButton() {
    btnRecordToggle.classList.toggle('is-recording', state.isRecording);
    if (state.isRecording) {
      recordBtnText.textContent = '正在录音 · 点击停止保存';
      recordTimerEl.classList.remove('hidden');
    } else {
      recordBtnText.textContent = '录制新的循环提醒语音';
      recordTimerEl.classList.add('hidden');
    }
  }

  function renderHeroPanel() {
    const enabled = getEnabledRecords();

    // 1. 状态胶囊
    runStatusPill.className = 'status-pill';
    if (state.runState === 'playing') {
      runStatusPill.classList.add('status-playing');
      runStatusLabel.textContent = `运行中 · ${enabled.length} 条生效`;
    } else if (state.runState === 'paused') {
      runStatusPill.classList.add('status-paused');
      runStatusLabel.textContent = `已暂停 · ${enabled.length} 条开启`;
    } else if (state.isSynthesizing) {
      runStatusPill.classList.add('status-preparing');
      runStatusLabel.textContent = '正在合成音频流…';
    } else {
      runStatusPill.classList.add('status-idle');
      runStatusLabel.textContent = enabled.length > 0 ? `${enabled.length} 条待恢复` : '待机中';
    }

    // 2. 右上角 WAV 体积提示
    if (enabled.length === 0) {
      wavReadyTag.textContent = '未开启提醒';
    } else if (state.isSynthesizing) {
      wavReadyTag.textContent = '16kHz WAV 合成中…';
    } else if (state.activeLoopMeta) {
      wavReadyTag.textContent = `WAV · ${formatBytes(state.activeLoopMeta.byteSize)}`;
    } else if (state.preparedWav.meta) {
      wavReadyTag.textContent = `WAV 就绪 · ${formatBytes(state.preparedWav.meta.byteSize)}`;
    } else {
      wavReadyTag.textContent = '准备就绪';
    }

    // 3. 摘要说明文字
    if (state.recordings.length === 0) {
      heroSummaryText.textContent = '点击下方红色按钮录下你的第一条提醒语音，可录制多条并各自设定独立间隔与备注。';
    } else if (enabled.length === 0) {
      heroSummaryText.textContent = '打开下方任意一条提醒右侧的绿色开关即可开始无限循环；支持随时关掉一条换另一条，或多条同时运行。';
    } else if (enabled.length === 1) {
      const r = enabled[0];
      heroSummaryText.textContent = `当前开启：「${r.name}」每 ${formatIntervalCN(r.intervalSeconds)} 循环${r.note ? ' · ' + r.note : ''}`;
    } else {
      const summary = enabled.map((r) => `「${r.name}」${formatIntervalCompact(r.intervalSeconds)}`).join(' + ');
      heroSummaryText.textContent = `当前同时循环：${summary}`;
    }

    // 4. 控制区显隐
    if (state.runState === 'idle') {
      runningControls.classList.add('hidden');
      cycleProgressBox.classList.add('hidden');
      if (enabled.length > 0) {
        btnRestoreEnabled.classList.remove('hidden');
        restoreBtnText.textContent = `一键启动已开启的 ${enabled.length} 条提醒`;
      } else {
        btnRestoreEnabled.classList.add('hidden');
      }
    } else {
      btnRestoreEnabled.classList.add('hidden');
      runningControls.classList.remove('hidden');

      if (state.runState === 'playing') {
        btnPauseResume.classList.remove('is-resume');
        pauseResumeIcon.textContent = '⏸';
        pauseResumeText.textContent = '暂停全部';
      } else {
        btnPauseResume.classList.add('is-resume');
        pauseResumeIcon.textContent = '▶';
        pauseResumeText.textContent = '继续循环';
      }
      updateCycleProgressOnce();
    }
  }

  function renderReminderList() {
    const enabledCount = getEnabledRecords().length;
    recordingCountEl.textContent =
      enabledCount > 0
        ? `共 ${state.recordings.length} 条 · ${enabledCount} 条已开`
        : `${state.recordings.length} 条本地保存`;

    if (state.recordings.length === 0) {
      reminderListEl.innerHTML = `
        <div class="empty-list-box">
          <p>还没有创建任何循环提醒</p>
          <p>点上方红色按钮录制多条语音，每一条都能独立设置间隔、写自由备注并一键开关</p>
        </div>
      `;
      return;
    }

    reminderListEl.innerHTML = state.recordings
      .map((rec) => {
        const isEnabled = Boolean(rec.enabled);
        const isPreviewing = rec.id === state.previewingId;
        const intervalStr = formatIntervalCN(rec.intervalSeconds);
        const orderLabel = rec.orderMode === 'wait-first' ? '先等间隔' : '立即首播';
        const durStr = formatMMSS(Math.max(1, Math.round(rec.duration || 1)));
        const hasNote = Boolean(rec.note && rec.note.trim());

        const noteHtml = hasNote
          ? `<div class="reminder-note">📝 ${escapeHtml(rec.note)}</div>`
          : `<div class="reminder-note-empty">+ 点击此处添加备注或修改间隔…</div>`;

        return `
          <article class="reminder-card ${isEnabled ? 'is-enabled' : ''}" role="listitem" data-id="${escapeHtml(rec.id)}">
            <div class="reminder-top">
              <button type="button" class="reminder-info-btn" data-action="edit" data-id="${escapeHtml(rec.id)}" aria-label="编辑提醒与备注">
                <div class="reminder-interval-row">
                  <span class="reminder-interval-big">每 ${escapeHtml(intervalStr)}</span>
                  <span class="reminder-badge">${escapeHtml(orderLabel)}</span>
                </div>
                <div class="reminder-name-row">
                  <span class="reminder-name">${escapeHtml(rec.name)}</span>
                  <span class="reminder-voice-len">语音 ${durStr}</span>
                </div>
                ${noteHtml}
              </button>

              <button
                type="button"
                class="ios-switch ${isEnabled ? 'on' : ''}"
                role="switch"
                aria-checked="${isEnabled ? 'true' : 'false'}"
                aria-label="${isEnabled ? '关闭' : '开启'} ${escapeHtml(rec.name)}"
                data-action="toggle"
                data-id="${escapeHtml(rec.id)}"
              ></button>
            </div>

            <div class="reminder-actions">
              <button type="button" class="rec-action-btn" data-action="edit" data-id="${escapeHtml(rec.id)}">
                <span>⚙ 时间与备注</span>
              </button>
              <button
                type="button"
                class="rec-action-btn ${isPreviewing ? 'is-previewing' : ''}"
                data-action="preview"
                data-id="${escapeHtml(rec.id)}"
              >
                <span>${isPreviewing ? '⏹ 停试听' : '🔈 试听'}</span>
              </button>
              <button type="button" class="rec-action-btn danger" data-action="delete" data-id="${escapeHtml(rec.id)}">
                <span>🗑 删除</span>
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  /* ==================== 事件绑定 ==================== */

  function bindEvents() {
    // 总控区
    btnRestoreEnabled.addEventListener('click', () => {
      syncPlaybackFromUserGesture(true);
    });
    btnPauseResume.addEventListener('click', () => {
      if (state.runState === 'playing') pauseAllActive();
      else resumeAllActive();
    });
    btnStopAll.addEventListener('click', stopAllAndDisableSwitches);

    // 录音按钮
    btnRecordToggle.addEventListener('click', toggleRecording);

    // 提醒卡片列表事件委托
    reminderListEl.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      const id = actionEl.dataset.id;
      if (!id) return;

      if (action === 'toggle') {
        toggleReminderSwitch(id);
      } else if (action === 'edit') {
        openEditModal(id, false);
      } else if (action === 'preview') {
        togglePreviewRecording(id);
      } else if (action === 'delete') {
        openDeleteModal(id);
      }
    });

    // 编辑抽屉内部事件
    btnEditCloseX.addEventListener('click', closeEditModal);
    btnEditCancel.addEventListener('click', closeEditModal);
    btnEditSave.addEventListener('click', saveEditModal);
    modalEdit.addEventListener('click', (e) => {
      if (e.target === modalEdit) closeEditModal();
    });

    [editMinutesInput, editSecondsInput].forEach((inp) => {
      inp.addEventListener('focus', () => inp.select());
      inp.addEventListener('change', readEditInputsToDraft);
      inp.addEventListener('blur', readEditInputsToDraft);
    });

    editStepBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.stepTarget;
        const delta = parseInt(btn.dataset.delta, 10) || 0;
        let sec = state.editDraftSeconds;
        sec += target === 'minutes' ? delta * 60 : delta;
        state.editDraftSeconds = clampInterval(sec);
        syncEditTimeInputs();
      });
    });

    editPresetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = parseInt(btn.dataset.seconds, 10);
        if (s > 0) {
          state.editDraftSeconds = clampInterval(s);
          syncEditTimeInputs();
        }
      });
    });

    editOrderBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.editDraftOrder = btn.dataset.order === 'wait-first' ? 'wait-first' : 'play-first';
        syncEditOrderButtons();
      });
    });

    // 删除确认弹窗
    btnDeleteCancel.addEventListener('click', closeDeleteModal);
    btnDeleteConfirm.addEventListener('click', confirmDelete);
    modalDelete.addEventListener('click', (e) => {
      if (e.target === modalDelete) closeDeleteModal();
    });

    // 主屏幕安装提示关闭
    closeInstallTipBtn.addEventListener('click', () => {
      installTip.classList.add('hidden');
      localStorage.setItem(STORAGE_KEYS.DISMISS_TIP, '1');
    });

    // 锁屏唤醒回前台校准进度显示
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.runState !== 'idle') {
        updateCycleProgressOnce();
        if (state.runState === 'playing') startCycleProgressAnimation();
      }
    });
  }

  /* ==================== PWA 环境检测与 Service Worker 注册 ==================== */

  function checkStandaloneAndServiceWorker() {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;

    if (isStandalone) {
      pwaStatusText.textContent = '主屏幕离线模式';
    } else {
      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const dismissed = localStorage.getItem(STORAGE_KEYS.DISMISS_TIP) === '1';
      if (isIOS && !dismissed) {
        installTip.classList.remove('hidden');
      }
    }

    if ('serviceWorker' in navigator) {
      let swReloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!swReloading && !state.isRecording && state.runState === 'idle') {
          swReloading = true;
          window.location.reload();
        }
      });

      window.addEventListener('load', () => {
        navigator.serviceWorker
          .register('./sw.js', { scope: './' })
          .then((reg) => {
            if (!isStandalone) pwaStatusText.textContent = '离线缓存就绪';
            try {
              reg.update();
            } catch (_) {}
          })
          .catch(() => {});
      });
    }
  }

  /* ==================== 初始化 ==================== */

  async function initApp() {
    renderRecordButton();
    bindEvents();
    bindMediaSessionHandlers();
    checkStandaloneAndServiceWorker();

    try {
      const records = await VoiceDB.getAllRecordings();
      state.recordings = records;
      renderReminderList();
      renderHeroPanel();

      // 若有上次开启的提醒，提前在后台预解码合成，点「一键启动」时同步秒响
      if (getEnabledRecords().length > 0) {
        await prewarmEnabledWav();
      }

      // 后台静默预解码并归一化其余所有历史录音，让旧录音试听与开启也即刻恢复饱满正常音量
      for (const r of records) {
        if (!state.decodedMap.has(r.id)) {
          ensureDecoded16k(r).catch(() => {});
        }
      }
    } catch (err) {
      renderReminderList();
      renderHeroPanel();
      showToast(err.message || '初始化本地数据库失败', true);
    }
  }

  initApp();
})();
