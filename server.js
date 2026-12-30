require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const ffmpeg = require('fluent-ffmpeg');
const OpenAI = require('openai');

const { countTokens } = require('gpt-tokenizer/encoding/o200k_base');
const { splitSrt, estimate, usageCost } = require('./translation-cost');
const {
  isMacOS,
  getAppleStatus,
  transcribeWithAppleSpeech,
  translateWithAppleTranslation,
  translateWithAppleIntelligence,
} = require('./apple-bridge');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const ENV_PATH = path.join(__dirname, '.env');

// Mutable API clients — rebuilt when keys change
let openai = createOpenAIClient();
let xai = createXAIClient();
let groq = createGroqClient();
let fireworksV3 = createFireworksV3Client();
let fireworksV3Turbo = createFireworksV3TurboClient();

function createOpenAIClient() {
  return new OpenAI({ apiKey: process.env.OPENAI_API_KEY || 'missing' });
}
function createXAIClient() {
  return new OpenAI({ apiKey: process.env.XAI_API_KEY || 'missing', baseURL: 'https://api.x.ai/v1' });
}
function createGroqClient() {
  return new OpenAI({ apiKey: process.env.GROQ_API_KEY || 'missing', baseURL: 'https://api.groq.com/openai/v1' });
}
function createFireworksV3Client() {
  return new OpenAI({ apiKey: process.env.FIREWORKS_API_KEY || 'missing', baseURL: 'https://audio-prod.api.fireworks.ai/v1' });
}
function createFireworksV3TurboClient() {
  return new OpenAI({ apiKey: process.env.FIREWORKS_API_KEY || 'missing', baseURL: 'https://audio-turbo.api.fireworks.ai/v1' });
}
function reloadClients() {
  const envContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf-8') : '';
  for (const line of envContent.split('\n')) {
    const m = line.match(/^\s*([\w]+)\s*=\s*(.*)\s*$/);
    if (m) process.env[m[1]] = m[2];
  }
  openai = createOpenAIClient();
  xai = createXAIClient();
  groq = createGroqClient();
  fireworksV3 = createFireworksV3Client();
  fireworksV3Turbo = createFireworksV3TurboClient();
}

// Mask key for display: show first 8 + last 4
function maskKey(key) {
  if (!key || key === 'missing') return '';
  if (key.length <= 16) return '****';
  return key.slice(0, 8) + '****' + key.slice(-4);
}

function settingsPayload() {
  return {
    openaiKey: maskKey(process.env.OPENAI_API_KEY),
    xaiKey: maskKey(process.env.XAI_API_KEY),
    groqKey: maskKey(process.env.GROQ_API_KEY),
    fireworksKey: maskKey(process.env.FIREWORKS_API_KEY),
    hasOpenai: !!(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== 'missing'),
    hasXai: !!(process.env.XAI_API_KEY && process.env.XAI_API_KEY !== 'missing'),
    hasGroq: !!(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== 'missing'),
    hasFireworks: !!(process.env.FIREWORKS_API_KEY && process.env.FIREWORKS_API_KEY !== 'missing'),
  };
}

// API: Get current keys (masked)
app.get('/api/settings', (req, res) => res.json(settingsPayload()));

// API: Save keys
app.post('/api/settings', (req, res) => {
  const { openaiKey, xaiKey, groqKey, fireworksKey } = req.body;

  let envMap = {};
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf-8').split('\n')) {
      const m = line.match(/^\s*([\w]+)\s*=\s*(.*)\s*$/);
      if (m) envMap[m[1]] = m[2];
    }
  }

  if (openaiKey && !openaiKey.includes('****')) envMap['OPENAI_API_KEY'] = openaiKey.trim();
  if (xaiKey && !xaiKey.includes('****')) envMap['XAI_API_KEY'] = xaiKey.trim();
  if (groqKey && !groqKey.includes('****')) envMap['GROQ_API_KEY'] = groqKey.trim();
  if (fireworksKey && !fireworksKey.includes('****')) envMap['FIREWORKS_API_KEY'] = fireworksKey.trim();

  const content = Object.entries(envMap).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(ENV_PATH, content, 'utf-8');
  reloadClients();

  res.json({ ok: true, ...settingsPayload() });
});

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.ts', '.mts', '.mpg', '.mpeg']);
const SRT_EXT = '.srt';

