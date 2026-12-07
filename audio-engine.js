/**
 * audio-engine.js
 * iOS Safari 核心防坑音频引擎（零外部依赖）：
 * 1. Safari 录音格式动态检测（audio/mp4 优先，回退无参默认构造器）+ onstop 第一时间彻底释放麦克风轨道
 * 2. Web Audio 解码重采样为 16000Hz 单声道 16-bit PCM + 内存直接封装合法 RIFF WAV Blob（绕过 iOS 锁屏 30s 冻结定时器）
 * 3. 间隔静音段填充 ±2 随机微弱底噪抖动（约 -84 dBFS，严禁填纯 0），防止 iOS 后台声卡 / 蓝牙耳机休眠吞字
 * 4. 后台预合成 + 内联静音 Base64 WAV 同步手势解锁双保险 + navigator.audioSession.type = 'playback' 强制媒体外放声道
 * 5. 严格管理 URL.revokeObjectURL 防止内存泄漏 + MediaSession 锁屏灵动岛控制与 Canvas 代码生成图标支持
 */
(function (global) {
  'use strict';

  const TARGET_SAMPLE_RATE = 16000;
  const NUM_CHANNELS = 1;
  const BITS_PER_SAMPLE = 16;
  const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;

  // 检测当前硬件是否为小端序（iOS ARM64 / x86 均为 true）
  const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

  // 非零 ±2 底噪抖动查找表（均值 0，无直流偏置，峰值 2/32768 ≈ -84.29 dBFS，严格不含纯数字 0）
  const DITHER_LUT = [-2, -1, 1, 2];

  /**
   * 写入 ASCII 字符串到 DataView
   */
  function writeAscii(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  /**
   * 写入标准 44 字节 RIFF WAVE PCM 文件头（16000Hz, Mono, 16-bit LE）
   */
  function writeWavHeader(view, dataByteLength, sampleRate) {
    const byteRate = sampleRate * NUM_CHANNELS * BYTES_PER_SAMPLE;
    const blockAlign = NUM_CHANNELS * BYTES_PER_SAMPLE;

    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataByteLength, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);                // Subchunk1Size (16 for PCM)
    view.setUint16(20, 1, true);                 // AudioFormat (1 = Linear PCM)
    view.setUint16(22, NUM_CHANNELS, true);      // NumChannels (1 = Mono)
    view.setUint32(24, sampleRate, true);        // SampleRate (16000)
    view.setUint32(28, byteRate, true);          // ByteRate (32000)
    view.setUint16(32, blockAlign, true);        // BlockAlign (2)
    view.setUint16(34, BITS_PER_SAMPLE, true);   // BitsPerSample (16)
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataByteLength, true);    // Subchunk2Size
  }

  /**
   * 生成一段极短（0.08秒）含 ±2 底噪抖动的内联 Base64 WAV Data URI
   * 用于极端情况下后台预合成尚未完成时，在用户 click 事件中同步解锁 HTML5 <audio> 元素
   */
  function createUnlockSilentWavDataUri() {
    const sampleCount = 1280; // 0.08s @ 16000Hz
    const dataByteLength = sampleCount * BYTES_PER_SAMPLE;
    const buffer = new ArrayBuffer(44 + dataByteLength);
    const view = new DataView(buffer);
    writeWavHeader(view, dataByteLength, TARGET_SAMPLE_RATE);

    let rng = 0x2468ace1;
    for (let i = 0; i < sampleCount; i++) {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      view.setInt16(44 + i * 2, DITHER_LUT[rng & 3], true);
    }

    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return 'data:audio/wav;base64,' + global.btoa(binary);
  }

  const UNLOCK_WAV_DATA_URI = createUnlockSilentWavDataUri();

  /**
   * 强制切换 iOS AudioSession 到媒体外放模式（playback）
   * 确保静音拨片开启时仍正常外放，并脱离通话听筒声道获得系统媒体级锁屏保活权限
   */
  function enforcePlaybackAudioSession() {
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {
        // 忽略部分旧系统的只读异常
      }
    }
  }

  /**
   * 录音期间切换 AudioSession（可选辅助，录音停止后立即恢复 playback）
   */
  function setRecordAudioSession() {
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'play-and-record';
      } catch (_) {}
    }
  }

  /**
   * 纯 JS 降级重采样算法（多声道下混单声道 + 抗混叠区间均值/线性插值重采样至 16000Hz）
   * 当部分特殊环境 OfflineAudioContext 不支持 16000Hz 时提供兜底
   */
  function fallbackResampleToMono16k(audioBuffer, targetRate) {
    const numChannels = audioBuffer.numberOfChannels;
    const srcRate = audioBuffer.sampleRate;
    const srcLength = audioBuffer.length;
    const targetLength = Math.max(1, Math.round((srcLength * targetRate) / srcRate));

    // 先混合为单声道
    const monoSrc = new Float32Array(srcLength);
    if (numChannels === 1) {
      monoSrc.set(audioBuffer.getChannelData(0));
    } else {
      const scale = 1 / numChannels;
      for (let ch = 0; ch < numChannels; ch++) {
        const chData = audioBuffer.getChannelData(ch);
        for (let i = 0; i < srcLength; i++) {
          monoSrc[i] += chData[i] * scale;
        }
      }
    }

    if (srcRate === targetRate) {
      return monoSrc;
    }

    const out = new Float32Array(targetLength);
    const ratio = srcRate / targetRate;

    if (ratio > 1) {
      // 下采样：采用区间均值滤波防止高频混叠
      for (let i = 0; i < targetLength; i++) {
        const start = i * ratio;
        const end = start + ratio;
        const iStart = Math.floor(start);
        const iEnd = Math.min(srcLength - 1, Math.ceil(end));
        let sum = 0;
        let count = 0;
        for (let j = iStart; j <= iEnd; j++) {
          sum += monoSrc[j];
          count++;
        }
        out[i] = count > 0 ? sum / count : 0;
      }
    } else {
      // 上采样：线性插值
      for (let i = 0; i < targetLength; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const s0 = monoSrc[Math.min(idx, srcLength - 1)];
        const s1 = monoSrc[Math.min(idx + 1, srcLength - 1)];
        out[i] = s0 + (s1 - s0) * frac;
      }
    }
    return out;
  }

  /**
   * 使用 AudioContext.decodeAudioData 解码原始录音，并重采样转换为 16000Hz 单声道 Float32 PCM
   * 注意：传入 decodeAudioData 前必须 .slice(0) 复制一份 ArrayBuffer，防止原数据被 detach！
   */
  async function decodeToMono16k(rawArrayBuffer) {
    if (!rawArrayBuffer || rawArrayBuffer.byteLength === 0) {
      throw new Error('录音数据为空，无法解码');
    }

    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('当前浏览器不支持 Web Audio API');
    }

    const ctx = new AudioCtx();
    let decodedBuffer;
    try {
      const clonedBuffer = rawArrayBuffer.slice(0);
      decodedBuffer = await new Promise((resolve, reject) => {
        let settled = false;
        const onDone = (buf) => {
          if (!settled) {
            settled = true;
            resolve(buf);
          }
        };
        const onFail = (err) => {
          if (!settled) {
            settled = true;
            reject(err || new Error('音频解码失败，请重新录制一条语音'));
          }
        };
        try {
          const maybePromise = ctx.decodeAudioData(clonedBuffer, onDone, onFail);
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(onDone, onFail);
          }
        } catch (syncErr) {
          onFail(syncErr);
        }
      });
    } finally {
      // 解码完成后立即关闭临时 AudioContext，释放系统声道资源，绝不干扰 HTML5 <audio> 后台播放
      try {
        if (ctx.state !== 'closed') {
          await ctx.close();
        }
      } catch (_) {}
    }

    const duration = decodedBuffer.duration;
    const targetLength = Math.max(1, Math.ceil(duration * TARGET_SAMPLE_RATE));
    const OfflineCtx = global.OfflineAudioContext || global.webkitOfflineAudioContext;

    if (OfflineCtx) {
      try {
        const offlineCtx = new OfflineCtx(1, targetLength, TARGET_SAMPLE_RATE);
        const source = offlineCtx.createBufferSource();
        source.buffer = decodedBuffer;
        source.connect(offlineCtx.destination);
        source.start(0);
        const rendered = await offlineCtx.startRendering();
        // 复制出独立的 Float32Array 供内存复用
        const samples = new Float32Array(rendered.getChannelData(0));
        return {
          samples,
          sampleRate: TARGET_SAMPLE_RATE,
          duration: samples.length / TARGET_SAMPLE_RATE
        };
      } catch (_) {
        // 降级到纯 JS 重采样
      }
    }

    const fallbackSamples = fallbackResampleToMono16k(decodedBuffer, TARGET_SAMPLE_RATE);
    return {
      samples: fallbackSamples,
      sampleRate: TARGET_SAMPLE_RATE,
      duration: fallbackSamples.length / TARGET_SAMPLE_RATE
    };
  }

  /**
   * 在内存中将【16kHz 单声道录音样本】与【指定秒数的 ±2 底噪静音段】拼接并直接编码为合法 .wav Blob
   * @param {Float32Array} voiceSamples - 16000Hz 单声道浮点样本 (-1.0 ~ 1.0)
   * @param {number} intervalSeconds - 循环间隔秒数（>= 1）
   * @param {'play-first'|'wait-first'} orderMode - 循环顺序
   */
  function buildLoopWavBlob(voiceSamples, intervalSeconds, orderMode) {
    const safeIntervalSec = Math.max(1, Number(intervalSeconds) || 60);
    const voiceLen = voiceSamples.length;
    const silenceLen = Math.max(1, Math.round(safeIntervalSec * TARGET_SAMPLE_RATE));
    const totalSamples = voiceLen + silenceLen;
    const dataByteLength = totalSamples * BYTES_PER_SAMPLE;

    // 一次性分配最终 WAV 连续内存块（44字节头 + 16-bit PCM 数据），零额外拷贝
    const wavBuffer = new ArrayBuffer(44 + dataByteLength);
    const headerView = new DataView(wavBuffer);
    writeWavHeader(headerView, dataByteLength, TARGET_SAMPLE_RATE);

    const playFirst = orderMode !== 'wait-first';
    const voiceOffset = playFirst ? 0 : silenceLen;
    const silenceOffset = playFirst ? voiceLen : 0;

    // 对录音首尾 8ms (128 样本) 做极轻微平滑包络，消除拼接点直流跳变咔哒声
    const fadeLen = Math.min(128, Math.floor(voiceLen / 4));

    // 快速伪随机种子用于生成 [-2, -1, 1, 2] 防休眠微弱底噪抖动
    let rng = ((Date.now() & 0xffffffff) ^ 0x9e3779b9) >>> 0 || 0x13579bdf;

    if (IS_LITTLE_ENDIAN) {
      // iOS / ARM64 / x86 直接通过 Int16Array 视图高速写入
      const pcm16 = new Int16Array(wavBuffer, 44, totalSamples);

      // 1) 写入录音 PCM 段（若采样量化后恰好为 0，同样注入 ±1 微抖动避免任何连续全零帧）
      for (let i = 0; i < voiceLen; i++) {
        let s = voiceSamples[i];
        if (i < fadeLen) {
          s *= i / fadeLen;
        } else if (i >= voiceLen - fadeLen && fadeLen > 0) {
          s *= (voiceLen - 1 - i) / fadeLen;
        }
        if (s > 1) s = 1;
        else if (s < -1) s = -1;

        let intVal = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        if (intVal === 0) {
          rng ^= rng << 13;
          rng ^= rng >>> 17;
          rng ^= rng << 5;
          intVal = (rng & 1) ? 1 : -1;
        }
        pcm16[voiceOffset + i] = intVal;
      }

      // 2) 写入间隔静音段：严格填入 ±2 非零随机底噪抖动（-2, -1, 1, 2，约 -84 dBFS）
      const silenceEnd = silenceOffset + silenceLen;
      for (let i = silenceOffset; i < silenceEnd; i++) {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        pcm16[i] = DITHER_LUT[rng & 3];
      }
    } else {
      // 大端序架构安全兜底
      for (let i = 0; i < voiceLen; i++) {
        let s = voiceSamples[i];
        if (i < fadeLen) s *= i / fadeLen;
        else if (i >= voiceLen - fadeLen && fadeLen > 0) s *= (voiceLen - 1 - i) / fadeLen;
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        let intVal = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        if (intVal === 0) {
          rng ^= rng << 13;
          rng ^= rng >>> 17;
          rng ^= rng << 5;
          intVal = (rng & 1) ? 1 : -1;
        }
        headerView.setInt16(44 + (voiceOffset + i) * 2, intVal, true);
      }
      const silenceEnd = silenceOffset + silenceLen;
      for (let i = silenceOffset; i < silenceEnd; i++) {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        headerView.setInt16(44 + i * 2, DITHER_LUT[rng & 3], true);
      }
    }

    const wavBlob = new Blob([wavBuffer], { type: 'audio/wav' });
    return {
      blob: wavBlob,
      byteSize: 44 + dataByteLength,
      voiceDuration: voiceLen / TARGET_SAMPLE_RATE,
      intervalDuration: silenceLen / TARGET_SAMPLE_RATE,
      totalDuration: totalSamples / TARGET_SAMPLE_RATE,
      orderMode: playFirst ? 'play-first' : 'wait-first'
    };
  }

  /**
   * Safari 兼容麦克风录音控制器
   * 严格遵循：
   * - 动态检测 MediaRecorder.isTypeSupported('audio/mp4')，不支持则使用无参默认构造器
   * - onstop 第一时间执行 stream.getTracks().forEach(t => t.stop()) 彻底关闭麦克风轨道！
   */
  class SafariRecorder {
    constructor() {
      this.stream = null;
      this.recorder = null;
      this.chunks = [];
      this.isRecording = false;
      this.startTime = 0;
    }

    async start() {
      if (this.isRecording) return;

      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        throw new Error('无法访问麦克风：请确认使用 HTTPS 链接或添加到主屏幕后打开');
      }
      if (typeof global.MediaRecorder === 'undefined') {
        throw new Error('当前 iOS 版本不支持 MediaRecorder 录音接口');
      }

      setRecordAudioSession();

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });

      this.stream = stream;
      this.chunks = [];

      let recorder;
      try {
        if (
          typeof MediaRecorder.isTypeSupported === 'function' &&
          MediaRecorder.isTypeSupported('audio/mp4')
        ) {
          recorder = new MediaRecorder(stream, { mimeType: 'audio/mp4' });
        } else {
          recorder = new MediaRecorder(stream);
        }
      } catch (err) {
        // 构造异常时第一时间释放麦克风轨道
        stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
        enforcePlaybackAudioSession();
        throw err;
      }

      this.recorder = recorder;
      this.isRecording = true;
      this.startTime = performance.now();

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          this.chunks.push(event.data);
        }
      };

      try {
        recorder.start();
      } catch (err) {
        stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
        this.recorder = null;
        this.isRecording = false;
        enforcePlaybackAudioSession();
        throw err;
      }
    }

    stop() {
      return new Promise((resolve, reject) => {
        const recorder = this.recorder;
        const stream = this.stream;

        if (!recorder || !this.isRecording) {
          if (stream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;
          enforcePlaybackAudioSession();
          reject(new Error('当前没有正在进行的录音'));
          return;
        }

        recorder.onstop = async () => {
          // 【极其重要】第一时间彻底关闭所有麦克风轨道！
          // 防止 iOS 卡在通话声道（PlayAndRecord）导致后续顶部听筒小声与锁屏中断
          if (stream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;

          // 立即切回媒体外放声道
          enforcePlaybackAudioSession();

          try {
            const actualMimeType =
              (recorder.mimeType && recorder.mimeType.trim()) ||
              (this.chunks[0] && this.chunks[0].type) ||
              'audio/mp4';

            const blob = new Blob(this.chunks, { type: actualMimeType });
            this.chunks = [];

            if (blob.size === 0) {
              reject(new Error('未采集到有效音频数据，请重试'));
              return;
            }

            const arrayBuffer = await blob.arrayBuffer();
            // 顺带解码校验并获取精确秒数与 16kHz 缓存样本
            const decoded = await decodeToMono16k(arrayBuffer);

            resolve({
              arrayBuffer,
              mimeType: actualMimeType,
              size: arrayBuffer.byteLength,
              duration: decoded.duration,
              samples16k: decoded.samples
            });
          } catch (err) {
            reject(err);
          }
        };

        recorder.onerror = (event) => {
          if (stream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;
          this.chunks = [];
          enforcePlaybackAudioSession();
          reject((event && event.error) || new Error('录音过程中发生错误'));
        };

        try {
          if (recorder.state !== 'inactive') {
            recorder.stop();
          } else {
            stream.getTracks().forEach((t) => t.stop());
            this.stream = null;
            this.recorder = null;
            this.isRecording = false;
            enforcePlaybackAudioSession();
            reject(new Error('录音器已处于停止状态'));
          }
        } catch (err) {
          if (stream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;
          enforcePlaybackAudioSession();
          reject(err);
        }
      });
    }

    forceAbort() {
      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
      }
      if (this.recorder && this.recorder.state !== 'inactive') {
        try {
          this.recorder.onstop = null;
          this.recorder.stop();
        } catch (_) {}
      }
      this.stream = null;
      this.recorder = null;
      this.chunks = [];
      this.isRecording = false;
      enforcePlaybackAudioSession();
    }
  }

  /**
   * 代码生成 Canvas 应用图标（PNG DataURL）
   * 既可用于 MediaSession 锁屏封面内存兜底，也用于动态校验图标
   */
  let cachedCanvasIconUrl = null;
  function getGeneratedAppIconDataUrl(size = 256) {
    if (cachedCanvasIconUrl && size === 256) return cachedCanvasIconUrl;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const s = size / 512;

      // 背景渐变
      const bg = ctx.createLinearGradient(0, 0, size, size);
      bg.addColorStop(0, '#141E30');
      bg.addColorStop(1, '#090C15');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, size, size);

      // 循环光环双弧
      const ring = ctx.createLinearGradient(96 * s, 96 * s, 416 * s, 416 * s);
      ring.addColorStop(0, '#34D399');
      ring.addColorStop(0.5, '#10B981');
      ring.addColorStop(1, '#06B6D4');

      ctx.strokeStyle = ring;
      ctx.lineWidth = 26 * s;
      ctx.lineCap = 'round';

      ctx.beginPath();
      ctx.arc(256 * s, 256 * s, 140 * s, (-163 * Math.PI) / 180, (-28 * Math.PI) / 180);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(256 * s, 256 * s, 140 * s, (17 * Math.PI) / 180, (152 * Math.PI) / 180);
      ctx.stroke();

      // 箭头
      ctx.fillStyle = '#10B981';
      ctx.beginPath();
      ctx.moveTo(398 * s, 216 * s);
      ctx.lineTo(344 * s, 196 * s);
      ctx.lineTo(386 * s, 158 * s);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = '#34D399';
      ctx.beginPath();
      ctx.moveTo(114 * s, 296 * s);
      ctx.lineTo(168 * s, 316 * s);
      ctx.lineTo(126 * s, 354 * s);
      ctx.closePath();
      ctx.fill();

      // 中央声波胶囊条
      const wave = ctx.createLinearGradient(0, 172 * s, 0, 340 * s);
      wave.addColorStop(0, '#FFFFFF');
      wave.addColorStop(1, '#A7F3D0');
      ctx.fillStyle = wave;

      const bars = [
        [180, 228, 20, 56],
        [214, 196, 20, 120],
        [246, 172, 20, 168],
        [278, 204, 20, 104],
        [312, 232, 20, 48]
      ];
      for (const [bx, by, bw, bh] of bars) {
        const rx = bx * s;
        const ry = by * s;
        const rw = bw * s;
        const rh = bh * s;
        const r = rw / 2;
        ctx.beginPath();
        ctx.moveTo(rx + r, ry);
        ctx.arcTo(rx + rw, ry, rx + rw, ry + rh, r);
        ctx.arcTo(rx + rw, ry + rh, rx, ry + rh, r);
        ctx.arcTo(rx, ry + rh, rx, ry, r);
        ctx.arcTo(rx, ry, rx + rw, ry, r);
        ctx.closePath();
        ctx.fill();
      }

      const dataUrl = canvas.toDataURL('image/png');
      if (size === 256) cachedCanvasIconUrl = dataUrl;
      return dataUrl;
    } catch (_) {
      return './icons/icon-192.png';
    }
  }

  global.AudioEngine = {
    TARGET_SAMPLE_RATE,
    UNLOCK_WAV_DATA_URI,
    enforcePlaybackAudioSession,
    decodeToMono16k,
    buildLoopWavBlob,
    SafariRecorder,
    getGeneratedAppIconDataUrl
  };
})(window);
