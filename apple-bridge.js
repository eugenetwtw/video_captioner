const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const APPLE_DIR = path.join(__dirname, 'apple');
const HELPER_SRC = path.join(APPLE_DIR, 'apple-helper.swift');
const HELPER_BIN = path.join(APPLE_DIR, 'apple-helper');

const isMacOS = process.platform === 'darwin';

let buildPromise = null;
let cachedStatus = null;
let cachedStatusAt = 0;

function ensureAppleHelper() {
  if (!isMacOS) {
    return Promise.reject(new Error('Apple 原生聽寫與翻譯僅支援 macOS'));
  }
  if (!fs.existsSync(HELPER_SRC)) {
    return Promise.reject(new Error(`Missing Swift source: ${HELPER_SRC}`));
  }
  const srcStat = fs.statSync(HELPER_SRC);
  if (fs.existsSync(HELPER_BIN)) {
    const binStat = fs.statSync(HELPER_BIN);
    if (binStat.mtimeMs >= srcStat.mtimeMs && binStat.size > 0) {
      return Promise.resolve(HELPER_BIN);
    }
  }
  if (buildPromise) return buildPromise;

  buildPromise = new Promise((resolve, reject) => {
    const cacheDir = path.join(os.tmpdir(), 'video-captioner-swift-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const args = [
      '-O', '-parse-as-library',
      '-module-cache-path', cacheDir,
      HELPER_SRC, '-o', HELPER_BIN,
    ];
    const proc = spawn('swiftc', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', err => {
      buildPromise = null;
      reject(new Error(`無法啟動 swiftc（請確認已安裝 Xcode Command Line Tools）：${err.message}`));
    });
    proc.on('close', code => {
      buildPromise = null;
      if (code === 0 && fs.existsSync(HELPER_BIN)) {
        resolve(HELPER_BIN);
      } else {
        reject(new Error(`編譯 apple-helper 失敗（code ${code}）：${stderr.slice(-800)}`));
      }
    });
  });

  return buildPromise;
}

function parseHelperError(stderr, code) {
  const lines = stderr.trim().split('\n').reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed.error) {
          const err = new Error(parsed.error);
          err.code = parsed.code || 'APPLE_HELPER_ERROR';
          return err;
        }
      } catch {}
    }
  }
  const err = new Error(stderr.trim() || `apple-helper exited with code ${code}`);
  err.code = 'APPLE_HELPER_ERROR';
  return err;
}

async function runAppleHelper(args, stdinObj = null, timeoutMs = 15 * 60 * 1000) {
  const bin = await ensureAppleHelper();
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
    }, timeoutMs);

    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });

    proc.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });

    proc.on('close', code => {
      clearTimeout(timer);
      if (timedOut) {
        return reject(new Error(`apple-helper 執行逾時（>${Math.round(timeoutMs / 1000)}s）`));
      }
      if (code !== 0) {
        return reject(parseHelperError(stderr, code));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`apple-helper 輸出格式錯誤：${stdout.slice(0, 300)}`));
      }
    });

    if (stdinObj !== null) {
      proc.stdin.write(JSON.stringify(stdinObj));
    }
    proc.stdin.end();
  });
}

async function getAppleStatus(force = false) {
  if (!isMacOS) return null;
  if (!force && cachedStatus && Date.now() - cachedStatusAt < 60000) {
    return cachedStatus;
  }
  try {
    const status = await runAppleHelper(['status'], null, 30000);
    cachedStatus = status;
    cachedStatusAt = Date.now();
    return status;
  } catch (err) {
    return { error: err.message };
  }
}

// Parse SRT text into structured cues so translations never alter indices or timecodes.
function parseSrtEntries(srtContent) {
  const blocks = srtContent.replace(/^\uFEFF/, '').trim().split(/(?:\r?\n){2,}/);
  const entries = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    if (lines.length < 2) continue;
    const tcIdx = lines.findIndex(l => l.includes('-->'));
    if (tcIdx < 0) continue;
    const index = lines.slice(0, tcIdx).join('').trim() || String(entries.length + 1);
    const timecode = lines[tcIdx].trim();
    const text = lines.slice(tcIdx + 1).join('\n').trim();
    entries.push({ index, timecode, text });
  }
  return entries;
}

function rebuildSrtEntries(entries) {
  return entries
    .map((e, i) => `${e.index || (i + 1)}\n${e.timecode}\n${e.text}`)
    .join('\n\n') + '\n';
}

// Join word tokens smartly: keep spaces between Latin/alphanumeric words, strip between CJK.
function joinWords(wordItems) {
  let out = '';
  for (const item of wordItems) {
    const raw = item.word || '';
    if (!raw) continue;
    if (!out) {
      out = raw.trimStart();
      continue;
    }
    const prevEndsSpace = /\s$/.test(out);
    const curStartsSpace = /^\s/.test(raw);
    const prevChar = out.trimEnd().slice(-1);
    const nextChar = raw.trimStart().slice(0, 1);
    const isLatinBoundary = /[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar);
    if (prevEndsSpace || curStartsSpace) {
      out += raw;
    } else if (isLatinBoundary) {
      out += ' ' + raw;
    } else {
      out += raw;
    }
  }
  return out.trim();
}