// Available Whisper (transcription) models.
// audioBitrate / sampleRate control ffmpeg audio extraction quality.
// maxBytes is the per-request size limit; below this, we send the whole audio in one shot (no chunking).
const WHISPER_MODELS = [
  ...(isMacOS ? [
    { id: 'apple-speech',              name: 'Apple Speech (macOS 本機・免費・直接) ★推薦', provider: 'apple-speech', audioFormat: 'wav', sampleRate: 16000, maxBytes: 10 * 1024 * 1024 * 1024 },
  ] : []),
  { id: 'gpt-transcribe',              name: 'GPT Transcribe',              provider: 'openai',    audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'grok-stt',                    name: 'Grok STT (xAI)',              provider: 'xai-stt',   audioBitrate: '192k', sampleRate: 24000, maxBytes: 480 * 1024 * 1024 },
  { id: 'gpt-4o-transcribe-diarize',   name: 'GPT-4o Transcribe Diarize',   provider: 'openai',    audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'gpt-4o-transcribe',           name: 'GPT-4o Transcribe',           provider: 'openai',    audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'gpt-4o-mini-transcribe',      name: 'GPT-4o Mini Transcribe',      provider: 'openai',    audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'fireworks-whisper-v3',        name: 'Fireworks Whisper V3',        provider: 'fireworks', audioBitrate: '192k', sampleRate: 24000, maxBytes: 900 * 1024 * 1024 },
  { id: 'fireworks-whisper-v3-turbo',  name: 'Fireworks Whisper V3 Turbo',  provider: 'fireworks', audioBitrate: '192k', sampleRate: 24000, maxBytes: 900 * 1024 * 1024 },
  { id: 'whisper-large-v3',            name: 'Whisper Large V3',            provider: 'groq',      audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'whisper-large-v3-turbo',      name: 'Whisper Large V3 Turbo',      provider: 'groq',      audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
  { id: 'whisper-1',                   name: 'Whisper-1 (large-v2)',        provider: 'openai',    audioBitrate: '96k',  sampleRate: 16000, maxBytes:  24 * 1024 * 1024 },
];

// xAI STT returns full language names — map back to 2-letter codes for our LANG_MAP
const XAI_LANG_NAME_TO_CODE = {
  japanese: 'ja', english: 'en', chinese: 'zh', korean: 'ko',
  french: 'fr', german: 'de', spanish: 'es', italian: 'it',
  portuguese: 'pt', russian: 'ru', arabic: 'ar', thai: 'th',
};

// Available translation models
const TRANSLATION_MODELS = [
  ...(isMacOS ? [
    { id: 'apple-translation',  name: 'Apple Translation (macOS 本機・免費・直接) ★推薦',  provider: 'apple-translation' },
    { id: 'apple-intelligence', name: 'Apple Intelligence (macOS 本機・免費・文雅)', provider: 'apple-intelligence' },
  ] : []),
  { id: 'grok-4.6', name: 'Grok 4.6 ★最新', provider: 'xai', reasoningEffort: 'low' },
  { id: 'grok-4.5', name: 'Grok 4.5', provider: 'xai', reasoningEffort: 'low' },
  { id: 'grok-4.3', name: 'Grok 4.3', provider: 'xai' },
  { id: 'grok-4.20-0309-non-reasoning', name: 'Grok 4.20', provider: 'xai' },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.5', name: 'GPT-5.5', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.4', name: 'GPT-5.4', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-5.4-nano', name: 'GPT-5.4 Nano', provider: 'openai', reasoningEffort: 'low' },
  { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', provider: 'openai' },
  { id: 'gpt-4.1-nano', name: 'GPT-4.1 Nano', provider: 'openai' },
  { id: 'gpt-4.1', name: 'GPT-4.1', provider: 'openai' },
  { id: 'gpt-4o-mini', name: 'GPT-4o Mini', provider: 'openai' },
  { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' },
];

// SSE clients keyed by sessionId
const sessions = new Map();

// Language code to Chinese label mapping
const LANG_MAP = {
  ja: '日語', en: '英語', ko: '韓語', zh: '中文', fr: '法語',
  de: '德語', es: '西班牙語', it: '義大利語', pt: '葡萄牙語',
  ru: '俄語', ar: '阿拉伯語', hi: '印地語', th: '泰語',
  vi: '越南語', id: '印尼語', ms: '馬來語', tl: '菲律賓語',
  nl: '荷蘭語', pl: '波蘭語', tr: '土耳其語', uk: '烏克蘭語',
  cs: '捷克語', sv: '瑞典語', da: '丹麥語', fi: '芬蘭語',
  el: '希臘語', he: '希伯來語', hu: '匈牙利語', no: '挪威語',
  ro: '羅馬尼亞語', sk: '斯洛伐克語', bg: '保加利亞語',
  hr: '克羅埃西亞語', lt: '立陶宛語', lv: '拉脫維亞語',
  et: '愛沙尼亞語', sl: '斯洛維尼亞語', mt: '馬耳他語',
};

function sendProgress(sessionId, fileIndex, data) {
  const session = sessions.get(sessionId);
  if (!session) return;
  const { clients, latest } = session;
  latest.set(fileIndex, { ...latest.get(fileIndex), fileIndex, ...data });
  const msg = JSON.stringify({ fileIndex, ...data });
  clients.forEach(res => res.write(`data: ${msg}\n\n`));
}

function getAudioDuration(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      resolve(metadata.format.duration);
    });
  });
}

function extractAudio(videoPath, outputPath, sessionId, fileIndex, audioBitrate = '96k', sampleRate = 16000, audioFormat = 'mp3') {
  return new Promise((resolve, reject) => {
    sendProgress(sessionId, fileIndex, { stage: '拆解聲音中', percent: 5 });
    const { spawn } = require('child_process');
    const args = audioFormat === 'wav'
      ? ['-i', videoPath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 'wav', '-y', outputPath]
      : ['-i', videoPath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-ab', audioBitrate, '-f', 'mp3', '-y', outputPath];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      // Parse duration/time for progress
      const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+)/);
      const timeMatch = stderr.match(/time=(\d+):(\d+):(\d+)/g);
      if (durMatch && timeMatch) {
        const durSec = +durMatch[1] * 3600 + +durMatch[2] * 60 + +durMatch[3];
        const last = timeMatch[timeMatch.length - 1];
        const tm = last.match(/time=(\d+):(\d+):(\d+)/);
        if (tm && durSec > 0) {
          const curSec = +tm[1] * 3600 + +tm[2] * 60 + +tm[3];
          const pct = Math.min(Math.round((curSec / durSec) * 18) + 2, 20);
          sendProgress(sessionId, fileIndex, { stage: '拆解聲音中', percent: pct });
        }
      }
    });

    proc.on('close', (code) => {
      // Check if the output file was actually created and has content
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
        sendProgress(sessionId, fileIndex, { stage: '拆解聲音中', percent: 20 });
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
      }
    });

    proc.on('error', (err) => reject(new Error(`ffmpeg spawn error: ${err.message}`)));
  });
}

