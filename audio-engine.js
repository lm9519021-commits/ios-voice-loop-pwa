/**
 * audio-engine.js
 * iOS Safari 核心防坑音频引擎（零外部依赖）：
 * 1. Safari 录音格式动态检测（audio/mp4 优先，回退无参默认构造器）+ onstop 第一时间彻底释放麦克风轨道
 * 2. Web Audio 解码重采样为 16000Hz 单声道 16-bit PCM（控制内存体积，1 分钟约 1.83MB）
 * 3. 支持单条精确拼接 & 多条不同时间提醒并发合奏：
 *    - 全部静音段严格填入 ±2 非零随机底噪抖动（-2,-1,1,2，约 -84 dBFS，绝不含纯数字 0）防 iOS 锁屏/蓝牙休眠吞字
 *    - 多条提醒在同一时刻触发时自动顺延 0.25s 错峰播报，语音清晰不重叠
 *    - 多条并发周期设 30 分钟安全内存上限（约 57MB），彻底杜绝 iPhone Safari OOM
 * 4. 内联静音解锁 Base64 WAV + navigator.audioSession.type = 'playback' 强制媒体外放声道
 */
(function (global) {
  'use strict';

  const TARGET_SAMPLE_RATE = 16000;
  const NUM_CHANNELS = 1;
  const BITS_PER_SAMPLE = 16;
  const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;

  // 多条不同时间并发开启时的安全最大周期上限（30 分钟 ≈ 57.6MB），保护 iOS 浏览器内存不溢出
  const MAX_MULTI_CYCLE_SEC = 1800;

  // 检测当前硬件是否为小端序（iOS ARM64 / x86 均为 true）
  const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

  // 非零 ±2 底噪抖动查找表（均值 0，无直流偏置，峰值 2/32768 ≈ -84.29 dBFS，严格不含纯数字 0）
  const DITHER_LUT = [-2, -1, 1, 2];

  function gcd(a, b) {
    let x = Math.abs(Math.round(a)) || 1;
    let y = Math.abs(Math.round(b)) || 1;
    while (y !== 0) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x;
  }

  function lcm(a, b) {
    const x = Math.max(1, Math.round(a));
    const y = Math.max(1, Math.round(b));
    return (x / gcd(x, y)) * y;
  }

  function writeAscii(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  function writeWavHeader(view, dataByteLength, sampleRate) {
    const byteRate = sampleRate * NUM_CHANNELS * BYTES_PER_SAMPLE;
    const blockAlign = NUM_CHANNELS * BYTES_PER_SAMPLE;

    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataByteLength, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, NUM_CHANNELS, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, BITS_PER_SAMPLE, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataByteLength, true);
  }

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

  function enforcePlaybackAudioSession() {
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {}
    }
  }

  function setRecordAudioSession() {
    if ('audioSession' in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = 'play-and-record';
      } catch (_) {}
    }
  }

  function fallbackResampleToMono16k(audioBuffer, targetRate) {
    const numChannels = audioBuffer.numberOfChannels;
    const srcRate = audioBuffer.sampleRate;
    const srcLength = audioBuffer.length;
    const targetLength = Math.max(1, Math.round((srcLength * targetRate) / srcRate));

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

    if (srcRate === targetRate) return monoSrc;

    const out = new Float32Array(targetLength);
    const ratio = srcRate / targetRate;
    if (ratio > 1) {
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
        const samples = new Float32Array(rendered.getChannelData(0));
        return {
          samples,
          sampleRate: TARGET_SAMPLE_RATE,
          duration: samples.length / TARGET_SAMPLE_RATE
        };
      } catch (_) {}
    }

    const fallbackSamples = fallbackResampleToMono16k(decodedBuffer, TARGET_SAMPLE_RATE);
    return {
      samples: fallbackSamples,
      sampleRate: TARGET_SAMPLE_RATE,
      duration: fallbackSamples.length / TARGET_SAMPLE_RATE
    };
  }

  /**
   * 写入一段语音样本到 16-bit PCM 目标位置（含首尾 8ms 平滑淡入淡出 & 防纯 0 微抖动）
   */
  function writeVoiceSegmentToPcm(targetPcm, targetDataView, offsetSample, voiceSamples, rngState) {
    const voiceLen = voiceSamples.length;
    const fadeLen = Math.min(128, Math.floor(voiceLen / 4));
    let rng = rngState;

    if (targetPcm) {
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
        targetPcm[offsetSample + i] = intVal;
      }
    } else {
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
        targetDataView.setInt16(44 + (offsetSample + i) * 2, intVal, true);
      }
    }
    return rng;
  }

  /**
   * 填充一段非零 ±2 随机微弱底噪抖动（-2, -1, 1, 2，约 -84 dBFS，严禁填纯 0）
   */
  function fillDitherNoise(targetPcm, targetDataView, startSample, endSample, rngState) {
    let rng = rngState;
    if (targetPcm) {
      for (let i = startSample; i < endSample; i++) {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        targetPcm[i] = DITHER_LUT[rng & 3];
      }
    } else {
      for (let i = startSample; i < endSample; i++) {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        targetDataView.setInt16(44 + i * 2, DITHER_LUT[rng & 3], true);
      }
    }
    return rng;
  }

  /**
   * 单条提醒快速精确拼接 WAV Blob（兼容旧接口并作为单开最优路径）
   */
  function buildLoopWavBlob(voiceSamples, intervalSeconds, orderMode, metaInfo) {
    const safeIntervalSec = Math.max(1, Number(intervalSeconds) || 60);
    const voiceLen = voiceSamples.length;
    const silenceLen = Math.max(1, Math.round(safeIntervalSec * TARGET_SAMPLE_RATE));
    const totalSamples = voiceLen + silenceLen;
    const dataByteLength = totalSamples * BYTES_PER_SAMPLE;

    const wavBuffer = new ArrayBuffer(44 + dataByteLength);
    const headerView = new DataView(wavBuffer);
    writeWavHeader(headerView, dataByteLength, TARGET_SAMPLE_RATE);

    const playFirst = orderMode !== 'wait-first';
    const voiceOffset = playFirst ? 0 : silenceLen;
    const silenceOffset = playFirst ? voiceLen : 0;

    let rng = ((Date.now() & 0xffffffff) ^ 0x9e3779b9) >>> 0 || 0x13579bdf;
    const pcm16 = IS_LITTLE_ENDIAN ? new Int16Array(wavBuffer, 44, totalSamples) : null;

    rng = writeVoiceSegmentToPcm(pcm16, headerView, voiceOffset, voiceSamples, rng);
    rng = fillDitherNoise(pcm16, headerView, silenceOffset, silenceOffset + silenceLen, rng);

    const startSec = voiceOffset / TARGET_SAMPLE_RATE;
    const voiceDur = voiceLen / TARGET_SAMPLE_RATE;
    const totalDur = totalSamples / TARGET_SAMPLE_RATE;

    return {
      blob: new Blob([wavBuffer], { type: 'audio/wav' }),
      byteSize: 44 + dataByteLength,
      totalDuration: totalDur,
      voiceDuration: voiceDur,
      intervalDuration: silenceLen / TARGET_SAMPLE_RATE,
      orderMode: playFirst ? 'play-first' : 'wait-first',
      isMulti: false,
      isWindowCapped: false,
      lcmSec: safeIntervalSec,
      timeline: [
        {
          id: metaInfo ? metaInfo.id : 'single',
          name: metaInfo ? metaInfo.name : '提醒录音',
          startSec,
          endSec: startSec + voiceDur
        }
      ]
    };
  }

  /**
   * 统一多路/单路循环提醒 WAV 合成器：
   * @param {Array<{id:string, name:string, samples:Float32Array, intervalSeconds:number, orderMode:'play-first'|'wait-first'}>} activeItems
   * - 1 条开启：直接走单条精确拼接（支持最长 120 分钟）
   * - ≥2 条同时开启：自动计算公倍数周期，预填全段 ±2 底噪，按各自时间轴排布并做 0.25s 防撞车顺延
   */
  function buildMultiLoopWavBlob(activeItems) {
    if (!Array.isArray(activeItems) || activeItems.length === 0) {
      throw new Error('请至少开启一条提醒录音');
    }

    if (activeItems.length === 1) {
      const item = activeItems[0];
      return buildLoopWavBlob(item.samples, item.intervalSeconds, item.orderMode, {
        id: item.id,
        name: item.name
      });
    }

    // 多条不同时间并发：计算各条周期最小公倍数
    const periods = activeItems.map((it) => {
      const voiceSec = Math.ceil(it.samples.length / TARGET_SAMPLE_RATE);
      return Math.max(1, Math.round(it.intervalSeconds || 60), voiceSec + 1);
    });

    let cycleLcm = periods[0];
    let exceededCap = false;
    for (let i = 1; i < periods.length; i++) {
      cycleLcm = lcm(cycleLcm, periods[i]);
      if (cycleLcm > MAX_MULTI_CYCLE_SEC) {
        exceededCap = true;
        break;
      }
    }

    const cycleSec = exceededCap ? MAX_MULTI_CYCLE_SEC : Math.max(2, cycleLcm);
    const totalSamples = Math.round(cycleSec * TARGET_SAMPLE_RATE);
    const dataByteLength = totalSamples * BYTES_PER_SAMPLE;

    // 1. 分配单份 WAV 内存，先将全段填充 ±2 防休眠微弱底噪（绝不含任何纯 0）
    const wavBuffer = new ArrayBuffer(44 + dataByteLength);
    const headerView = new DataView(wavBuffer);
    writeWavHeader(headerView, dataByteLength, TARGET_SAMPLE_RATE);

    let rng = ((Date.now() & 0xffffffff) ^ 0x5f3759df) >>> 0 || 0x24681357;
    const pcm16 = IS_LITTLE_ENDIAN ? new Int16Array(wavBuffer, 44, totalSamples) : null;
    rng = fillDitherNoise(pcm16, headerView, 0, totalSamples, rng);

    // 2. 收集本大周期内所有提醒的理论触发事件点
    const rawEvents = [];
    for (let idx = 0; idx < activeItems.length; idx++) {
      const item = activeItems[idx];
      const periodSec = periods[idx];
      const voiceLen = item.samples.length;
      const playFirst = item.orderMode !== 'wait-first';

      if (playFirst) {
        for (let t = 0; t < cycleSec; t += periodSec) {
          rawEvents.push({
            id: item.id,
            name: item.name,
            orderIndex: idx,
            triggerSample: Math.round(t * TARGET_SAMPLE_RATE),
            samples: item.samples
          });
        }
      } else {
        for (let t = periodSec; t <= cycleSec; t += periodSec) {
          let triggerSample = Math.round(t * TARGET_SAMPLE_RATE);
          // 若恰好落在周期尾端，前移刚好能完整播完本句录音
          if (triggerSample + voiceLen > totalSamples) {
            triggerSample = Math.max(0, totalSamples - voiceLen);
          }
          rawEvents.push({
            id: item.id,
            name: item.name,
            orderIndex: idx,
            triggerSample,
            samples: item.samples
          });
        }
      }
    }

    // 按触发时间升序排序，同时刻按列表顺序排布
    rawEvents.sort((a, b) => a.triggerSample - b.triggerSample || a.orderIndex - b.orderIndex);

    // 3. 写入语音段（若两条语音时间撞车，自动顺延 0.25s 依次清晰播报，绝不叠音糊成一团）
    const gapSamples = Math.round(0.25 * TARGET_SAMPLE_RATE);
    let nextFreeSample = 0;
    const timeline = [];

    for (const ev of rawEvents) {
      const voiceLen = ev.samples.length;
      let startSample = Math.max(ev.triggerSample, nextFreeSample);
      if (startSample + voiceLen > totalSamples) {
        // 避免越界截断：若尾部剩余空间不足，跳过末尾溢出事件（下轮 0s 会立刻再触发）
        continue;
      }

      rng = writeVoiceSegmentToPcm(pcm16, headerView, startSample, ev.samples, rng);
      timeline.push({
        id: ev.id,
        name: ev.name,
        startSec: startSample / TARGET_SAMPLE_RATE,
        endSec: (startSample + voiceLen) / TARGET_SAMPLE_RATE
      });
      nextFreeSample = startSample + voiceLen + gapSamples;
    }

    return {
      blob: new Blob([wavBuffer], { type: 'audio/wav' }),
      byteSize: 44 + dataByteLength,
      totalDuration: totalSamples / TARGET_SAMPLE_RATE,
      voiceDuration: timeline.reduce((acc, ev) => acc + (ev.endSec - ev.startSec), 0),
      intervalDuration: cycleSec,
      orderMode: 'multi',
      isMulti: true,
      isWindowCapped: exceededCap,
      lcmSec: exceededCap ? MAX_MULTI_CYCLE_SEC : cycleLcm,
      timeline
    };
  }

  /**
   * Safari 兼容麦克风录音控制器
   * - 动态检测 MediaRecorder.isTypeSupported('audio/mp4')，不支持则无参默认构造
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
          if (stream) stream.getTracks().forEach((t) => t.stop());
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;
          enforcePlaybackAudioSession();
          reject(new Error('当前没有正在进行的录音'));
          return;
        }

        recorder.onstop = async () => {
          // 【极其重要】第一时间彻底关闭所有麦克风轨道，退出通话声道！
          if (stream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;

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
          if (stream) stream.getTracks().forEach((t) => t.stop());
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
          if (stream) stream.getTracks().forEach((t) => t.stop());
          this.stream = null;
          this.recorder = null;
          this.isRecording = false;
          enforcePlaybackAudioSession();
          reject(err);
        }
      });
    }

    forceAbort() {
      if (this.stream) stream.getTracks().forEach((t) => t.stop());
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

  let cachedCanvasIconUrl = null;
  function getGeneratedAppIconDataUrl(size = 256) {
    if (cachedCanvasIconUrl && size === 256) return cachedCanvasIconUrl;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const s = size / 512;

      const bg = ctx.createLinearGradient(0, 0, size, size);
      bg.addColorStop(0, '#141E30');
      bg.addColorStop(1, '#090C15');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, size, size);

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
    MAX_MULTI_CYCLE_SEC,
    UNLOCK_WAV_DATA_URI,
    enforcePlaybackAudioSession,
    decodeToMono16k,
    buildLoopWavBlob,
    buildMultiLoopWavBlob,
    SafariRecorder,
    getGeneratedAppIconDataUrl
  };
})(window);
