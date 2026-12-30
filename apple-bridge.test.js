const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSrtEntries,
  rebuildSrtEntries,
  regroupAppleWords,
} = require('./apple-bridge');

test('parseSrtEntries and rebuildSrtEntries preserve indices, timecodes, and multiline text', () => {
  const srt = '\uFEFF1\r\n00:00:00,500 --> 00:00:02,200\r\nLine A\r\nLine B\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,100\r\nHello';
  const entries = parseSrtEntries(srt);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].index, '1');
  assert.equal(entries[0].timecode, '00:00:00,500 --> 00:00:02,200');
  assert.equal(entries[0].text, 'Line A\nLine B');
  assert.equal(entries[1].text, 'Hello');

  entries[1].text = '你好';
  const rebuilt = rebuildSrtEntries(entries);
  assert.equal(
    rebuilt,
    '1\n00:00:00,500 --> 00:00:02,200\nLine A\nLine B\n\n2\n00:00:03,000 --> 00:00:05,100\n你好\n'
  );
});

test('regroupAppleWords splits CJK on punctuation and preserves character timestamps', () => {
  const words = [
    { word: '今', start: 0.0, end: 0.2 },
    { word: '日', start: 0.2, end: 0.4 },
    { word: 'は', start: 0.4, end: 0.6 },
    { word: '晴', start: 0.6, end: 0.8 },
    { word: 'れ', start: 0.8, end: 1.0 },
    { word: '。', start: 1.0, end: 1.1 },
    { word: '明', start: 2.5, end: 2.7 },
    { word: '日', start: 2.7, end: 2.9 },
    { word: 'も', start: 2.9, end: 3.1 },
  ];
  const segs = regroupAppleWords(words);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { start: 0.0, end: 1.1, text: '今日は晴れ。' });
  assert.deepEqual(segs[1], { start: 2.5, end: 3.1, text: '明日も' });
});

test('regroupAppleWords splits on silence pause and preserves English spacing', () => {
  const words = [
    { word: 'Hello', start: 0.0, end: 0.4 },
    { word: ' world', start: 0.4, end: 0.8 },
    { word: 'Next', start: 2.0, end: 2.3 },
    { word: 'sentence', start: 2.3, end: 2.8 },
  ];
  const segs = regroupAppleWords(words);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { start: 0.0, end: 0.8, text: 'Hello world' });
  assert.deepEqual(segs[1], { start: 2.0, end: 2.8, text: 'Next sentence' });
});