async function splitAudio(audioPath, tempDir, maxBytes = 24 * 1024 * 1024) {
  const stat = fs.statSync(audioPath);

  // If audio fits within the model's per-request limit, send it whole — no splitting.
  if (stat.size <= maxBytes) {
    return [{ path: audioPath, startTime: 0 }];
  }

  const duration = await getAudioDuration(audioPath);
  const numChunks = Math.ceil(stat.size / maxBytes);
  const chunkDuration = duration / numChunks;
  const chunks = [];

  for (let i = 0; i < numChunks; i++) {
    const startTime = i * chunkDuration;
    const chunkPath = path.join(tempDir, `chunk_${i}.mp3`);
    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const proc = spawn('ffmpeg', [
        '-i', audioPath, '-ss', String(startTime), '-t', String(chunkDuration),
        '-y', chunkPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', d => stderr += d);
      proc.on('close', () => {
        if (fs.existsSync(chunkPath) && fs.statSync(chunkPath).size > 0) resolve();
        else reject(new Error(`chunk split failed: ${stderr.slice(-300)}`));
      });
      proc.on('error', e => reject(e));
    });
    chunks.push({ path: chunkPath, startTime });
  }

  return chunks;
}

// Find suspicious silent gaps in the segment list and re-transcribe those slices.
// STT engines (especially Whisper) sometimes skip whole 30-second windows when confidence is low,
// leaving long unexplained silences. We re-extract each gap with a small context buffer and
// transcribe it again, then merge any new segments back into the timeline.
async function fillTranscriptionGaps({
  segments, audioPath, audioDuration, whisperModel, sourceLanguage,
  sessionId, fileIndex, tempDir, basePercent = 70, endPercent = 78,
}) {
  const MIN_GAP_SECONDS = 10;
  const BUFFER_SECONDS = 2;

  // Sort by start time
  segments.sort((a, b) => a.start - b.start);

  // Detect gaps (between segments, plus head & tail of the audio)
  const gaps = [];
  let cursor = 0;
  for (const seg of segments) {
    if (seg.start - cursor > MIN_GAP_SECONDS) {
      gaps.push({ start: cursor, end: seg.start });
    }
    cursor = Math.max(cursor, seg.end);
  }
  if (audioDuration - cursor > MIN_GAP_SECONDS) {
    gaps.push({ start: cursor, end: audioDuration });
  }

  if (gaps.length === 0) return segments;

  sendProgress(sessionId, fileIndex, {
    stage: `補洞中 (${gaps.length} 段可疑空白)`, percent: basePercent,
  });

  const { spawn } = require('child_process');
  const newSegments = [];

  for (let i = 0; i < gaps.length; i++) {
    const gap = gaps[i];
    const sliceStart = Math.max(0, gap.start - BUFFER_SECONDS);
    const sliceEnd = Math.min(audioDuration, gap.end + BUFFER_SECONDS);
    const sliceExt = path.extname(audioPath) || '.mp3';
    const slicePath = path.join(tempDir, `gap_${i}${sliceExt}`);

    // Extract the gap audio
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', [
          '-i', audioPath, '-ss', String(sliceStart), '-t', String(sliceEnd - sliceStart),
          '-y', slicePath,
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
        proc.on('close', () => {
          if (fs.existsSync(slicePath) && fs.statSync(slicePath).size > 0) resolve();
          else reject(new Error('gap slice failed'));
        });
        proc.on('error', reject);
      });

      // Re-transcribe the slice
      const result = await transcribeChunk(slicePath, whisperModel, sourceLanguage);
      if (result.segments) {
        for (const s of result.segments) {
          const absStart = s.start + sliceStart;
          const absEnd = s.end + sliceStart;
          // Only keep segments that fall inside the real gap (drop content from the buffer overlap)
          if (absStart >= gap.start - 0.5 && absEnd <= gap.end + 0.5 && s.text.trim()) {
            newSegments.push({ start: absStart, end: absEnd, text: s.text });
          }
        }
      }
    } catch (e) {
      console.error(`Gap ${i} (${gap.start.toFixed(1)}s-${gap.end.toFixed(1)}s) re-transcribe failed:`, e.message);
    }

    const pct = basePercent + Math.round(((i + 1) / gaps.length) * (endPercent - basePercent));
    sendProgress(sessionId, fileIndex, { stage: `補洞中 (${i + 1}/${gaps.length})`, percent: pct });
  }

  return [...segments, ...newSegments].sort((a, b) => a.start - b.start);
}

// Re-group word-level timestamps into sentence segments at punctuation boundaries
function regroupWordsToSegments(words, maxDuration = 8) {
  if (!words || words.length === 0) return [];
  const segments = [];
  let cur = [];

  for (const w of words) {
    cur.push(w);
    const wordText = (w.word || w.text || '').trim();
    const duration = cur[cur.length - 1].end - cur[0].start;
    const endsWithPunct = /[。！？!?.]$/.test(wordText);
    if (endsWithPunct || duration >= maxDuration) {
      segments.push({
        start: cur[0].start,
        end: cur[cur.length - 1].end,
        text: cur.map(x => x.word || x.text || '').join('').trim(),
      });
      cur = [];
    }
  }
  if (cur.length > 0) {
    segments.push({
      start: cur[0].start,
      end: cur[cur.length - 1].end,
      text: cur.map(x => x.word || x.text || '').join('').trim(),
    });
  }
  return segments;
}

