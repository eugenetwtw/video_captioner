const test = require('node:test');
const assert = require('node:assert/strict');
const { usageCost, splitSrt, estimate } = require('./translation-cost');

test('Astra and Luna at 20k tokens each way', () => {
  const usage = { prompt_tokens: 20000, completion_tokens: 20000 };
  assert.equal(usageCost('gpt-6-luna', usage).usd, 0.012);
  assert.equal(usageCost('gpt-6.3-astra', usage).usd, 0.96);
});

test('cached input is discounted and reasoning counted once', () => {
  const usage = {
    prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 50 },
  };
  assert.equal(usageCost('gpt-6.3-astra', usage).usd, 0.00896);
  assert.equal(usageCost('grok-4.6', { ...usage, total_tokens: 1150 }).output, 150);
});

test('missing usage, rates or duration do not imply free translation', () => {
  assert.equal(usageCost('gpt-6-luna', undefined), null);
  assert.equal(usageCost('unknown', { prompt_tokens: 20, completion_tokens: 10 }), null);
  assert.equal(estimate('gpt-6-luna', 100, null, NaN), null);
});

test('CRLF subtitles include prompt overhead per batch', () => {
  const srt = Array.from({ length: 501 }, (_, i) => (i + 1) + '\r\n00:00:01,000 --> 00:00:02,000\r\nHello').join('\r\n\r\n');
  assert.equal(splitSrt(srt).length, 2);
  const { input, output } = estimate('gpt-6-luna', 100, srt);
  assert.equal(input - output, 200);
});

test('long video is priced per request, not as one long context', () => {
  const part = estimate('gpt-6-luna', 100, null, 2000);
  assert.equal(estimate('gpt-6-luna', 100, null, 40000).usd, part.usd * 20);
});

test('hourly transcription estimates for all ten models and combined totals', () => {
  const hourly = {
    'gpt-transcribe': 0.27, 'grok-stt': 0.10, 'whisper-1': 0.36,
    'gpt-4o-transcribe': 0.36, 'gpt-4o-transcribe-diarize': 0.36, 'gpt-4o-mini-transcribe': 0.18,
    'fireworks-whisper-v3': 0.09, 'fireworks-whisper-v3-turbo': 0.054,
    'whisper-large-v3': 0.111, 'whisper-large-v3-turbo': 0.04,
  };
  for (const [model, rate] of Object.entries(hourly)) {
    const q = estimate('gpt-6-luna', 100, null, 3600, model);
    assert.ok(Math.abs(q.transcriptionUsd - rate) < 1e-10, model);
    assert.equal(q.totalUsd, q.transcriptionUsd + q.usd);
  }
});

test('SRT is translation-only, unknown speech pricing does not count as zero', () => {
  const q = estimate('gpt-6-luna', 100, 'Hello', undefined, 'unknown');
  assert.equal(q.transcriptionUsd, 0);
  assert.equal(q.totalUsd, q.usd);
  assert.equal(estimate('gpt-6-luna', 100, null, 60, 'unknown'), null);
});

test('Groq bills a minimum of ten seconds', () => {
  const cost = seconds => estimate('gpt-6-luna', 100, null, seconds, 'whisper-large-v3').transcriptionUsd;
  assert.equal(cost(1), cost(10));
  assert.ok(cost(11) > cost(10));
});

test('macOS Apple on-device models estimate and bill at $0', () => {
  const q1 = estimate('apple-translation', 100, null, 3600, 'apple-speech');
  assert.equal(q1.transcriptionUsd, 0);
  assert.equal(q1.usd, 0);
  assert.equal(q1.totalUsd, 0);

  const q2 = estimate('apple-intelligence', 100, '1\n00:00:00,000 --> 00:00:02,000\nHello');
  assert.equal(q2.transcriptionUsd, 0);
  assert.equal(q2.usd, 0);
  assert.equal(q2.totalUsd, 0);

  const u = usageCost('apple-intelligence', { prompt_tokens: 500, completion_tokens: 300 });
  assert.equal(u.usd, 0);
  assert.equal(u.input, 500);
  assert.equal(u.output, 300);
});
