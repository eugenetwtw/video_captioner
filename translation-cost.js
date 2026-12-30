const { countTokens } = require('gpt-tokenizer/encoding/o200k_base');

// Standard USD per million tokens: input, cached input, output.
// https://developers.openai.com/api/docs/models/ and https://docs.x.ai/developers/models/
const rates = {
  'gpt-6-luna': [0.10, 0.01, 0.50],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6.2-sol': [2, 0.10, 10],
  'gpt-6.3-astra': [8, 0.40, 40],
  'gpt-5.6-luna': [0.20, 0.02, 1.20],
  'gpt-5.6-terra': [2, 0.20, 12],
  'gpt-5.6-sol': [5, 0.50, 30],
  'gpt-5.5': [5, 0.50, 30],
  'gpt-5.4': [2.50, 0.25, 15],
  'gpt-5.4-mini': [0.75, 0.075, 4.50],
  'gpt-5.4-nano': [0.20, 0.02, 1.25],
  'gpt-4.1-mini': [0.40, 0.10, 1.60],
  'gpt-4.1-nano': [0.10, 0.025, 0.40],
  'gpt-4.1': [2, 0.50, 8],
  'gpt-4o-mini': [0.15, 0.075, 0.60],
  'gpt-4o': [2.50, 1.25, 10],
  'grok-4.6': [2, 0.50, 6],
  'grok-4.5': [2, 0.30, 6],
  'grok-4.3': [1.25, 0.20, 2.50],
  'grok-4.20-0309-non-reasoning': [1.25, 0.20, 2.50],
  'apple-translation': [0, 0, 0],
  'apple-intelligence': [0, 0, 0],
};

function price(model, input, output, cached = 0) {
  if (!Object.hasOwn(rates, model)) return null;
  const [read, hit, write] = rates[model];
  const grok = model.startsWith('grok-');
  const long = grok ? input >= 200000 : input > 272000;
  return (((input - cached) * read + cached * hit) * (long ? 2 : 1)
    + output * write * (long ? (grok ? 2 : 1.5) : 1)) / 1e6;
}

function usageCost(model, usage) {
  const input = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  if (![input, completion, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
  // Some providers report reasoning separately. OpenAI includes it in completion_tokens.
  const output = model.startsWith('grok-') && usage.total_tokens > input + completion
    ? usage.total_tokens - input : completion;
  const usd = price(model, input, output, cached);
  return usd === null ? null : { input, cached, output, usd };
}

const batchSize = 500;
function splitSrt(srt) {
  const entries = srt.trim().split(/(?:\r?\n){2,}/);
  if (entries.length <= batchSize) return [srt];
  const batches = [];
  for (let i = 0; i < entries.length; i += batchSize) {
    batches.push(entries.slice(i, i + batchSize).join('\n\n'));
  }
  return batches;
}

// USD per audio hour. OpenAI's token-priced 4o models use published minute estimates.
// https://developers.openai.com/api/docs/pricing  https://docs.grok.com/developers/models
// https://console.groq.com/docs/speech-to-text  https://fireworks.ai/pricing
const hourly = {
  'gpt-transcribe': 0.0045 * 60,
  'gpt-4o-transcribe': 0.006 * 60,
  'gpt-4o-transcribe-diarize': 0.006 * 60,
  'gpt-4o-mini-transcribe': 0.003 * 60,
  'whisper-1': 0.006 * 60,
  'grok-stt': 0.10,
  'fireworks-whisper-v3': 0.0015 * 60,
  'fireworks-whisper-v3-turbo': 0.0009 * 60,
  'whisper-large-v3': 0.111,
  'whisper-large-v3-turbo': 0.04,
  'apple-speech': 0,
};

function estimate(model, overhead, srt, seconds, whisperModel = 'gpt-transcribe') {
  const total = { input: 0, output: 0, usd: 0 };
  if (!Object.hasOwn(rates, model)) return null;
  function addBatch(output, copies = 1) {
    const input = output + overhead;
    total.input += input * copies;
    total.output += output * copies;
    total.usd += price(model, input, output) * copies;
  }
  if (srt !== null) {
    for (const part of splitSrt(srt)) {
      addBatch(countTokens(part, { disallowedSpecial: new Set() }));
    }
  } else {
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    if (!Object.hasOwn(hourly, whisperModel)) return null;
    // One cue per four seconds, including SRT numbers and timestamps.
    const cues = Math.ceil(seconds / 4);
    addBatch(batchSize * 40, Math.floor(cues / batchSize));
    if (cues % batchSize) addBatch((cues % batchSize) * 40);
  }
  const minimum = srt === null && whisperModel.startsWith('whisper-large-') ? 10 : 0;
  const transcriptionUsd = srt === null ? hourly[whisperModel] * Math.max(seconds, minimum) / 3600 : 0;
  return { ...total, transcriptionUsd, totalUsd: total.usd + transcriptionUsd };
}

module.exports = { splitSrt, estimate, usageCost };