async function transcribeChunk(chunkPath, whisperModel, sourceLanguage) {
  const modelDef = WHISPER_MODELS.find(m => m.id === whisperModel);

  // macOS native SpeechAnalyzer / SpeechTranscriber (on-device, word-level timestamps)
  if (modelDef && modelDef.provider === 'apple-speech') {
    return transcribeWithAppleSpeech(chunkPath, sourceLanguage);
  }

  // xAI Grok STT — custom endpoint, returns word-level timestamps natively
  if (modelDef && modelDef.provider === 'xai-stt') {
    const fileBuffer = fs.readFileSync(chunkPath);
    const form = new FormData();
    form.append('file', new Blob([fileBuffer], { type: 'audio/mpeg' }), path.basename(chunkPath));
    if (sourceLanguage && sourceLanguage !== 'auto') form.append('language', sourceLanguage);

    const resp = await fetch('https://api.x.ai/v1/stt', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.XAI_API_KEY}` },
      body: form,
    });
    if (!resp.ok) throw new Error(`Grok STT error ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();

    const words = (data.words || []).map(w => ({ word: w.text, start: w.start, end: w.end }));
    const detectedCode = data.language
      ? (XAI_LANG_NAME_TO_CODE[data.language.toLowerCase()] || data.language.toLowerCase().slice(0, 2))
      : (sourceLanguage !== 'auto' ? sourceLanguage : null);

    return {
      segments: words.length > 0
        ? regroupWordsToSegments(words)
        : [{ start: 0, end: data.duration || 30, text: data.text || '' }],
      language: detectedCode,
    };
  }

  // Fireworks: use verbose_json + word-level timestamps for accurate per-sentence segmentation
  if (modelDef && modelDef.provider === 'fireworks') {
    const client = (whisperModel === 'fireworks-whisper-v3-turbo') ? fireworksV3Turbo : fireworksV3;
    const fileStream = fs.createReadStream(chunkPath);
    // Use whisperx-pyannet VAD (more permissive than silero — fewer false negatives on quiet speech)
    // and temperature fallback so low-confidence segments retry instead of being dropped silently.
    const params = {
      file: fileStream,
      model: 'whisper-v3',
      response_format: 'verbose_json',
      timestamp_granularities: ['word'],
      vad_model: 'whisperx-pyannet',
      temperature: '0.0,0.2,0.4,0.6,0.8,1.0',
    };
    if (sourceLanguage && sourceLanguage !== 'auto') params.language = sourceLanguage;
    const response = await client.audio.transcriptions.create(params);
    const words = response.words || response.segments?.flatMap(s => s.words || []) || [];
    return {
      segments: regroupWordsToSegments(words),
      language: response.language || (sourceLanguage !== 'auto' ? sourceLanguage : null),
    };
  }

  if (modelDef && modelDef.provider === 'openai') {
    return transcribeOpenAIFamily(chunkPath, whisperModel, sourceLanguage);
  }

  // Groq Whisper
  const fileStream = fs.createReadStream(chunkPath);
  const params = {
    file: fileStream,
    model: whisperModel || 'whisper-1',
    response_format: 'verbose_json',
    timestamp_granularities: ['segment'],
  };
  if (sourceLanguage && sourceLanguage !== 'auto') params.language = sourceLanguage;
  return await groq.audio.transcriptions.create(params);
}

function languageFromTranscription(response, sourceLanguage) {
  if (sourceLanguage && sourceLanguage !== 'auto') return sourceLanguage;
  if (response.language) {
    const lang = String(response.language).toLowerCase();
    return XAI_LANG_NAME_TO_CODE[lang] || lang.slice(0, 2);
  }
  const code = response.languages?.[0]?.code;
  return code ? String(code).toLowerCase().slice(0, 2) : null;
}

// gpt-transcribe / gpt-4o-transcribe don't return word timestamps (whisper-1 only).
// Fall back to sentence splits distributed across the clip duration.
function segmentsFromPlainText(text, duration) {
  const clean = normalizeWhisperText(text || '');
  const dur = Math.max(Number(duration) || 0, 0.5);
  if (!clean) return [{ start: 0, end: dur, text: '' }];

  const sentences = [];
  let cur = '';
  for (const ch of clean) {
    cur += ch;
    if ('。！？!?.'.includes(ch) && cur.trim().length > 1) {
      sentences.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) sentences.push(cur.trim());

  const totalChars = sentences.reduce((n, s) => n + s.length, 0) || 1;
  let t = 0;
  return sentences.map((s, i) => {
    const start = t;
    t += (s.length / totalChars) * dur;
    return { start, end: i === sentences.length - 1 ? dur : t, text: s };
  });
}

async function transcribeOpenAIFamily(chunkPath, whisperModel, sourceLanguage) {
  const duration = await getAudioDuration(chunkPath);

  if (whisperModel === 'gpt-4o-transcribe-diarize') {
    const params = {
      file: fs.createReadStream(chunkPath),
      model: whisperModel,
      response_format: 'diarized_json',
      chunking_strategy: 'auto',
    };
    if (sourceLanguage && sourceLanguage !== 'auto') params.language = sourceLanguage;
    const response = await openai.audio.transcriptions.create(params);
    const segments = (response.segments || []).map(s => ({
      start: s.start, end: s.end, text: s.text,
    }));
    return {
      segments: segments.length ? segments : segmentsFromPlainText(response.text, duration),
      language: languageFromTranscription(response, sourceLanguage),
    };
  }

  if (whisperModel === 'whisper-1') {
    const params = {
      file: fs.createReadStream(chunkPath),
      model: 'whisper-1',
      response_format: 'verbose_json',
      timestamp_granularities: ['segment'],
    };
    if (sourceLanguage && sourceLanguage !== 'auto') params.language = sourceLanguage;
    const response = await openai.audio.transcriptions.create(params);
    return {
      segments: response.segments?.length
        ? response.segments
        : segmentsFromPlainText(response.text, response.duration || duration),
      language: languageFromTranscription(response, sourceLanguage),
    };
  }

  // gpt-transcribe, gpt-4o-transcribe, gpt-4o-mini-transcribe
  const fileBuffer = fs.readFileSync(chunkPath);
  const buildForm = (withVerbose) => {
    const form = new FormData();
    form.append('file', new Blob([fileBuffer], { type: 'audio/mpeg' }), path.basename(chunkPath));
    form.append('model', whisperModel);
    if (withVerbose) form.append('response_format', 'verbose_json');
    if (sourceLanguage && sourceLanguage !== 'auto') {
      if (whisperModel === 'gpt-transcribe') form.append('languages[]', sourceLanguage);
      else form.append('language', sourceLanguage);
    }
    return form;
  };

  let resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: buildForm(true),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    if (resp.status !== 400 || !/verbose_json|response_format|timestamp/i.test(errText)) {
      throw new Error(`OpenAI transcription error ${resp.status}: ${errText}`);
    }
    resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: buildForm(false),
    });
    if (!resp.ok) throw new Error(`OpenAI transcription error ${resp.status}: ${await resp.text()}`);
  }
  const response = await resp.json();
  const wordSegs = response.words?.length ? regroupWordsToSegments(response.words) : [];
  const segs = response.segments?.length ? response.segments : wordSegs;
  return {
    segments: segs.length ? segs : segmentsFromPlainText(response.text, response.duration || duration),
    language: languageFromTranscription(response, sourceLanguage),
  };
}

