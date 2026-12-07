/**
 * app.js
 * 业务逻辑与视图控制器（零外部依赖，零 setInterval / setTimeout 定时触发播放）
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    SELECTED_ID: 'vlr_selected_rec_id',
    INTERVAL_SEC: 'vlr_interval_sec',
    ORDER_MODE: 'vlr_order_mode',
    DISMISS_TIP: 'vlr_dismiss_install_tip'
  };

  const PRESET_SECONDS = [30, 60, 180, 300, 600];

  // DOM 引用
  const loopPlayer = document.getElementById('loop-player');
  const previewPlayer = document.getElementById('preview-player');

  const pwaStatusText = document.getElementById('pwa-status-text');
  const installTip = document.getElementById('install-tip');
  const closeInstallTipBtn = document.getElementById('close-install-tip');

  const runStatusPill = document.getElementById('run-status-pill');
  const runStatusLabel = document.getElementById('run-status-label');
  const wavReadyTag = document.getElementById('wav-ready-tag');

  const currentRecNameEl = document.getElementById('current-rec-name');
  const summaryIntervalEl = document.getElementById('summary-interval');
  const summaryOrderEl = document.getElementById('summary-order');

  const cycleProgressBox = document.getElementById('cycle-progress-box');
  const cyclePhaseText = document.getElementById('cycle-phase-text');
  const cycleCountdownText = document.getElementById('cycle-countdown-text');
  const cycleProgressBar = document.getElementById('cycle-progress-bar');

  const btnStartLoop = document.getElementById('btn-start-loop');
  const runningControls = document.getElementById('running-controls');
  const btnPauseResume = document.getElementById('btn-pause-resume');
  const pauseResumeIcon = document.getElementById('pause-resume-icon');
  const pauseResumeText = document.getElementById('pause-resume-text');
  const btnStopLoop = document.getElementById('btn-stop-loop');

  const inputMinutes = document.getElementById('input-minutes');
  const inputSeconds = document.getElementById('input-seconds');
  const presetBtns = Array.from(document.querySelectorAll('.preset-btn'));
  const stepBtns = Array.from(document.querySelectorAll('.step-btn'));
  const orderOptionBtns = Array.from(document.querySelectorAll('.order-option'));

  const recordingCountEl = document.getElementById('recording-count');
  const btnRecordToggle = document.getElementById('btn-record-toggle');
  const recordBtnText = document.getElementById('record-btn-text');
  const recordTimerEl = document.getElementById('record-timer');
  const recordingListEl = document.getElementById('recording-list');

  const modalRename = document.getElementById('modal-rename');
  const inputRename = document.getElementById('input-rename');
  const btnRenameCancel = document.getElementById('btn-rename-cancel');
  const btnRenameConfirm = document.getElementById('btn-rename-confirm');

  const modalDelete = document.getElementById('modal-delete');
  const modalDeleteDesc = document.getElementById('modal-delete-desc');
  const btnDeleteCancel = document.getElementById('btn-delete-cancel');
  const btnDeleteConfirm = document.getElementById('btn-delete-confirm');

  const toastContainer = document.getElementById('toast-container');

  // 应用核心状态
  const state = {
    recordings: [],
    selectedId: localStorage.getItem(STORAGE_KEYS.SELECTED_ID) || null,
    intervalSeconds: clampInterval(parseInt(localStorage.getItem(STORAGE_KEYS.INTERVAL_SEC), 10) || 60),
    orderMode: localStorage.getItem(STORAGE_KEYS.ORDER_MODE) === 'wait-first' ? 'wait-first' : 'play-first',

    // 运行状态：'idle' | 'playing' | 'paused'
    runState: 'idle',
    isPreparingWav: false,
    isSwitchingSrc: false,

    // 录音状态
    recorder: new AudioEngine.SafariRecorder(),
    isRecording: false,
    recordRafId: 0,

    // 试听状态
    previewingId: null,
    previewBlobUrl: null,

    // 16kHz 单声道 PCM 样本缓存：{ id, samples, duration }
    decodedCache: null,

    // 后台预合成 WAV 缓存：{ key, url, meta }
    preparedWav: {
      key: null,
      url: null,
      meta: null
    },
    // 当前正挂载到 loopPlayer.src 的 Blob URL（严格控制 URL.revokeObjectURL 释放时机）
    mountedLoopBlobUrl: null,
    activeLoopMeta: null,
    prepareJobSeq: 0,

    // UI 帧动画 ID
    cycleRafId: 0,

    // 弹窗上下文
    editingId: null,
    deletingId: null
  };

  /* ==================== 工具函数 ==================== */

  function clampInterval(sec) {
    if (!Number.isFinite(sec) || sec < 1) return 1;
    if (sec > 7200) return 7200; // 最长 120 分钟保护内存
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
    if (m === 0) {
      return `${rem}秒`;
    }
    return `${m}分${String(rem).padStart(2, '0')}秒`;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024 * 1024) {
      return (bytes / 1024).toFixed(0) + ' KB';
    }
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDateShort(ts) {
    const d = new Date(ts);
    const mon = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hr = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${mon}-${day} ${hr}:${min}`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 纯 CSS 动画生命周期驱动的轻提示（无定时器）
   */
  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = 'toast-item' + (isError ? ' toast-error' : '');
    el.textContent = message;
    el.addEventListener('animationend', () => {
      el.remove();
    });
    toastContainer.appendChild(el);
  }

  function getSelectedRecord() {
    if (!state.selectedId) return null;
    return state.recordings.find((r) => r.id === state.selectedId) || null;
  }

  function buildSynthesisKey(recId, intervalSec, orderMode) {
    if (!recId) return null;
    return `${recId}|${intervalSec}|${orderMode}`;
  }

  /* ==================== Blob URL 内存安全释放管理 ==================== */

  function safeRevokeBlobUrl(url) {
    if (url && typeof url === 'string' && url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    }
  }

  function clearPreviewPlayback() {
    if (!previewPlayer.paused) {
      previewPlayer.pause();
    }
    previewPlayer.removeAttribute('src');
    previewPlayer.load();
    if (state.previewBlobUrl) {
      safeRevokeBlobUrl(state.previewBlobUrl);
      state.previewBlobUrl = null;
    }
    if (state.previewingId !== null) {
      state.previewingId = null;
      renderRecordingList();
    }
  }

  /**
   * 将新的 WAV Blob URL 挂载到硬件循环播放器，并在不再被引用时安全释放旧 Blob URL
   */
  function mountBlobUrlToLoopPlayer(newBlobUrl, meta) {
    const prevMounted = state.mountedLoopBlobUrl;
    state.mountedLoopBlobUrl = newBlobUrl;
    state.activeLoopMeta = meta;

    if (loopPlayer.src !== newBlobUrl) {
      loopPlayer.src = newBlobUrl;
    }
    loopPlayer.loop = true;

    // 如果旧挂载 URL 与当前最新预合成缓存不同，且已不再挂载，立即释放防泄漏
    if (prevMounted && prevMounted !== newBlobUrl && prevMounted !== state.preparedWav.url) {
      safeRevokeBlobUrl(prevMounted);
    }
  }

  function unmountLoopPlayerBlobUrl() {
    const prevMounted = state.mountedLoopBlobUrl;
    state.mountedLoopBlobUrl = null;
    state.activeLoopMeta = null;

    loopPlayer.pause();
    loopPlayer.removeAttribute('src');
    loopPlayer.load();

    if (prevMounted && prevMounted !== state.preparedWav.url) {
      safeRevokeBlobUrl(prevMounted);
    }
  }

  /* ==================== 后台预合成 WAV 流 ==================== */

  /**
   * 选中录音、修改间隔时间或切换循环顺序时，提前在后台解码并拼接好 WAV Blob URL
   * 确保点击「开始无限循环」时能够同步立即调用 audio.play()，杜绝 iOS NotAllowedError！
   */
  async function prepareWavInBackground() {
    const rec = getSelectedRecord();
    if (!rec) {
      if (state.preparedWav.url && state.preparedWav.url !== state.mountedLoopBlobUrl) {
        safeRevokeBlobUrl(state.preparedWav.url);
      }
      state.preparedWav = { key: null, url: null, meta: null };
      state.isPreparingWav = false;
      renderHeroPanel();
      return null;
    }

    const targetKey = buildSynthesisKey(rec.id, state.intervalSeconds, state.orderMode);
    if (state.preparedWav.key === targetKey && state.preparedWav.url) {
      renderHeroPanel();
      return state.preparedWav;
    }

    const jobSeq = ++state.prepareJobSeq;
    state.isPreparingWav = true;
    renderHeroPanel();

    try {
      // 1. 获取或解码 16000Hz 单声道 PCM 样本
      let voiceSamples;
      if (state.decodedCache && state.decodedCache.id === rec.id) {
        voiceSamples = state.decodedCache.samples;
      } else {
        const decoded = await AudioEngine.decodeToMono16k(rec.audioBuffer);
        if (jobSeq !== state.prepareJobSeq) return null;
        state.decodedCache = {
          id: rec.id,
          samples: decoded.samples,
          duration: decoded.duration
        };
        voiceSamples = decoded.samples;
      }

      // 2. 内存拼接【录音样本 + ±2 底噪静音样本】并封装为合法 .wav Blob
      const wavResult = AudioEngine.buildLoopWavBlob(
        voiceSamples,
        state.intervalSeconds,
        state.orderMode
      );

      if (jobSeq !== state.prepareJobSeq) return null;

      const newBlobUrl = URL.createObjectURL(wavResult.blob);
      const oldPreparedUrl = state.preparedWav.url;

      const newPrepared = {
        key: targetKey,
        url: newBlobUrl,
        meta: {
          recId: rec.id,
          recName: rec.name,
          byteSize: wavResult.byteSize,
          voiceDuration: wavResult.voiceDuration,
          intervalDuration: wavResult.intervalDuration,
          totalDuration: wavResult.totalDuration,
          orderMode: wavResult.orderMode
        }
      };

      state.preparedWav = newPrepared;
      state.isPreparingWav = false;

      // 释放旧预合成 URL（若未被当前播放器占用）
      if (oldPreparedUrl && oldPreparedUrl !== newBlobUrl && oldPreparedUrl !== state.mountedLoopBlobUrl) {
        safeRevokeBlobUrl(oldPreparedUrl);
      }

      // 如果当前正处于循环运行或暂停状态，用户中途改了间隔/顺序/选中录音，自动平滑热更新音频流！
      if (state.runState === 'playing' || state.runState === 'paused') {
        const shouldAutoPlay = state.runState === 'playing';
        AudioEngine.enforcePlaybackAudioSession();
        state.isSwitchingSrc = true;
        mountBlobUrlToLoopPlayer(newBlobUrl, newPrepared.meta);
        loopPlayer.currentTime = 0;
        syncMediaSessionMetadata();
        if (shouldAutoPlay) {
          try {
            await loopPlayer.play();
          } catch (_) {
          } finally {
            state.isSwitchingSrc = false;
          }
        } else {
          state.isSwitchingSrc = false;
        }
      }

      renderHeroPanel();
      return newPrepared;
    } catch (err) {
      if (jobSeq === state.prepareJobSeq) {
        state.isPreparingWav = false;
        renderHeroPanel();
        showToast(err.message || '音频合成失败，请重试', true);
      }
      return null;
    }
  }

  /* ==================== MediaSession 锁屏与灵动岛控制 ==================== */

  function syncMediaSessionMetadata() {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;

    const rec = getSelectedRecord();
    if (!rec) return;

    const intervalLabel = `每 ${formatIntervalCN(state.intervalSeconds)} 循环提醒`;
    const orderLabel =
      state.orderMode === 'play-first'
        ? '立即播放首遍 · 离线运行'
        : '先等待间隔 · 离线运行';

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: rec.name,
        artist: intervalLabel,
        album: orderLabel,
        artwork: [
          { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' }
        ]
      });
    } catch (_) {
      // 兜底使用代码生成的 Canvas 图标 DataURL
      try {
        const fallbackIcon = AudioEngine.getGeneratedAppIconDataUrl(256);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: rec.name,
          artist: intervalLabel,
          album: orderLabel,
          artwork: [{ src: fallbackIcon, sizes: '256x256', type: 'image/png' }]
        });
      } catch (_) {}
    }
  }

  function updateMediaSessionPlaybackState(playbackState) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playbackState; // 'playing' | 'paused' | 'none'
    } catch (_) {}
  }

  function bindMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;

    const safeSetHandler = (action, handler) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (_) {}
    };

    safeSetHandler('play', () => {
      resumeLoop();
    });

    safeSetHandler('pause', () => {
      pauseLoop();
    });

    safeSetHandler('stop', () => {
      stopLoop();
    });

    // 禁用锁屏快进/切歌误触，避免打乱精确间隔倒计时
    safeSetHandler('previoustrack', null);
    safeSetHandler('nexttrack', null);
    safeSetHandler('seekbackward', null);
    safeSetHandler('seekforward', null);
  }

  /* ==================== 开始 / 暂停 / 恢复 / 停止 循环主逻辑 ==================== */

  /**
   * 点击「开始无限循环」：必须在 click 用户手势事件中同步解锁并启动 <audio>！
   */
  function startLoopFromUserGesture() {
    if (state.isRecording) {
      showToast('请先停止当前录音，再启动循环播放', true);
      return;
    }

    const rec = getSelectedRecord();
    if (!rec) {
      showToast('请先录制或选择一条提醒录音', true);
      return;
    }

    // 同步读取输入框最新数值
    commitTimeInputs(false);

    // 停止可能正在进行的试听
    clearPreviewPlayback();

    // 1. 强制将 iOS AudioSession 设为 'playback'（静音开关下照常外放 + 媒体级锁屏保活）
    AudioEngine.enforcePlaybackAudioSession();

    const neededKey = buildSynthesisKey(rec.id, state.intervalSeconds, state.orderMode);

    // 2. 判断后台是否已预合成就绪
    if (state.preparedWav.key === neededKey && state.preparedWav.url) {
      // 【路径 A：零延迟纯同步播放已合成好的 WAV Blob URL】
      mountBlobUrlToLoopPlayer(state.preparedWav.url, state.preparedWav.meta);
      loopPlayer.currentTime = 0;

      state.runState = 'playing';
      syncMediaSessionMetadata();
      updateMediaSessionPlaybackState('playing');
      startCycleProgressAnimation();
      renderHeroPanel();

      const playPromise = loopPlayer.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err) => {
          state.runState = 'idle';
          stopCycleProgressAnimation();
          updateMediaSessionPlaybackState('none');
          renderHeroPanel();
          showToast('启动播放失败：' + (err.message || '请重新点击开始'), true);
        });
      }
      return;
    }

    // 【路径 B：预合成尚未完成时，先在当前同步手势栈播放内联极短静音 Base64 WAV 解锁 <audio>】
    state.isSwitchingSrc = true;
    loopPlayer.src = AudioEngine.UNLOCK_WAV_DATA_URI;
    loopPlayer.loop = true;
    state.runState = 'playing';
    syncMediaSessionMetadata();
    updateMediaSessionPlaybackState('playing');
    renderHeroPanel();

    const unlockPromise = loopPlayer.play();
    if (unlockPromise && typeof unlockPromise.catch === 'function') {
      unlockPromise.catch(() => {});
    }

    // 后台合成完毕后立即无缝挂载真实 WAV 并继续循环
    prepareWavInBackground().then((prepared) => {
      if (!prepared || state.runState === 'idle') {
        state.isSwitchingSrc = false;
        return;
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
              showToast('切换合成音频被中断，请点继续：' + (err.message || ''), true);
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

  function pauseLoop() {
    if (state.runState !== 'playing') return;
    loopPlayer.pause();
    state.runState = 'paused';
    stopCycleProgressAnimation();
    updateCycleProgressOnce();
    updateMediaSessionPlaybackState('paused');
    renderHeroPanel();
  }

  function resumeLoop() {
    if (state.runState === 'idle') {
      startLoopFromUserGesture();
      return;
    }
    AudioEngine.enforcePlaybackAudioSession();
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
        showToast('恢复播放失败：' + (err.message || '请重试'), true);
      });
    }
  }

  function stopLoop() {
    if (state.runState === 'idle') return;
    state.runState = 'idle';
    stopCycleProgressAnimation();
    unmountLoopPlayerBlobUrl();
    updateMediaSessionPlaybackState('none');
    renderHeroPanel();
  }

  // 双向同步系统锁屏 / 耳机控制 / 来电打断对 <audio> 状态的原生修改
  loopPlayer.addEventListener('pause', () => {
    // 排除无缝替换 src 瞬间的短暂内部暂停事件
    if (state.isSwitchingSrc || state.isPreparingWav) return;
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

  /* ==================== 实时硬件播放周期进度渲染（基于 audio.currentTime） ==================== */

  function updateCycleProgressOnce() {
    const meta = state.activeLoopMeta;
    if (!meta || !meta.totalDuration || state.runState === 'idle') {
      cycleProgressBox.classList.add('hidden');
      return;
    }

    cycleProgressBox.classList.remove('hidden');
    const cur = Math.max(0, loopPlayer.currentTime % meta.totalDuration);
    const pct = Math.min(100, Math.max(0, (cur / meta.totalDuration) * 100));
    cycleProgressBar.style.width = pct.toFixed(1) + '%';

    if (meta.orderMode === 'play-first') {
      if (cur < meta.voiceDuration) {
        const remVoice = Math.ceil(meta.voiceDuration - cur);
        cyclePhaseText.textContent = '🔊 正在播放提醒录音';
        cycleCountdownText.textContent = `播报剩余 ${formatMMSS(remVoice)}`;
      } else {
        const remWait = Math.ceil(meta.totalDuration - cur);
        cyclePhaseText.textContent = '⏳ 间隔等待中（锁屏保活）';
        cycleCountdownText.textContent = `距下次 ${formatMMSS(remWait)}`;
      }
    } else {
      if (cur < meta.intervalDuration) {
        const remWait = Math.ceil(meta.intervalDuration - cur);
        cyclePhaseText.textContent = '⏳ 间隔等待中（锁屏保活）';
        cycleCountdownText.textContent = `距播报 ${formatMMSS(remWait)}`;
      } else {
        const remVoice = Math.ceil(meta.totalDuration - cur);
        cyclePhaseText.textContent = '🔊 正在播放提醒录音';
        cycleCountdownText.textContent = `播报剩余 ${formatMMSS(remVoice)}`;
      }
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

  /* ==================== 录音管理与试听逻辑 ==================== */

  async function toggleRecording() {
    if (!state.isRecording) {
      // 开始录音前，先停止正在进行的循环播放或试听，防止扬声器声音被录进麦克风
      if (state.runState !== 'idle') {
        stopLoop();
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
      // 停止录音并保存到 IndexedDB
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
          name: `提醒录音 ${nextIndex}`,
          createdAt: Date.now(),
          duration: result.duration,
          mimeType: result.mimeType,
          size: result.size,
          audioBuffer: result.arrayBuffer
        };

        await VoiceDB.saveRecording(newRecord);

        // 直接写入 16kHz 内存解码缓存，省去二次解码耗时
        state.decodedCache = {
          id: newRecord.id,
          samples: result.samples16k,
          duration: result.duration
        };

        state.recordings.unshift(newRecord);
        selectRecording(newRecord.id, false);
        renderRecordButton();
        renderRecordingList();
        showToast(`已保存「${newRecord.name}」并自动就绪`);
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
      const elapsedSec = (performance.now() - startTs) / 1000;
      recordTimerEl.textContent = formatMMSS(elapsedSec);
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

  function selectRecording(id, showFeedback = true) {
    if (!state.recordings.some((r) => r.id === id)) return;
    state.selectedId = id;
    localStorage.setItem(STORAGE_KEYS.SELECTED_ID, id);
    renderRecordingList();
    renderHeroPanel();
    prepareWavInBackground();
    if (showFeedback) {
      const rec = getSelectedRecord();
      if (rec) showToast(`已选中「${rec.name}」`);
    }
  }

  function togglePreviewRecording(id) {
    if (state.isRecording) {
      showToast('正在录音中，请先停止录音', true);
      return;
    }

    // 若点击正在试听的同一条，则停止试听
    if (state.previewingId === id) {
      clearPreviewPlayback();
      return;
    }

    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;

    // 试听时暂停主循环，避免声音重叠
    if (state.runState === 'playing') {
      pauseLoop();
    }

    clearPreviewPlayback();
    AudioEngine.enforcePlaybackAudioSession();

    const blob = new Blob([rec.audioBuffer], { type: rec.mimeType || 'audio/mp4' });
    const url = URL.createObjectURL(blob);
    state.previewBlobUrl = url;
    state.previewingId = id;
    renderRecordingList();

    previewPlayer.src = url;
    const p = previewPlayer.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        clearPreviewPlayback();
        showToast('试听播放失败：' + (err.message || '格式不受支持'), true);
      });
    }
  }

  previewPlayer.addEventListener('ended', () => {
    clearPreviewPlayback();
  });

  previewPlayer.addEventListener('error', () => {
    clearPreviewPlayback();
  });

  /* ==================== 重命名与删除模态框 ==================== */

  function openRenameModal(id) {
    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;
    state.editingId = id;
    inputRename.value = rec.name;
    modalRename.classList.remove('hidden');
    requestAnimationFrame(() => {
      inputRename.focus();
      inputRename.select();
    });
  }

  function closeRenameModal() {
    state.editingId = null;
    modalRename.classList.add('hidden');
    inputRename.blur();
  }

  async function confirmRename() {
    const id = state.editingId;
    if (!id) return;
    const trimmed = inputRename.value.trim();
    if (!trimmed) {
      showToast('录音名称不能为空', true);
      return;
    }

    try {
      await VoiceDB.renameRecording(id, trimmed);
      const rec = state.recordings.find((r) => r.id === id);
      if (rec) {
        rec.name = trimmed;
      }
      if (state.preparedWav.meta && state.preparedWav.meta.recId === id) {
        state.preparedWav.meta.recName = trimmed;
      }
      if (state.activeLoopMeta && state.activeLoopMeta.recId === id) {
        state.activeLoopMeta.recName = trimmed;
      }
      closeRenameModal();
      renderRecordingList();
      renderHeroPanel();
      if (state.selectedId === id && state.runState !== 'idle') {
        syncMediaSessionMetadata();
      }
      showToast('已更新名称');
    } catch (err) {
      showToast(err.message || '重命名失败', true);
    }
  }

  function openDeleteModal(id) {
    const rec = state.recordings.find((r) => r.id === id);
    if (!rec) return;
    state.deletingId = id;
    modalDeleteDesc.textContent = `确定要删除「${rec.name}」吗？删除后本地数据将无法恢复。`;
    modalDelete.classList.remove('hidden');
  }

  function closeDeleteModal() {
    state.deletingId = null;
    modalDelete.classList.add('hidden');
  }

  async function confirmDelete() {
    const id = state.deletingId;
    if (!id) return;

    try {
      await VoiceDB.deleteRecording(id);

      if (state.previewingId === id) {
        clearPreviewPlayback();
      }
      if (state.decodedCache && state.decodedCache.id === id) {
        state.decodedCache = null;
      }

      const wasSelected = state.selectedId === id;
      state.recordings = state.recordings.filter((r) => r.id !== id);

      if (wasSelected) {
        if (state.runState !== 'idle') {
          stopLoop();
        }
        state.selectedId = state.recordings.length > 0 ? state.recordings[0].id : null;
        if (state.selectedId) {
          localStorage.setItem(STORAGE_KEYS.SELECTED_ID, state.selectedId);
        } else {
          localStorage.removeItem(STORAGE_KEYS.SELECTED_ID);
        }
        prepareWavInBackground();
      }

      closeDeleteModal();
      renderRecordingList();
      renderHeroPanel();
      showToast('录音已删除');
    } catch (err) {
      showToast(err.message || '删除失败', true);
    }
  }

  /* ==================== 间隔输入与顺序开关交互 ==================== */

  function syncTimeInputsFromState() {
    const mins = Math.floor(state.intervalSeconds / 60);
    const secs = state.intervalSeconds % 60;
    inputMinutes.value = String(mins);
    inputSeconds.value = String(secs).padStart(2, '0');
    renderPresetHighlight();
  }

  function commitTimeInputs(triggerPrepare = true) {
    let mins = parseInt(inputMinutes.value, 10);
    let secs = parseInt(inputSeconds.value, 10);
    if (!Number.isFinite(mins) || mins < 0) mins = 0;
    if (mins > 120) mins = 120;
    if (!Number.isFinite(secs) || secs < 0) secs = 0;
    if (secs > 59) {
      mins = Math.min(120, mins + Math.floor(secs / 60));
      secs = secs % 60;
    }

    let total = mins * 60 + secs;
    if (total < 1) {
      total = 1;
      mins = 0;
      secs = 1;
      showToast('循环间隔最短为 1 秒');
    } else if (total > 7200) {
      total = 7200;
      mins = 120;
      secs = 0;
      showToast('单次间隔最长支持 120 分钟');
    }

    state.intervalSeconds = total;
    localStorage.setItem(STORAGE_KEYS.INTERVAL_SEC, String(total));
    syncTimeInputsFromState();
    renderHeroPanel();

    if (triggerPrepare) {
      prepareWavInBackground();
    }
  }

  function applyIntervalSeconds(sec) {
    state.intervalSeconds = clampInterval(sec);
    localStorage.setItem(STORAGE_KEYS.INTERVAL_SEC, String(state.intervalSeconds));
    syncTimeInputsFromState();
    renderHeroPanel();
    prepareWavInBackground();
  }

  function applyOrderMode(mode) {
    const normalized = mode === 'wait-first' ? 'wait-first' : 'play-first';
    if (state.orderMode === normalized) return;
    state.orderMode = normalized;
    localStorage.setItem(STORAGE_KEYS.ORDER_MODE, normalized);
    renderOrderOptions();
    renderHeroPanel();
    prepareWavInBackground();
  }

  /* ==================== UI 渲染函数 ==================== */

  function renderPresetHighlight() {
    presetBtns.forEach((btn) => {
      const s = parseInt(btn.dataset.seconds, 10);
      btn.classList.toggle('active', s === state.intervalSeconds);
    });
  }

  function renderOrderOptions() {
    orderOptionBtns.forEach((btn) => {
      const active = btn.dataset.order === state.orderMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function renderRecordButton() {
    btnRecordToggle.classList.toggle('is-recording', state.isRecording);
    if (state.isRecording) {
      recordBtnText.textContent = '正在录音 · 点击停止';
      recordTimerEl.classList.remove('hidden');
    } else {
      recordBtnText.textContent = '点击开始新录音';
      recordTimerEl.classList.add('hidden');
    }
  }

  function renderHeroPanel() {
    const rec = getSelectedRecord();

    // 1. 状态胶囊
    runStatusPill.className = 'status-pill';
    if (state.runState === 'playing') {
      runStatusPill.classList.add('status-playing');
      runStatusLabel.textContent = '无限循环运行中';
    } else if (state.runState === 'paused') {
      runStatusPill.classList.add('status-paused');
      runStatusLabel.textContent = '已暂停循环';
    } else if (state.isPreparingWav) {
      runStatusPill.classList.add('status-preparing');
      runStatusLabel.textContent = '正在预合成音频流…';
    } else {
      runStatusPill.classList.add('status-idle');
      runStatusLabel.textContent = '待机就绪';
    }

    // 2. 右上角 WAV 体积与状态提示
    if (!rec) {
      wavReadyTag.textContent = '等待选择录音';
    } else if (state.isPreparingWav) {
      wavReadyTag.textContent = '16kHz WAV 合成中…';
    } else if (state.preparedWav.meta && state.preparedWav.meta.recId === rec.id) {
      wavReadyTag.textContent = `WAV 就绪 · ${formatBytes(state.preparedWav.meta.byteSize)}`;
    } else {
      wavReadyTag.textContent = '准备就绪';
    }

    // 3. 当前选中录音信息与摘要标签
    if (rec) {
      currentRecNameEl.textContent = rec.name;
      currentRecNameEl.classList.remove('empty');
    } else {
      currentRecNameEl.textContent = '尚未选择录音，请先在下方录制';
      currentRecNameEl.classList.add('empty');
    }

    summaryIntervalEl.textContent = `每 ${formatIntervalCN(state.intervalSeconds)} 循环`;
    summaryOrderEl.textContent =
      state.orderMode === 'play-first' ? '立即播放第一遍' : '先等待间隔再播放';

    // 4. 控制按钮切换
    if (state.runState === 'idle') {
      btnStartLoop.classList.remove('hidden');
      runningControls.classList.add('hidden');
      cycleProgressBox.classList.add('hidden');
      btnStartLoop.disabled = !rec;
    } else {
      btnStartLoop.classList.add('hidden');
      runningControls.classList.remove('hidden');

      if (state.runState === 'playing') {
        btnPauseResume.classList.remove('is-resume');
        pauseResumeIcon.textContent = '⏸';
        pauseResumeText.textContent = '暂停';
      } else {
        btnPauseResume.classList.add('is-resume');
        pauseResumeIcon.textContent = '▶';
        pauseResumeText.textContent = '继续循环';
      }
      updateCycleProgressOnce();
    }
  }

  function renderRecordingList() {
    recordingCountEl.textContent = `${state.recordings.length} 条本地保存`;

    if (state.recordings.length === 0) {
      recordingListEl.innerHTML = `
        <div class="empty-list-box">
          <p>暂无本地录音记录</p>
          <p style="margin-top:4px;font-size:0.78rem;color:#64748B;">点击上方红色大按钮录下一句提醒语，刷新或断网都不会丢失</p>
        </div>
      `;
      return;
    }

    recordingListEl.innerHTML = state.recordings
      .map((rec) => {
        const isSelected = rec.id === state.selectedId;
        const isPreviewing = rec.id === state.previewingId;
        const durStr = formatMMSS(Math.max(1, Math.round(rec.duration || 1)));
        const sizeStr = formatBytes(rec.size);
        const dateStr = formatDateShort(rec.createdAt);

        return `
          <div class="rec-item ${isSelected ? 'selected' : ''}" role="listitem" data-id="${escapeHtml(rec.id)}">
            <button type="button" class="rec-main-select" data-action="select" data-id="${escapeHtml(rec.id)}">
              <span class="rec-check" aria-hidden="true">✓</span>
              <div class="rec-info">
                <div class="rec-title-row">
                  <span class="rec-title">${escapeHtml(rec.name)}</span>
                </div>
                <div class="rec-meta">时长 ${durStr} · ${sizeStr} · ${dateStr}</div>
              </div>
            </button>
            <div class="rec-actions">
              <button
                type="button"
                class="rec-action-btn ${isPreviewing ? 'is-previewing' : ''}"
                data-action="preview"
                data-id="${escapeHtml(rec.id)}"
              >
                <span>${isPreviewing ? '⏹ 停止试听' : '🔈 试听'}</span>
              </button>
              <button
                type="button"
                class="rec-action-btn"
                data-action="rename"
                data-id="${escapeHtml(rec.id)}"
              >
                <span>✎ 重命名</span>
              </button>
              <button
                type="button"
                class="rec-action-btn danger"
                data-action="delete"
                data-id="${escapeHtml(rec.id)}"
              >
                <span>🗑 删除</span>
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /* ==================== 事件绑定 ==================== */

  function bindEvents() {
    // 主循环控制
    btnStartLoop.addEventListener('click', startLoopFromUserGesture);
    btnPauseResume.addEventListener('click', () => {
      if (state.runState === 'playing') {
        pauseLoop();
      } else {
        resumeLoop();
      }
    });
    btnStopLoop.addEventListener('click', stopLoop);

    // 分钟/秒钟输入框与步进按钮
    [inputMinutes, inputSeconds].forEach((input) => {
      input.addEventListener('focus', () => {
        input.select();
      });
      input.addEventListener('change', () => {
        commitTimeInputs(true);
      });
      input.addEventListener('blur', () => {
        commitTimeInputs(true);
      });
    });

    stepBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.stepTarget;
        const delta = parseInt(btn.dataset.delta, 10) || 0;
        let current = state.intervalSeconds;
        if (target === 'minutes') {
          current += delta * 60;
        } else {
          current += delta;
        }
        applyIntervalSeconds(Math.max(1, current));
      });
    });

    // 快捷预设按钮
    presetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const sec = parseInt(btn.dataset.seconds, 10);
        if (sec > 0) applyIntervalSeconds(sec);
      });
    });

    // 循环顺序选项
    orderOptionBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        applyOrderMode(btn.dataset.order);
      });
    });

    // 录音开关
    btnRecordToggle.addEventListener('click', toggleRecording);

    // 列表事件委托（选中、试听、重命名、删除）
    recordingListEl.addEventListener('click', (e) => {
      const actionBtn = e.target.closest('[data-action]');
      if (!actionBtn) return;
      const action = actionBtn.dataset.action;
      const id = actionBtn.dataset.id;
      if (!id) return;

      if (action === 'select') {
        selectRecording(id, true);
      } else if (action === 'preview') {
        togglePreviewRecording(id);
      } else if (action === 'rename') {
        openRenameModal(id);
      } else if (action === 'delete') {
        openDeleteModal(id);
      }
    });

    // 重命名弹窗
    btnRenameCancel.addEventListener('click', closeRenameModal);
    btnRenameConfirm.addEventListener('click', confirmRename);
    inputRename.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmRename();
      }
    });
    modalRename.addEventListener('click', (e) => {
      if (e.target === modalRename) closeRenameModal();
    });

    // 删除确认弹窗
    btnDeleteCancel.addEventListener('click', closeDeleteModal);
    btnDeleteConfirm.addEventListener('click', confirmDelete);
    modalDelete.addEventListener('click', (e) => {
      if (e.target === modalDelete) closeDeleteModal();
    });

    // 主屏幕引导提示关闭
    closeInstallTipBtn.addEventListener('click', () => {
      installTip.classList.add('hidden');
      localStorage.setItem(STORAGE_KEYS.DISMISS_TIP, '1');
    });

    // 锁屏唤醒回到前台时，立即校准一次进度条显示
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.runState !== 'idle') {
        updateCycleProgressOnce();
        if (state.runState === 'playing') {
          startCycleProgressAnimation();
        }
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
      window.addEventListener('load', () => {
        navigator.serviceWorker
          .register('./sw.js', { scope: './' })
          .then(() => {
            if (!isStandalone) {
              pwaStatusText.textContent = '离线缓存就绪';
            }
          })
          .catch(() => {});
      });
    }
  }

  /* ==================== 应用初始化 ==================== */

  async function initApp() {
    syncTimeInputsFromState();
    renderOrderOptions();
    renderRecordButton();
    bindEvents();
    bindMediaSessionHandlers();
    checkStandaloneAndServiceWorker();

    try {
      const records = await VoiceDB.getAllRecordings();
      state.recordings = records;

      // 校验上次选中的录音是否仍存在，不存在则默认选中第一条
      if (state.selectedId && !records.some((r) => r.id === state.selectedId)) {
        state.selectedId = null;
      }
      if (!state.selectedId && records.length > 0) {
        state.selectedId = records[0].id;
        localStorage.setItem(STORAGE_KEYS.SELECTED_ID, state.selectedId);
      }

      renderRecordingList();
      renderHeroPanel();

      // 页面加载后立即在后台预合成好当前选中录音的 WAV Blob URL，随时等待用户一键启动
      if (state.selectedId) {
        prepareWavInBackground();
      }
    } catch (err) {
      renderRecordingList();
      renderHeroPanel();
      showToast(err.message || '初始化本地数据库失败', true);
    }
  }

  initApp();
})();