// Group word-level timestamps from Apple SpeechTranscriber into subtitle segments.
// Splits on sentence punctuation, speech pause > pauseGap seconds, or maxDuration.
function regroupAppleWords(words, maxDuration = 7, pauseGap = 0.85) {
  if (!words || words.length === 0) return [];
  const segments = [];
  let cur = [];

  const flush = () => {
    if (cur.length === 0) return;
    const text = joinWords(cur);
    if (text) {
      segments.push({
        start: cur[0].start,
        end: Math.max(cur[cur.length - 1].end, cur[0].start + 0.1),
        text,
      });
    }
    cur = [];
  };

  for (const w of words) {
    if (cur.length > 0) {
      const gap = w.start - cur[cur.length - 1].end;
      if (gap >= pauseGap) {
        flush();
      }
    }
    cur.push(w);
    const trimmed = (w.word || '').trim();
    const duration = cur[cur.length - 1].end - cur[0].start;
    const endsWithPunct = /[。！？!?.]$/.test(trimmed);
    if (endsWithPunct || duration >= maxDuration) {
      flush();
    }
  }
  flush();
  return segments;
}

async function transcribeWithAppleSpeech(audioPath, sourceLanguage) {
  const result = await runAppleHelper(
    ['transcribe', '--audio', audioPath, '--lang', sourceLanguage || 'auto'],
    null,
    30 * 60 * 1000
  );
  const segments = (result.words && result.words.length > 0)
    ? regroupAppleWords(result.words)
    : (result.segments || []);
  return {
    segments,
    language: result.language || (sourceLanguage && sourceLanguage !== 'auto' ? sourceLanguage : null),
  };
}

async function translateWithAppleTranslation(srtContent, targetLang, sourceLang, onProgress) {
  const entries = parseSrtEntries(srtContent);
  if (entries.length === 0) return srtContent;

  const chunkSize = 200;
  const totalBatches = Math.ceil(entries.length / chunkSize);
  const translatedEntries = entries.map(e => ({ ...e }));

  for (let b = 0; b < totalBatches; b++) {
    const start = b * chunkSize;
    const slice = entries.slice(start, start + chunkSize);
    const args = ['translate', '--target', targetLang];
    if (sourceLang && sourceLang !== 'auto') {
      args.push('--source', sourceLang);
    }
    const resp = await runAppleHelper(args, { texts: slice.map(e => e.text) }, 10 * 60 * 1000);
    const texts = resp.translations || [];
    for (let i = 0; i < slice.length; i++) {
      if (typeof texts[i] === 'string') {
        translatedEntries[start + i].text = texts[i];
      }
    }
    if (onProgress) onProgress(b + 1, totalBatches);
  }

  return rebuildSrtEntries(translatedEntries);
}

// Group entries into batches that fit comfortably inside Apple Intelligence context limits.
function buildLlmBatches(entries, maxCues, maxChars) {
  const batches = [];
  let cur = [];
  let chars = 0;
  for (let i = 0; i < entries.length; i++) {
    const text = entries[i].text || '';
    const itemLen = text.length + 8;
    if (cur.length > 0 && (cur.length >= maxCues || chars + itemLen > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push({ idx: i, id: i + 1, text });
    chars += itemLen;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

async function translateWithAppleIntelligence(srtContent, modelId, targetPromptName, onProgress) {
  const entries = parseSrtEntries(srtContent);
  if (entries.length === 0) return srtContent;

  // On-device Foundation Models shares context across instructions + input + output
  // (4,096 tokens on macOS 26; 8,192 tokens on macOS 27). Keep batches compact and let
  // apple-helper automatically halve a batch if contextSizeExceeded ever occurs.
  const batches = buildLlmBatches(entries, 20, 750);

  const translatedEntries = entries.map(e => ({ ...e }));
  const cost = {
    model: modelId,
    input: 0,
    cached: 0,
    output: 0,
    usd: 0,
    measured: 0,
    total: batches.length,
  };

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const payload = {
      items: batch.map(x => ({ id: x.id, text: x.text })),
    };
    const resp = await runAppleHelper(
      ['llm-translate', '--target', targetPromptName],
      payload,
      10 * 60 * 1000
    );
    const byId = new Map((resp.translations || []).map(t => [t.id, t.text]));
    for (const item of batch) {
      const translated = byId.get(item.id);
      if (typeof translated === 'string' && translated.length > 0) {
        translatedEntries[item.idx].text = translated;
      }
    }
    if (resp.usage) {
      cost.input += resp.usage.prompt_tokens || 0;
      cost.cached += resp.usage.cached_tokens || 0;
      cost.output += resp.usage.completion_tokens || 0;
      cost.measured++;
    }
    if (onProgress) onProgress(b + 1, batches.length, { ...cost });
  }

  return rebuildSrtEntries(translatedEntries);
}

module.exports = {
  isMacOS,
  ensureAppleHelper,
  getAppleStatus,
  parseSrtEntries,
  rebuildSrtEntries,
  regroupAppleWords,
  transcribeWithAppleSpeech,
  translateWithAppleTranslation,
  translateWithAppleIntelligence,
};