// Whisper tokenizer inserts spaces between every CJK token — remove them
function normalizeWhisperText(text) {
  // Collapse multiple spaces to one
  text = text.replace(/\s+/g, ' ').trim();
  // Remove spaces between CJK characters (covers も、な、で、す etc.)
  let prev;
  do {
    prev = text;
    text = text.replace(/([\u3000-\u9FFF\uFF00-\uFFEF])\s+([\u3000-\u9FFF\uFF00-\uFFEF])/g, '$1$2');
  } while (text !== prev);
  // Remove space before/after ASCII punctuation when surrounded by CJK
  text = text.replace(/([\u3000-\u9FFF\uFF00-\uFFEF])\s+([.!?,;:])/g, '$1$2');
  text = text.replace(/([.!?,;:])\s+([\u3000-\u9FFF\uFF00-\uFFEF])/g, '$1$2');
  return text;
}

// Split long segments (e.g. 30-second Fireworks blocks) at sentence boundaries.
// Timestamps are distributed proportionally by character count.
function splitLongSegments(segments, maxDuration = 7) {
  const result = [];
  for (const seg of segments) {
    const duration = seg.end - seg.start;
    const text = normalizeWhisperText(seg.text);

    if (duration <= maxDuration) {
      result.push({ ...seg, text });
      continue;
    }

    // Split at Japanese / ASCII sentence-ending punctuation
    const sentences = [];
    let cur = '';
    for (let i = 0; i < text.length; i++) {
      cur += text[i];
      if ('。！？!?.'.includes(text[i]) && cur.trim().length > 1) {
        // Skip trailing spaces after punctuation
        while (i + 1 < text.length && text[i + 1] === ' ') i++;
        sentences.push(cur.trim());
        cur = '';
      }
    }
    if (cur.trim()) sentences.push(cur.trim());

    if (sentences.length <= 1) {
      result.push({ ...seg, text });
      continue;
    }

    // Distribute time proportionally by character count
    const totalChars = sentences.reduce((sum, s) => sum + s.length, 0);
    let start = seg.start;
    for (const sentence of sentences) {
      const proportion = sentence.length / totalChars;
      const end = Math.min(start + duration * proportion, seg.end);
      result.push({ start, end, text: sentence });
      start = end;
    }
  }
  return result;
}

function formatSrtTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.round((seconds % 1) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function buildSrt(segments) {
  let srt = '';
  segments.forEach((seg, i) => {
    srt += `${i + 1}\n`;
    srt += `${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n`;
    srt += `${normalizeWhisperText(seg.text)}\n\n`;
  });
  return srt;
}

// Get the right API client for a model
function getClientForModel(modelId) {
  const modelDef = TRANSLATION_MODELS.find(m => m.id === modelId);
  return (modelDef && modelDef.provider === 'openai') ? openai : xai;
}

// Target language config
const TARGET_LANG_CONFIG = {
  'zh-TW': { name: '繁體中文', fileSuffix: '中文(繁體)', prompt: '繁體中文' },
  'zh-CN': { name: '简体中文', fileSuffix: '中文(简体)', prompt: '简体中文' },
  en:       { name: 'English', fileSuffix: 'English', prompt: 'English' },
  ja:       { name: '日本語', fileSuffix: '日語', prompt: '日本語' },
  ko:       { name: '한국어', fileSuffix: '韓語', prompt: '한국어 (Korean)' },
};

function buildTranslationParams(model, messages) {
  const modelDef = TRANSLATION_MODELS.find(m => m.id === model);
  const params = { model, messages };
  if (modelDef && modelDef.reasoningEffort) {
    params.reasoning_effort = modelDef.reasoningEffort;
  } else {
    params.temperature = 0;
  }
  return params;
}

function translationMessages(tlConf, batch) {
  const SYSTEM_MSG = `你是專業字幕翻譯員。任務：將 SRT 字幕的文字部分全部翻譯成【${tlConf.prompt}】。\n規則：\n1. 序號與時間軸一字不動保留\n2. 每一條字幕的文字必須翻譯成${tlConf.prompt}，禁止保留原文語言\n3. 直接輸出完整 SRT，不加任何說明或前言`;
  return [
    { role: 'system', content: SYSTEM_MSG },
    { role: 'user', content: `請將以下所有字幕翻譯成${tlConf.prompt}：\n\n${batch}` },
  ];
}

// Estimate locally, without submitting subtitles to a provider.
app.post('/api/estimate', async (req, res) => {
  const { tasks, model, targetLang, whisperModel = isMacOS ? 'apple-speech' : 'gpt-transcribe' } = req.body;
  if (!Array.isArray(tasks) || !TRANSLATION_MODELS.some(m => m.id === model)) {
    return res.status(400).json({ error: 'Invalid tasks or model' });
  }
  const lang = TARGET_LANG_CONFIG[targetLang] || TARGET_LANG_CONFIG['zh-TW'];
  const overhead = translationMessages(lang, '').reduce((n, m) => n + countTokens(m.content), 12);
  const estimates = [];
  for (const task of tasks) {
    try {
      const { type, filePath } = task;
      const ext = path.extname(filePath).toLowerCase();
      if (type === 'srt' && ext === SRT_EXT) {
        estimates.push(estimate(model, overhead, await fs.promises.readFile(filePath, 'utf8')));
      } else if (type === 'video' && VIDEO_EXTS.has(ext)) {
        estimates.push(estimate(model, overhead, null, await getAudioDuration(filePath), whisperModel));
      } else {
        estimates.push(null);
      }
    } catch {
      estimates.push(null);
    }
  }
  res.json({ estimates });
});

async function translateSrt(srtContent, model, targetLang, sessionId, fileIndex, percentStart, percentEnd, sourceLang = null) {
  const modelDef = TRANSLATION_MODELS.find(m => m.id === model);
  const lang = TARGET_LANG_CONFIG[targetLang] || TARGET_LANG_CONFIG['zh-TW'];

  if (modelDef && modelDef.provider === 'apple-translation') {
    return translateWithAppleTranslation(srtContent, targetLang, sourceLang, (completed, total) => {
      sendProgress(sessionId, fileIndex, {
        stage: `翻譯成${lang.name}中 (${completed}/${total})`,
        percent: percentStart + Math.round((completed / total) * (percentEnd - percentStart)),
        cost: { model, input: 0, cached: 0, output: 0, usd: 0, measured: completed, total },
      });
    });
  }

  if (modelDef && modelDef.provider === 'apple-intelligence') {
    return translateWithAppleIntelligence(srtContent, model, lang.prompt, (completed, total, cost) => {
      sendProgress(sessionId, fileIndex, {
        stage: `翻譯成${lang.name}中 (${completed}/${total})`,
        percent: percentStart + Math.round((completed / total) * (percentEnd - percentStart)),
        cost,
      });
    });
  }

  const client = getClientForModel(model);
  const batches = splitSrt(srtContent);
  const cost = { model, input: 0, cached: 0, output: 0, usd: 0, measured: 0, total: batches.length };
  let completed = 0;
  const results = await Promise.allSettled(batches.map(async batch => {
    try {
      const response = await client.chat.completions.create(
        buildTranslationParams(model, translationMessages(lang, batch)), { timeout: 5 * 60 * 1000 });
      const usage = usageCost(model, response.usage);
      if (usage) {
        for (const field of ['input', 'cached', 'output', 'usd']) cost[field] += usage[field];
        cost.measured++;
      }
      return response.choices[0].message.content.trim();
    } finally {
      completed++;
      sendProgress(sessionId, fileIndex, {
        stage: `翻譯成${lang.name}中 (${completed}/${batches.length})`,
        percent: percentStart + Math.round(completed / batches.length * (percentEnd - percentStart)),
        cost: { ...cost },
      });
    }
  }));
  const failed = results.find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map(r => r.value).join('\n\n');
}

// Process a single video file (full pipeline)
async function processVideoFile(filePath, model, targetLang, whisperModel, sessionId, fileIndex, sourceLanguage) {
  const tempDir = path.join(__dirname, 'temp', uuidv4());
  fs.mkdirSync(tempDir, { recursive: true });

  const baseName = path.basename(filePath, path.extname(filePath));
  const outputDir = path.dirname(filePath);

  try {
    // Look up audio quality + size limit for the chosen model
    const modelDef = WHISPER_MODELS.find(m => m.id === whisperModel) || {};
    const audioBitrate = modelDef.audioBitrate || '96k';
    const sampleRate = modelDef.sampleRate || 16000;
    const audioFormat = modelDef.audioFormat || 'mp3';
    const maxBytes = modelDef.maxBytes || 24 * 1024 * 1024;

    // Step 1: Extract audio at the model's preferred quality
    const audioPath = path.join(tempDir, `audio.${audioFormat}`);
    await extractAudio(filePath, audioPath, sessionId, fileIndex, audioBitrate, sampleRate, audioFormat);

    // Step 2: Split only if the audio exceeds the model's per-request size limit
    sendProgress(sessionId, fileIndex, { stage: '拆解聲音中', percent: 22 });
    const chunks = await splitAudio(audioPath, tempDir, maxBytes);

    // Step 3: Transcribe in parallel
    sendProgress(sessionId, fileIndex, { stage: '聽寫語音中', percent: 25 });
    const totalChunks = chunks.length;
    let completedChunks = 0;

    const transcriptionPromises = chunks.map(async (chunk) => {
      const result = await transcribeChunk(chunk.path, whisperModel, sourceLanguage);
      completedChunks++;
      const pct = 25 + Math.round((completedChunks / totalChunks) * 45);
      sendProgress(sessionId, fileIndex, { stage: '聽寫語音中', percent: pct });
      return { ...result, offsetTime: chunk.startTime };
    });

    const transcriptions = await Promise.all(transcriptionPromises);

    // Step 4: Merge segments. Honor user's source language selection over API's detection.
    let allSegments = [];
    let detectedLang = (sourceLanguage && sourceLanguage !== 'auto') ? sourceLanguage : 'en';
    for (const trans of transcriptions) {
      if (trans.language && (!sourceLanguage || sourceLanguage === 'auto')) {
        detectedLang = trans.language;
      }
      if (trans.segments) {
        for (const seg of trans.segments) {
          allSegments.push({
            start: seg.start + trans.offsetTime,
            end: seg.end + trans.offsetTime,
            text: seg.text,
          });
        }
      }
    }

    // Step 4.5: Re-segment long blocks at sentence boundaries
    allSegments = splitLongSegments(allSegments);

    // Step 4.7: Detect silent gaps > 10s and re-transcribe them (STT engines often
    // skip whole windows when confidence is low — this catches those misses).
    try {
      const audioDuration = await getAudioDuration(audioPath);
      allSegments = await fillTranscriptionGaps({
        segments: allSegments, audioPath, audioDuration,
        whisperModel, sourceLanguage, sessionId, fileIndex, tempDir,
        basePercent: 70, endPercent: 76,
      });
    } catch (e) {
      console.error('Gap-fill skipped:', e.message);
    }

    // Step 5: Save original SRT
    const srtContent = buildSrt(allSegments);
    const langLabel = LANG_MAP[detectedLang] || detectedLang;
    const originalSrtPath = path.join(outputDir, `${baseName}-${langLabel}.srt`);
    fs.writeFileSync(originalSrtPath, srtContent, 'utf-8');
    sendProgress(sessionId, fileIndex, { stage: '聽寫語音中', percent: 78, detectedLang: langLabel });

    // Step 6: Translate
    const tlConf = TARGET_LANG_CONFIG[targetLang] || TARGET_LANG_CONFIG['zh-TW'];
    sendProgress(sessionId, fileIndex, { stage: `翻譯成${tlConf.name}中`, percent: 80 });
    const translatedSrt = await translateSrt(srtContent, model, targetLang, sessionId, fileIndex, 80, 95, detectedLang);
    const translatedSrtPath = path.join(outputDir, `${baseName}-${tlConf.fileSuffix}.srt`);
    fs.writeFileSync(translatedSrtPath, translatedSrt, 'utf-8');

    sendProgress(sessionId, fileIndex, {
      stage: '完成',
      percent: 100,
      savedFiles: [originalSrtPath, translatedSrtPath],
    });
  } catch (err) {
    console.error(`Error processing ${filePath}:`, err);
    sendProgress(sessionId, fileIndex, { stage: `錯誤: ${err.message}`, percent: -1 });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// Infer source language code from SRT filename suffix (e.g. "video-日語.srt" -> "ja")
function inferLangFromSrtName(baseName) {
  const m = baseName.match(/-([^-]+)$/);
  if (!m) return null;
  const suffix = m[1];
  for (const [code, conf] of Object.entries(TARGET_LANG_CONFIG)) {
    if (conf.fileSuffix === suffix) return code;
  }
  for (const [code, label] of Object.entries(LANG_MAP)) {
    if (label === suffix) return code;
  }
  return null;
}

// Translate an existing SRT file only
async function translateSrtFile(srtPath, model, targetLang, sessionId, fileIndex) {
  const baseName = path.basename(srtPath, '.srt');
  const inferredSourceLang = inferLangFromSrtName(baseName);
  // Strip existing language suffix if present (e.g. "video-日語" -> "video")
  const cleanBase = baseName.replace(/-[^-]+$/, '');
  const outputDir = path.dirname(srtPath);

  try {
    sendProgress(sessionId, fileIndex, { stage: '讀取 SRT 中', percent: 5 });
    const srtContent = fs.readFileSync(srtPath, 'utf-8');

    const tlConf = TARGET_LANG_CONFIG[targetLang] || TARGET_LANG_CONFIG['zh-TW'];
    sendProgress(sessionId, fileIndex, { stage: `翻譯成${tlConf.name}中`, percent: 10 });
    const translatedSrt = await translateSrt(srtContent, model, targetLang, sessionId, fileIndex, 10, 95, inferredSourceLang);

    const translatedSrtPath = path.join(outputDir, `${cleanBase}-${tlConf.fileSuffix}.srt`);
    fs.writeFileSync(translatedSrtPath, translatedSrt, 'utf-8');

    sendProgress(sessionId, fileIndex, {
      stage: '完成',
      percent: 100,
      savedFiles: [translatedSrtPath],
    });
  } catch (err) {
    console.error(`Error translating ${srtPath}:`, err);
    sendProgress(sessionId, fileIndex, { stage: `錯誤: ${err.message}`, percent: -1 });
  }
}

// API: Native OS directory picker
app.post('/api/pick-directory', async (req, res) => {
  const { execFile } = require('child_process');
  const platform = process.platform;

  if (platform === 'darwin') {
    // macOS: use osascript to open Finder folder picker
    const script = 'set theFolder to POSIX path of (choose folder with prompt "選擇影片目錄")\nreturn theFolder';
    execFile('osascript', ['-e', script], { timeout: 120000 }, (err, stdout) => {
      if (err) return res.json({ cancelled: true });
      const dir = stdout.trim().replace(/\/$/, '');
      res.json({ dirPath: dir });
    });
  } else if (platform === 'win32') {
    // Windows: use PowerShell folder picker
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select video directory'; if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath } else { '' }`;
    execFile('powershell', ['-Command', ps], { timeout: 120000 }, (err, stdout) => {
      if (err || !stdout.trim()) return res.json({ cancelled: true });
      res.json({ dirPath: stdout.trim() });
    });
  } else {
    // Linux: try zenity
    execFile('zenity', ['--file-selection', '--directory', '--title=Select video directory'], { timeout: 120000 }, (err, stdout) => {
      if (err || !stdout.trim()) return res.json({ cancelled: true });
      res.json({ dirPath: stdout.trim() });
    });
  }
});

// API: Get available translation models
app.get('/api/models', (req, res) => {
  res.json({ models: TRANSLATION_MODELS, whisperModels: WHISPER_MODELS });
});

// API: Check macOS native Apple Speech / Translation / Intelligence availability
app.get('/api/apple/status', async (req, res) => {
  if (!isMacOS) return res.json({ supported: false });
  const status = await getAppleStatus(req.query.refresh === '1');
  res.json({ supported: true, ...status });
});

// API: Scan directory for video + SRT files
app.post('/api/scan', (req, res) => {
  const { dirPath } = req.body;
  if (!dirPath) return res.status(400).json({ error: '未提供目錄路徑' });

  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) return res.status(400).json({ error: '目錄不存在' });
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) return res.status(400).json({ error: '路徑不是目錄' });

  const allFiles = fs.readdirSync(resolved);

  const videoNames = allFiles.filter(f => VIDEO_EXTS.has(path.extname(f).toLowerCase()));
  const srtNames = allFiles.filter(f => path.extname(f).toLowerCase() === SRT_EXT);

  // Build a Set of SRT basenames for quick lookup
  const srtSet = new Set(srtNames.map(f => f));

  // Group: each video with its matching SRTs
  const groups = videoNames.map(vName => {
    const base = path.basename(vName, path.extname(vName));
    const matchedSrts = srtNames.filter(s => {
      const srtBase = path.basename(s, '.srt');
      return srtBase === base || srtBase.startsWith(base + '-') || srtBase.startsWith(base + '.');
    });
    return {
      video: {
        name: vName,
        path: path.join(resolved, vName),
        size: fs.statSync(path.join(resolved, vName)).size,
      },
      srts: matchedSrts.map(s => ({
        name: s,
        path: path.join(resolved, s),
        size: fs.statSync(path.join(resolved, s)).size,
      })),
    };
  });

  // Orphan SRTs (not matching any video)
  const matchedSrtNames = new Set(groups.flatMap(g => g.srts.map(s => s.name)));
  const orphanSrts = srtNames
    .filter(s => !matchedSrtNames.has(s))
    .map(s => ({
      name: s,
      path: path.join(resolved, s),
      size: fs.statSync(path.join(resolved, s)).size,
    }));

  res.json({ dirPath: resolved, groups, orphanSrts });
});

function playCompletionSound(allFailed = false) {
  if (!isMacOS) return false;
  const soundPath = allFailed
    ? '/System/Library/Sounds/Basso.aiff'
    : '/System/Library/Sounds/Glass.aiff';
  if (!fs.existsSync(soundPath)) return false;
  try {
    const { spawn } = require('child_process');
    const proc = spawn('afplay', [soundPath], { stdio: 'ignore', detached: true });
    proc.on('error', () => {});
    proc.unref();
    return true;
  } catch {
    return false;
  }
}

// API: Start processing (video full pipeline or SRT translate-only)
app.post('/api/process', async (req, res) => {
  const { tasks, model, targetLang, whisperModel, sourceLanguage } = req.body;
  if (!tasks || !tasks.length) return res.status(400).json({ error: 'No tasks provided' });

  const translationModel = model || (isMacOS ? 'apple-translation' : 'grok-4.6');
  const tLang = targetLang || 'zh-TW';
  const wModel = whisperModel || (isMacOS ? 'apple-speech' : 'gpt-transcribe');
  const srcLang = sourceLanguage || 'auto';
  const sessionId = uuidv4();
  sessions.set(sessionId, { clients: [], latest: new Map(), done: false });
  res.json({ sessionId, taskCount: tasks.length });

  const concurrency = 3;
  const queue = [...tasks];
  const workers = [];

  for (let w = 0; w < Math.min(concurrency, queue.length); w++) {
    workers.push((async () => {
      while (queue.length > 0) {
        const task = queue.shift();
        if (!task) break;
        if (task.type === 'video') {
          await processVideoFile(task.filePath, translationModel, tLang, wModel, sessionId, task.index, srcLang);
        } else if (task.type === 'srt') {
          await translateSrtFile(task.filePath, translationModel, tLang, sessionId, task.index);
        }
      }
    })());
  }

  Promise.all(workers).then(() => {
    const session = sessions.get(sessionId);
    const states = [...session.latest.values()];
    const allFailed = states.length > 0 && states.every(s => s.percent === -1);
    const nativeSound = playCompletionSound(allFailed);
    session.done = true;
    session.nativeSound = nativeSound;
    session.allFailed = allFailed;
    const payload = JSON.stringify({ done: true, nativeSound, allFailed });
    session.clients.forEach(r => r.write(`data: ${payload}\n\n`));
    setTimeout(() => sessions.delete(sessionId), 60000);
  });
});

// SSE: Progress stream with heartbeat
app.get('/api/progress/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const session = sessions.get(sessionId);
  if (!session) return res.end('data: {"done":true,"expired":true}\n\n');
  // Replay cumulative snapshots so fast jobs and reconnects keep their usage.
  session.latest.forEach(snapshot => res.write(`data: ${JSON.stringify(snapshot)}\n\n`));
  if (session.done) {
    const payload = JSON.stringify({ done: true, nativeSound: !!session.nativeSound, allFailed: !!session.allFailed });
    return res.end(`data: ${payload}\n\n`);
  }
  session.clients.push(res);

  // Send heartbeat every 15s to keep connection alive
  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const clients = session.clients;
    if (clients) {
      const idx = clients.indexOf(res);
      if (idx >= 0) clients.splice(idx, 1);
    }
  });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown API endpoint' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
