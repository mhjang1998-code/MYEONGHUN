// Browser tests for the 300-sentence player (docs/sentences.html). Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const API = 'https://api.test/exec';
// Each sentence: Korean 0-1s, English 1-3s of its own 3-second block.
const ITEMS = [1, 2, 3, 4].map(no => ({ no, ko: '한국어 ' + no, en: 'English ' + no, start: (no - 1) * 3, enStart: (no - 1) * 3 + 1, end: no * 3, state: no === 1 ? '외움' : '못외움', memorized: '', plays: 0, example: '', exampleKo: '', group: '' }));

// Clip bundle like scripts/sentences/bundle.py makes; every part is a real half-second sound file, so with the
// quarter-second gap after each part a sentence lasts 1.5s (Korean + English) or 0.75s (English only).
const clipOf = seconds => {
  const head = Buffer.alloc(44), data = Buffer.alloc(16000 * seconds);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};
// English part like the 300문장 recording: a fast reading (0.5s), a pause (0.3s), a slow reading (0.7s).
const twoReadings = () => {
  const rate = 8000, tone = s => Array.from({ length: rate * s }, (_, i) => Math.round(Math.sin(i * 440 * 2 * Math.PI / rate) * 12000));
  const samples = [...tone(0.5), ...new Array(rate * 0.3).fill(0), ...tone(0.7)], head = Buffer.alloc(44), data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};
function bundleBytes(items, seconds = 0.5, english = null) {
  if (english) {
    const A = clipOf(seconds), B = english, index = {};
    items.forEach((item, i) => { index[item.no] = [i * (A.length + B.length), A.length, i * (A.length + B.length) + A.length, B.length]; });
    const head = Buffer.from(JSON.stringify(index)), size = Buffer.alloc(4); size.writeUInt32BE(head.length);
    return Buffer.concat([Buffer.from('SCB1'), size, head, ...items.flatMap(() => [A, B])]);
  }
  const CLIP = clipOf(seconds), index = {}, n = CLIP.length; items.forEach((item, i) => { index[item.no] = [i * 2 * n, n, (i * 2 + 1) * n, n]; });
  const head = Buffer.from(JSON.stringify(index)), size = Buffer.alloc(4); size.writeUInt32BE(head.length);
  return Buffer.concat([Buffer.from('SCB1'), size, head, ...items.flatMap(() => [CLIP, CLIP])]);
}
// B's own voice: 0.9 s naturally, 1.3 s slowly.
function voiceBundle(items) {
  const fast = clipOf(0.9), slow = clipOf(1.3), step = fast.length + slow.length, index = {}; items.forEach((item, i) => { index[item.no] = [i * step, fast.length, i * step + fast.length, slow.length]; });
  const head = Buffer.from(JSON.stringify(index)), size = Buffer.alloc(4); size.writeUInt32BE(head.length);
  return Buffer.concat([Buffer.from('SCB1'), size, head, ...items.flatMap(() => [fast, slow])]);
}
// "Word, meaning" clips of Day 01 whose index says where the Korean begins: 1001 has 0.4 s of English before 0.6 s of Korean, 1002 only Korean.
function markedBundle() {
  const CLIP = clipOf(1), index = { 1001: [0, CLIP.length, 400, 1], 1002: [CLIP.length, CLIP.length, 0, 1] };
  const head = Buffer.from(JSON.stringify(index)), size = Buffer.alloc(4); size.writeUInt32BE(head.length);
  return Buffer.concat([Buffer.from('SCB1'), size, head, CLIP, CLIP]);
}
const TOEIC = [1001, 1002, 2001].map(no => ({ no, ko: '해석 ' + no, en: 'Sentence ' + no, start: 0, enStart: 1, end: 3, state: '못외움', memorized: '', plays: 0, example: 'word' + no, exampleKo: '뜻', group: no < 2000 ? 'Day 01' : 'Day 02' }));
let browser, server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(ROOT, new URL(req.url, 'http://x').pathname);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8');
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch();
});
after(async () => { await browser.close(); server.close(); });

async function open(context, { prefs, query = '', items = ITEMS, bundle = false, offline = false, toeicDays = null, toeicKorean = false, toeicWords = false, toeicMarks = false, readings = false, voiceB = false } = {}) {
  context = context || await browser.newContext();
  const page = await context.newPage(), calls = [];
  await page.route(API, async route => {
    const body = JSON.parse(route.request().postData());
    calls.push(body);
    if (offline) return route.abort();
    const toeicDeck = () => ({ items: JSON.parse(JSON.stringify(TOEIC)), audio: { parts: [], groups: Object.fromEntries((toeicDays || ['Day 01']).concat(toeicKorean ? ['Day 101'] : [], toeicWords ? ['Day 201'] : []).map(day => [day, { version: 'a', parts: [{ name: 'toeic-' + day.slice(4) + '-part-00' }] }])) } });
    const result = body.fn === 'sentenceDeckLoad' && body.args[0] === 'toeic' ? toeicDeck()
      : body.fn === 'sentenceAudioPart' && /^toeic-301/.test(body.args[0]) ? (!voiceB ? 0 : body.args[0].endsWith('00') ? voiceBundle(items).toString('base64') : '')
      : body.fn === 'sentenceAudioPart' && toeicMarks && /^toeic-201/.test(body.args[0]) ? markedBundle().toString('base64')
      : body.fn === 'sentenceAudioPart' && /^toeic-/.test(body.args[0]) ? bundleBytes(TOEIC.filter(i => i.group === 'Day ' + body.args[0].split('-')[1].slice(-2)), body.args[0].split('-')[1].length > 2 ? 0.25 : 0.5).toString('base64')
      : body.fn === 'sentenceDeckLoad' ? { items: JSON.parse(JSON.stringify(items)), audio: { parts: [{ name: 'part-00', size: 3 }, { name: 'part-01', size: 3 }], version: 'v1' } }
      : body.fn === 'sentenceAudioPart' ? (bundle ? (body.args[0] === 'part-00' ? bundleBytes(items, 0.5, readings ? twoReadings() : null).toString('base64') : '') : Buffer.from('abc').toString('base64'))
      : body.fn === 'sentenceDeckMark' ? { no: body.args[0], state: body.args[1], memorized: '2026-11-15' } : true;
    await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify(result === 0 ? { ok: false, error: '없음' } : { ok: true, result }) });
  });
  await page.addInitScript(([api, prefs]) => {
    localStorage.setItem('studyApiKey', 'secret'); localStorage.setItem('studyApiUrl', api);
    if (prefs) localStorage.setItem('sentencePrefsV1', JSON.stringify(prefs));
    // Fake media clock: 0.25s of audio every 20ms while playing; records every seek.
    const proto = HTMLMediaElement.prototype, log = window.mediaLog = { seeks: [], playing: false };
    Object.defineProperty(proto, 'currentTime', { get() { return this._t || 0; }, set(v) { this._t = v; log.seeks.push(v); } });
    Object.defineProperty(proto, 'readyState', { get() { return 4; } });
    Object.defineProperty(proto, 'paused', { get() { return !this._timer; } });
    // A joined program (a WAV made in the page) lasts as long as its bytes say; other sources end at mediaEnd.
    Object.defineProperty(proto, 'src', { get() { return this.getAttribute('src') || ''; }, set(v) {
      this.setAttribute('src', v); this._t = 0; this._end = 0; (log.srcs = log.srcs || []).push(v);
      if (/^blob:/.test(v)) fetch(v).then(r => r.blob()).then(b => { if (b.type === 'audio/wav' && this.getAttribute('src') === v) this._end = (b.size - 44) / 44100; }).catch(() => {});
    } });
    proto.play = function () {
      if (!this._timer) { this._timer = setInterval(() => {
        this._t = (this._t || 0) + 0.25; this.dispatchEvent(new Event('timeupdate'));
        if (this._t >= (this._end || window.mediaEnd || 12)) { if (this.loop) { this._t = 0; return; } this.pause(); this.dispatchEvent(new Event('ended')); }
      }, 20); this.dispatchEvent(new Event('play')); } return Promise.resolve(); };
    proto.pause = function () { if (this._timer) { clearInterval(this._timer); this._timer = null; this.dispatchEvent(new Event('pause')); } };
  }, [API, prefs || null]);
  await page.goto(base + 'sentences.html' + query);
  await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  return { page, calls, context };
}
const now = page => page.$eval('#nowNo', n => parseInt(n.textContent, 10));
async function playedOrder(page, ms) {
  const order = [];
  const end = Date.now() + ms;
  while (Date.now() < end) { const n = await now(page); if (n && order[order.length - 1] !== n) order.push(n); await page.waitForTimeout(25); }
  return order;
}

test('shows progress and downloads the audio parts once', async () => {
  const { page, calls, context } = await open();
  assert.match(await page.textContent('#summary'), /외움 1 \/ 4개/);
  assert.deepStrictEqual(calls.filter(c => c.fn === 'sentenceAudioPart').map(c => c.args[0]), ['part-00', 'part-01']);
  assert.ok(calls.every(c => c.key === 'secret'));
  await page.close();
  const again = await open(context);
  assert.strictEqual(again.calls.filter(c => c.fn === 'sentenceAudioPart').length, 0, 'second visit uses the saved audio');
  await context.close();
});

test('"못 외운 것만" plays only unmemorized sentences and loops', async () => {
  const { page, context } = await open();
  await page.click('#play');
  const order = await playedOrder(page, 900);
  assert.deepStrictEqual(order.slice(0, 4), [2, 3, 4, 2], order.join(','));
  await context.close();
});

test('marking the current sentence 외움 removes it from the loop and saves it', async () => {
  const { page, calls, context } = await open();
  await page.click('#play');
  await page.waitForFunction(() => parseInt(document.getElementById('nowNo').textContent, 10) === 3);
  await page.click('#markNow');
  const order = await playedOrder(page, 900);
  assert.ok(!order.slice(1).includes(3), 'sentence 3 is not played again: ' + order.join(','));
  const mark = calls.find(c => c.fn === 'sentenceDeckMark');
  assert.deepStrictEqual(mark.args, [3, '외움', 's300']);
  assert.match(await page.textContent('#summary'), /외움 2 \/ 4개/);
  await context.close();
});

test('"영어만" starts each sentence at its English part', async () => {
  const { page, context } = await open(null, { prefs: { mode: 'en', filter: 'all' } });
  await page.click('#play');
  await page.waitForTimeout(500);
  const seeks = await page.evaluate(() => window.mediaLog.seeks);
  assert.ok(seeks.includes(1) && seeks.includes(4), 'seeks to English starts: ' + seeks.join(','));
  await context.close();
});

test('hiding English shows it only after tapping', async () => {
  const { page, context } = await open(null, { prefs: { hide: true } });
  await page.click('#play');
  await page.waitForTimeout(60);
  assert.match(await page.textContent('#nowSub'), /영어 보기/);
  await page.click('#nowSub');
  assert.match(await page.textContent('#nowSub'), /English/);
  assert.ok(!(await page.textContent('#list')).includes('English 2'));
  await context.close();
});

test('range limits the loop to the chosen numbers', async () => {
  const { page, context } = await open(null, { prefs: { from: '3', to: '4', filter: 'all', week: 'all' } });
  await page.click('#play');
  const order = await playedOrder(page, 700);
  assert.ok(order.every(n => n === 3 || n === 4), order.join(','));
  await context.close();
});



const MANY = Array.from({ length: 40 }, (_, i) => ({ ...ITEMS[1], no: i + 1, ko: '한국어 ' + (i + 1), en: 'English ' + (i + 1), start: i * 3, enStart: i * 3 + 1, end: (i + 1) * 3, state: '못외움' }));
const inView = (page, no) => page.$eval('[data-no="' + no + '"]', el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });

test('the list follows the sentence being played', async () => {
  const { page, context } = await open(null, { items: MANY, prefs: { filter: 'all' } });
  await page.setViewportSize({ width: 390, height: 700 });
  await page.evaluate(() => { window.mediaEnd = 120; });
  await page.click('#play');
  await page.waitForFunction(() => parseInt(document.getElementById('nowNo').textContent, 10) >= 6);
  await page.click('#play');
  await page.waitForTimeout(800);
  const no = await page.$eval('#nowNo', n => parseInt(n.textContent, 10));
  assert.ok(await inView(page, no), 'row ' + no + ' is on screen');
  await context.close();
});

test('after the audio moved on without the page, the player jumps to the sentence under the playhead', async () => {
  const { page, context } = await open(null, { items: MANY, prefs: { filter: 'all' } });
  await page.setViewportSize({ width: 390, height: 700 });
  await page.evaluate(() => { window.mediaEnd = 120; });
  await page.click('#play');
  await page.waitForTimeout(100);
  await page.evaluate(() => { const a = document.getElementById('audio'); a._t = 34 * 3 + 0.5; a.dispatchEvent(new Event('timeupdate')); a.pause(); });
  await page.waitForTimeout(800);
  const no = await page.$eval('#nowNo', n => parseInt(n.textContent, 10));
  assert.ok(no >= 35 && no <= 36, 'now at ' + no);
  assert.ok(await inView(page, no));
  await context.close();
});

const WEEKS = Array.from({ length: 120 }, (_, i) => ({ ...ITEMS[1], no: i + 1, ko: '한국어 ' + (i + 1), en: 'English ' + (i + 1), start: i * 3, enStart: i * 3 + 1, end: (i + 1) * 3, state: i + 1 === 7 ? '외움' : '못외움' }));
const daysAgo = n => { const d = new Date(Date.now() - n * 86400000); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const listed = page => page.$$eval('#list [data-no]', rows => rows.map(r => Number(r.dataset.no)));

test('weekly plan: the start date picks this week (50 sentences) and adds earlier unmemorized ones', async () => {
  const { page, context } = await open(null, { items: WEEKS, prefs: { startDate: daysAgo(8) } });
  assert.match(await page.textContent('#week'), /이번 주 \(자동 · 2주차\)/);
  const rows = await listed(page);
  assert.ok(rows.includes(51) && rows.includes(100) && !rows.includes(101), 'week 2 is 51-100');
  assert.ok(rows.includes(1) && !rows.includes(7), 'week 1 unmemorized included, memorized #7 left out');
  assert.match(await page.textContent('#summary'), /2주차\(51–100\) 0 \/ 50개/);
  await page.uncheck('#review');
  const only = await listed(page);
  assert.strictEqual(only[0], 51); assert.strictEqual(only.length, 50);
  await context.close();
});

test('weekly plan: picking a week by hand, and the last week holds the remainder', async () => {
  const { page, context } = await open(null, { items: WEEKS, prefs: { review: false } });
  assert.deepStrictEqual(await page.$$eval('#week option', o => o.map(x => x.textContent)).then(l => l.slice(3)), ['1주차 (1–50)', '2주차 (51–100)', '3주차 (101–120)']);
  await page.selectOption('#week', '3');
  const rows = await listed(page);
  assert.strictEqual(rows.length, 20); assert.strictEqual(rows[0], 101);
  assert.ok(await page.$eval('#startLabel', n => n.hidden));
  await context.close();
});

test('weekly plan: several weeks picked by hand are studied together and remembered', async () => {
  const { page, context } = await open(null, { items: WEEKS, prefs: { filter: 'all' } });
  await page.selectOption('#week', 'pick');
  assert.strictEqual((await listed(page)).length, 0);
  assert.match(await page.textContent('#summary'), /들을 주차를 골라 주세요/);
  await page.click('#weekPick [data-week="1"]'); await page.click('#weekPick [data-week="3"]');
  const rows = await listed(page);
  assert.strictEqual(rows.length, 70);
  assert.ok(rows.includes(1) && rows.includes(50) && !rows.includes(51) && rows.includes(101) && rows.includes(120));
  assert.match(await page.textContent('#summary'), /1·3주차 1 \/ 70개/);
  assert.ok(await page.$eval('#reviewLabel', n => n.hidden));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sentencePrefsV1')));
  assert.strictEqual(saved.week, 'pick'); assert.deepStrictEqual(saved.weeks.sort(), [1, 3]);
  await context.close();
  const again = await open(null, { items: WEEKS, prefs: { filter: 'all', week: 'pick', weeks: [1, 3] } });
  assert.strictEqual(await again.page.inputValue('#week'), 'pick');
  assert.strictEqual((await listed(again.page)).length, 70);
  await again.page.click('#weekPick [data-week="1"]');
  assert.strictEqual((await listed(again.page))[0], 101);
  await again.context.close();
});

test('the app opens on the 300 sentences even after the TOEIC tab was used last', async () => {
  const { page, context } = await open();
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.querySelector('[data-deck="toeic"]').getAttribute('aria-selected') === 'true');
  await page.reload();
  assert.strictEqual(await page.getAttribute('[data-deck="s300"]', 'aria-selected'), 'true');
  await context.close();
});

test('never plays the opening talk: a dropped seek is re-applied and gaps jump back to the sentence', async () => {
  const late = MANY.map(item => ({ ...item, start: item.start + 90, enStart: item.enStart + 90, end: item.end + 90 }));
  const { page, context } = await open(null, { items: late, prefs: { filter: 'all' } });
  await page.evaluate(() => { window.mediaEnd = 400; });
  await page.click('#play');
  // Simulate iOS ignoring the seek: playhead is back at the start of the file.
  await page.evaluate(() => { const a = document.getElementById('audio'); a._t = 0.5; a.dispatchEvent(new Event('timeupdate')); a.pause(); });
  const t = await page.evaluate(() => document.getElementById('audio').currentTime);
  assert.ok(t >= 90, 'playhead moved to the first sentence, got ' + t);
  await context.close();
});

// Sources given to the player, not counting the silent starter.
const programs = page => page.evaluate(() => (window.mediaLog.srcs || []).filter((v, i, all) => all.indexOf(v) === i).length - 1);
const waitNow = (page, no) => page.waitForFunction(n => parseInt(document.getElementById('nowNo').textContent, 10) === n, no);

test('clip bundle: sentences are joined into one long program, Korean then English, looping without seeking', async () => {
  const { page, context } = await open(null, { bundle: true });
  await page.evaluate(() => { window.PROGRAM_SECONDS = 6; });   // four sentences a program
  await page.click('#play');
  const order = await playedOrder(page, 1300);
  assert.deepStrictEqual(order.slice(0, 9), [2, 3, 4, 2, 3, 4, 2, 3, 4], order.join(','));
  assert.deepStrictEqual(await page.evaluate(() => window.mediaLog.seeks), [], 'plays straight through');
  const made = await programs(page);
  assert.ok(made >= 2 && made <= 4, 'one source per program, not per sentence: ' + made);
  await context.close();
});

test('clip bundle: next and tapping a row move inside the program; a far sentence starts a new one; "영어만" plays only English', async () => {
  const { page, context } = await open(null, { bundle: true, items: MANY, prefs: { filter: 'all', mode: 'en', week: 'all' } });
  await page.evaluate(() => { window.PROGRAM_SECONDS = 20; });   // 0.75s a sentence: 1-27 are in the first program
  await page.click('#play');
  await page.waitForFunction(() => (window.mediaLog.srcs || []).length >= 2);   // the first program has started
  await page.$eval('#next', n => n.click());
  assert.strictEqual(await now(page), 2);
  await page.$eval('[data-no="20"] .text', n => n.click());
  assert.strictEqual(await now(page), 20);
  assert.deepStrictEqual((await page.evaluate(() => window.mediaLog.seeks)).map(t => Math.round(t * 100) / 100), [0.75, 14.25]);
  assert.strictEqual(await programs(page), 1);
  await waitNow(page, 21);
  await page.$eval('[data-no="35"] .text', n => n.click());
  await waitNow(page, 36);
  assert.ok(await programs(page) >= 2);
  await page.click('#prev');
  assert.strictEqual(await now(page), 35);
  await context.close();
});

test('clip bundle: a sentence marked 외움 is skipped by the program that was already made', async () => {
  const { page, context } = await open(null, { bundle: true });
  await page.click('#play');
  await waitNow(page, 3);
  await page.click('#markNow');
  await waitNow(page, 4);
  const order = await playedOrder(page, 700);
  assert.ok(order.length >= 3 && !order.includes(3), order.join(','));
  await context.close();
});

test('clip bundle: changing the mode while playing continues with the next sentence in the new mode', async () => {
  const { page, context } = await open(null, { bundle: true, items: MANY, prefs: { filter: 'all', week: 'all' } });
  await page.click('#play');
  await waitNow(page, 2);
  await page.selectOption('#mode', 'en');
  const order = await playedOrder(page, 600);
  assert.ok(order.every((no, i) => !i || no === order[i - 1] + 1), 'no sentence skipped or repeated: ' + order.join(','));
  assert.ok(order.length >= 6, 'English only is twice as fast: ' + order.join(','));
  await context.close();
});

test('opens at once from the list saved last time, even without a connection', async () => {
  const first = await open(null, { bundle: true });
  await first.page.close();
  const { page, context } = await open(first.context, { bundle: true, offline: true });
  assert.strictEqual((await page.$$('#list [data-no]')).length, 4);
  await page.click('#play');
  await waitNow(page, 3);
  await context.close();
});

test('the site root opens the 300 sentences', async () => {
  const page = await browser.newPage();
  await page.goto(base + 'index.html');
  await page.waitForURL(/sentences\.html$/);
  await page.close();
});

test('TOEIC tab: plays the chosen Day from its own clip bundle, word then sentence; other Days wait for audio', async () => {
  const { page, calls, context } = await open(null, { bundle: true });
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  assert.deepStrictEqual(await page.$$eval('#group option', o => o.map(x => x.textContent)), ['여러 Day 골라서 듣기', 'Day 01', 'Day 02 (준비 중)']);
  assert.ok(await page.$eval('#weekLabel', n => n.hidden));
  assert.deepStrictEqual(await page.$$eval('#list [data-no]', r => r.map(x => Number(x.dataset.no))), [1001, 1002]);
  await page.evaluate(() => { window.PROGRAM_SECONDS = 3; });
  await page.click('#play');
  const order = await playedOrder(page, 450);
  assert.deepStrictEqual(order.slice(0, 3), [1001, 1002, 1001], order.join(','));
  await page.click('#markNow');
  await page.waitForTimeout(100);
  assert.strictEqual(calls.find(c => c.fn === 'sentenceDeckMark').args[2], 'toeic');
  await page.selectOption('#group', 'Day 02');
  await page.waitForFunction(() => /준비 중/.test(document.getElementById('notice').textContent));
  await context.close();
});

test('TOEIC tab: several Days picked by hand are joined and played together, and the choice is remembered', async () => {
  const { page, calls, context } = await open(null, { bundle: true, toeicDays: ['Day 01', 'Day 02'] });
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  await page.selectOption('#group', 'pick');
  await page.waitForFunction(() => /들을 Day를 골라 주세요/.test(document.getElementById('notice').textContent));
  assert.strictEqual((await page.$$('#list [data-no]')).length, 0);
  await page.click('#dayPick [data-day="Day 01"]'); await page.click('#dayPick [data-day="Day 02"]');
  await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  assert.deepStrictEqual(await page.$$eval('#list [data-no]', r => r.map(x => Number(x.dataset.no))), [1001, 1002, 2001]);
  assert.match(await page.textContent('#summary'), /Day 01·02 0 \/ 3개/);
  assert.deepStrictEqual(calls.filter(c => c.fn === 'sentenceAudioPart').map(c => c.args[0]).filter((n, i, all) => /^toeic/.test(n) && all.indexOf(n) === i), ['toeic-01-part-00', 'toeic-02-part-00']);
  await page.evaluate(() => { window.PROGRAM_SECONDS = 6; });
  await page.click('#play');
  const order = await playedOrder(page, 700);
  assert.deepStrictEqual(order.slice(0, 4), [1001, 1002, 2001, 1001], order.join(','));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sentencePrefsV1:toeic')));
  assert.strictEqual(saved.group, 'pick'); assert.deepStrictEqual(saved.days, ['Day 01', 'Day 02']);
  await context.close();
});

test('TOEIC tab: "한국어 해석 → 예문" fetches the Korean readings and plays them before the sentence; modes can be switched', async () => {
  const { page, calls, context } = await open(null, { bundle: true, toeicKorean: true });
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  const toeicParts = () => calls.filter(c => c.fn === 'sentenceAudioPart').map(c => c.args[0]).filter(n => /^toeic/.test(n));
  assert.deepStrictEqual(toeicParts(), ['toeic-01-part-00'], 'Korean readings are not fetched until a mode needs them');
  assert.deepStrictEqual(await page.$$eval('#mode option', o => o.map(x => x.value)), ['full', 'sayWord', 'sayAll', 'koen', 'enko', 'en', 'ko', 'custom']);
  await page.selectOption('#koRate', '1');
  await page.selectOption('#mode', 'koen');
  await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  assert.ok(toeicParts().includes('toeic-101-part-00'));
  await page.click('#play');
  await page.waitForFunction(() => (window.mediaLog.srcs || []).length >= 2 && document.getElementById('audio')._end > 0);
  // Korean reading 0.25s + gap, sentence 0.5s + gap = 1.25s a sentence; two sentences looped up to the program length.
  const length = await page.evaluate(() => document.getElementById('audio')._end);
  assert.ok(Math.abs(length % 1.25) < 0.02 || Math.abs(length % 1.25 - 1.25) < 0.02, 'program made of 1.25s sentences: ' + length);
  await page.selectOption('#mode', 'ko');
  await page.click('#next');
  await page.waitForFunction(() => { const a = document.getElementById('audio'); return a._end > 0 && Math.abs(a._end % 0.5) < 0.02; });   // 0.25s + gap each
  await context.close();
});

test('TOEIC tab: the new reading of the word and its meaning takes the place of the recording\'s; without it the recording plays', async () => {
  const { page, calls, context } = await open(null, { bundle: true, toeicWords: true });
  assert.ok(await page.evaluate(() => DECKS.toeic.newWords.keep.length));
  await page.evaluate(() => { DECKS.toeic.newWords.keep = [1002]; });
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  assert.ok(calls.some(c => c.fn === 'sentenceAudioPart' && c.args[0] === 'toeic-201-part-00'));
  const lengths = await page.evaluate(async () => { const out = [];
    for (const part of ['a', 'b']) out.push((await clipPcm(1001, part)).length / 22050);
    delete clips[1001].w; pcm.clear(); out.push((await clipPcm(1001, 'a')).length / 22050); return out; });
  [0.25, 0.5, 0.5].forEach((want, i) => assert.ok(Math.abs(lengths[i] - want) < 0.03, lengths.join()));
  assert.deepStrictEqual(await page.evaluate(() => [!!clips[1002], !!clips[1002].w]), [true, false]);
  await context.close();
});

test('TOEIC tab: the Korean has a speed of its own, the English keeps its own', async () => {
  const { page, context } = await open(null, { bundle: true, toeicWords: true, toeicMarks: true, toeicKorean: true });
  assert.ok(await page.$eval('#koRateLabel', n => n.hidden), '300 sentences: one speed');
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  assert.deepStrictEqual(await page.evaluate(() => [$('koRateLabel').hidden, $('koRate').value, $('rateName').textContent]), [false, '1.3', '영어 속도']);
  const length = (no, part) => page.evaluate(async ([no, part]) => (await heard(state.items.find(one => one.no === no), part)).length / 22050, [no, part]);
  const near = async (no, part, want) => { const got = await length(no, part); assert.ok(Math.abs(got - want) < 0.05, [no, part, got, want].join()); };
  await page.selectOption('#koRate', '2');
  await near(1001, 'a', 0.4 + 0.3); await near(1002, 'a', 0.5); await near(1001, 'n', 0.3); await near(1001, 'e', 0.4); await near(1001, 'b', 0.5);
  await page.selectOption('#rate', '0.8');
  await near(1001, 'a', 0.5 + 0.3); await near(1001, 'b', 0.625); await near(1001, 'n', 0.3);
  await page.selectOption('#koRate', '1'); await page.selectOption('#rate', '1');
  await near(1001, 'a', 1); await near(1001, 'n', 0.6);
  await page.selectOption('#koRate', '1.5');
  await page.evaluate(() => { delete clips[1001].w.entry[3]; pcm.clear(); });   // not marked yet: played as it is
  await near(1001, 'a', 1); await near(1001, 'e', 1); assert.strictEqual(await page.evaluate(() => clipPcm(1001, 'n')), null);
  await page.reload(); await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  await page.evaluate(() => document.querySelector('[data-deck="toeic"]').click());
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문'); assert.strictEqual(await page.$eval('#koRate', n => n.value), '1.5');
  await context.close();
});

test('TOEIC tab: "따라하기" leaves time to say the word and the sentence, and the player says when', async () => {
  const { page, context } = await open(null, { bundle: true, toeicWords: true, toeicMarks: true });
  await page.click('[data-deck="toeic"]');
  await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  await page.selectOption('#koRate', '1'); assert.ok(await page.$eval('#pauseLabel', n => n.hidden));
  await page.selectOption('#mode', 'sayWord'); assert.ok(!(await page.$eval('#pauseLabel', n => n.hidden)) && await page.$eval('#patternBox', n => n.hidden));
  const voice = no => page.evaluate(async no => (await voiceOf(state.items.find(one => one.no === no), 0, () => true)).filter(c => c !== quiet).map(c => [!!c.say, Math.round(c.length / 2205) / 10]), no);
  assert.deepStrictEqual(await voice(1001), [[false, 0.4], [true, 0.4], [false, 0.6]]);
  assert.deepStrictEqual(await voice(1002), [[false, 1]], 'no word to say: no silence');
  await page.evaluate(() => { state.items[1].example = state.items[0].example; });
  assert.deepStrictEqual(await voice(1002), [[false, 0.4], [true, 0.4], [false, 1]], 'the second meaning borrows the word');
  await page.selectOption('#mode', 'sayAll'); await page.selectOption('#pauseLen', '2');
  assert.deepStrictEqual(await voice(1001), [[false, 0.4], [true, 0.8], [false, 0.6], [false, 0.5], [true, 1], [false, 0.5]]);
  await page.selectOption('#pauseLen', 's5'); await page.click('#play');
  await page.waitForFunction(() => !$('sayNow').hidden && $('nowNo').hidden && /따라 말하세요/.test($('sayNow').textContent));
  await page.waitForFunction(() => $('sayNow').textContent === '지금 단어를 따라 말하세요');
  await page.waitForFunction(() => $('sayNow').hidden && !$('nowNo').hidden);
  await page.waitForFunction(() => !$('sayNow').hidden && $('sayNow').textContent === '지금 예문을 따라 말하세요');
  await context.close();
});

test('300 sentences: the order can be turned round, or one language played alone', async () => {
  const { page, context } = await open(null, { bundle: true });
  assert.deepStrictEqual(await page.$$eval('#mode option', o => o.map(x => x.value)), ['koen', 'enko', 'en', 'ko', 'custom']);
  await page.selectOption('#mode', 'ko');
  await page.evaluate(() => { window.PROGRAM_SECONDS = 3; });
  await page.click('#play');
  const order = await playedOrder(page, 400);
  assert.deepStrictEqual(order.slice(0, 4), [2, 3, 4, 2], order.join(','));   // 0.75s a sentence: one part only
  await context.close();
});

test('my own order: the English part is cut into its fast and slow readings, and tracks can be repeated, removed and remembered', async () => {
  const { page, context } = await open(null, { bundle: true, readings: true });
  assert.ok(await page.$eval('#patternBox', n => n.hidden));
  await page.selectOption('#mode', 'custom');
  assert.deepStrictEqual(await page.$$eval('#patternChips button', b => b.map(x => x.textContent)), ['1 한국어', '2 영어 빠르게', '3 영어 천천히']);
  // 한국어 once, then the fast reading three times
  await page.click('#patternChips button[data-index="2"]');
  await page.click('#patternAdd [data-part="b1"]'); await page.click('#patternAdd [data-part="b1"]');
  assert.deepStrictEqual(await page.$$eval('#patternChips button', b => b.map(x => x.textContent)), ['1 한국어', '2 영어 빠르게', '2 영어 빠르게', '2 영어 빠르게']);
  let started = false;   // a tapped row starts the new program itself
  await page.evaluate(() => { window.PROGRAM_SECONDS = 0.1; });   // one sentence a program
  const programLength = async () => {
    if (!started) await page.click('#play');
    started = false;
    await page.waitForFunction(() => { const a = document.getElementById('audio'); return (window.mediaLog.srcs || []).length >= 2 && a._end > 0 && a._end < 20; });
    const length = await page.evaluate(() => document.getElementById('audio')._end);
    await page.click('#play');   // pause
    return length;
  };
  // 0.5s Korean + 3 x fast reading (~0.56s), each with a 0.25s gap
  await page.evaluate(() => { window.mediaLog.srcs = []; });
  let length = await programLength();
  assert.ok(Math.abs(length - (0.75 + 3 * 0.81)) < 0.15, 'Korean + fast x3: ' + length);
  // track 1, track 2, track 1 again
  await page.click('#patternReset');
  await page.click('#patternChips button[data-index="2"]'); await page.click('#patternAdd [data-part="a"]');
  await page.evaluate(() => { window.mediaLog.srcs = []; }); started = true;
  await page.$eval('[data-no="3"] .text', n => n.click());   // a sentence outside the program that was playing
  length = await programLength();
  assert.ok(Math.abs(length - (0.75 + 0.81 + 0.75)) < 0.15, 'Korean, fast, Korean: ' + length);
  // the slow reading alone is the longer one
  await page.click('#patternChips button[data-index="0"]'); await page.click('#patternChips button[data-index="0"]'); await page.click('#patternChips button[data-index="0"]');
  await page.click('#play');
  await page.waitForFunction(() => /하나 이상/.test(document.getElementById('notice').textContent));
  await page.click('#patternAdd [data-part="b2"]');
  await page.evaluate(() => { window.mediaLog.srcs = []; }); started = true;
  await page.$eval('[data-no="4"] .text', n => n.click());
  length = await programLength();
  assert.ok(Math.abs(length - (0.76 + 0.25)) < 0.15, 'slow reading: ' + length);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sentencePrefsV1')));
  assert.strictEqual(saved.mode, 'custom'); assert.deepStrictEqual(saved.pattern, ['b2']);
  await context.close();
});

test('chunks: 1·2·3 twice, then 4·5·6 twice, and the player says which time it is', async () => {
  const { page, context } = await open(null, { bundle: true, items: MANY, prefs: { filter: 'all', mode: 'en', week: 'all', chunk: '3', chunkTimes: '2' } });
  assert.strictEqual(await page.inputValue('#chunk'), '3');
  assert.ok(!(await page.$eval('#chunkTimesLabel', n => n.hidden)));
  assert.match(await page.textContent('#settingsSummary'), /3문장씩 2번/);
  await page.click('#play');
  const order = await playedOrder(page, 1500);
  assert.deepStrictEqual(order.slice(0, 13), [1, 2, 3, 1, 2, 3, 4, 5, 6, 4, 5, 6, 7], order.join(','));
  await context.close();
});

test('chunks: changing the chunk while playing carries on from the sentence after the one playing', async () => {
  const { page, context } = await open(null, { bundle: true, items: MANY, prefs: { filter: 'all', mode: 'en', week: 'all' } });
  await page.selectOption('#mode', 'koen');   // 1.5s a sentence: room to change both settings inside sentence 2
  await page.click('#play');
  await waitNow(page, 2);
  await page.selectOption('#chunk', '2'); await page.selectOption('#chunkTimes', '3');
  const order = [2, ...await playedOrder(page, 1300)].filter((no, i, all) => !i || no !== all[i - 1]);
  const at = order.indexOf(3);
  assert.deepStrictEqual(order.slice(order.indexOf(2), order.indexOf(2) + 9), [2, 3, 4, 3, 4, 3, 4, 5, 6], order.join(','));
  await context.close();
});

test('the settings fold into one line and stay folded', async () => {
  const { page, context } = await open();
  assert.strictEqual(await page.getAttribute('#settingsToggle', 'aria-expanded'), 'true');
  await page.click('#settingsToggle');
  assert.ok(await page.$eval('#controls', n => n.hidden));
  assert.match(await page.textContent('#settingsSummary'), /못 외운 것만/);
  await page.reload();
  await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  assert.ok(await page.$eval('#controls', n => n.hidden));
  await context.close();
});

test('my own order: with chunks, the passes after the first follow their own order, and a pause gives time to repeat', async () => {
  const { page, context } = await open(null, { bundle: true, readings: true, prefs: { filter: 'all', week: 'all', mode: 'custom' } });
  assert.ok(await page.$eval('#repeatEditor', n => n.hidden), 'one order while nothing repeats');
  await page.selectOption('#chunk', '2');   // 2 times by default
  assert.ok(!(await page.$eval('#repeatEditor', n => n.hidden)));
  const chips = which => page.$$eval('.editor[data-which=' + which + '] [data-role=chips] button', b => b.map(x => x.textContent));
  assert.deepStrictEqual(await chips('repeat'), ['2 영어 빠르게']);
  // first time: Korean, fast x2; again: fast once
  await page.click('.editor[data-which=first] [data-role=chips] button[data-index="2"]');
  await page.click('.editor[data-which=first] [data-role=add] [data-part="b1"]');
  assert.deepStrictEqual(await chips('first'), ['1 한국어', '2 영어 빠르게', '2 영어 빠르게']);
  assert.match(await page.textContent('#settingsSummary'), /1→2→2 \/ 다시 2/);
  // sentences 2 and 3 first (0.75 + 2 x 0.81 each), then again (0.81 each): one chunk is ~6.36s
  await page.evaluate(() => { window.PROGRAM_SECONDS = 6.3; window.mediaLog.srcs = []; });
  await page.click('#play');
  await page.waitForFunction(() => { const a = document.getElementById('audio'); return (window.mediaLog.srcs || []).length >= 2 && a._end > 0 && a._end < 20; });
  let length = await page.evaluate(() => document.getElementById('audio')._end);
  assert.ok(Math.abs(length - (2 * 2.37 + 2 * 0.81)) < 0.3, 'chunk with a shorter second pass: ' + length);
  await page.click('#play');
  // the pause track lasts as long as the clip before it
  await page.click('.editor[data-which=repeat] [data-role=add] [data-part="p"]');
  assert.deepStrictEqual(await chips('repeat'), ['2 영어 빠르게', '4 따라 말할 시간']);
  await page.selectOption('#chunk', '1');
  await page.click('.editor[data-which=first] [data-role=chips] button[data-index="0"]');
  await page.click('.editor[data-which=first] [data-role=chips] button[data-index="0"]');
  await page.click('.editor[data-which=first] [data-role=add] [data-part="p"]');
  assert.deepStrictEqual(await chips('first'), ['2 영어 빠르게', '4 따라 말할 시간']);
  await page.evaluate(() => { window.PROGRAM_SECONDS = 0.1; window.mediaLog.srcs = []; });
  await page.$eval('[data-no="4"] .text', n => n.click());
  await page.waitForFunction(() => { const a = document.getElementById('audio'); return (window.mediaLog.srcs || []).length >= 2 && a._end > 0 && a._end < 20; });
  length = await page.evaluate(() => document.getElementById('audio')._end);
  assert.ok(Math.abs(length - 2 * 0.81) < 0.15, 'fast reading and as long a pause: ' + length);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sentencePrefsV1')));
  assert.deepStrictEqual(saved.pattern, ['b1', 'p']); assert.deepStrictEqual(saved.patternRepeat, ['b1', 'p']);
  await context.close();
});

test('my own order: the pause can be a multiple of the clip before it or a fixed number of seconds', async () => {
  const { page, context } = await open(null, { bundle: true, readings: true, prefs: { filter: 'all', week: 'all', mode: 'custom', pattern: ['b1'] } });
  assert.ok(await page.$eval('#pauseLabel', n => n.hidden), 'no pause track, no pause setting');
  await page.click('.editor[data-which=first] [data-role=add] [data-part="p"]');
  assert.ok(!(await page.$eval('#pauseLabel', n => n.hidden)));
  const programLength = async row => {
    await page.evaluate(() => { window.PROGRAM_SECONDS = 0.1; window.mediaLog.srcs = []; });
    await page.$eval('[data-no="' + row + '"] .text', n => n.click());
    await page.waitForFunction(() => { const a = document.getElementById('audio'); return (window.mediaLog.srcs || []).length >= 2 && a._end > 0 && a._end < 20; });
    const length = await page.evaluate(() => document.getElementById('audio')._end);
    await page.click('#play');
    return length;
  };
  // fast reading ~0.56s + 0.25s gap, then the pause + 0.25s gap
  await page.selectOption('#pauseLen', '2');
  let length = await programLength(2);
  assert.ok(Math.abs(length - (0.81 + 2 * 0.56 + 0.25)) < 0.15, 'twice the clip: ' + length);
  await page.selectOption('#pauseLen', 's3');
  length = await programLength(3);
  assert.ok(Math.abs(length - (0.81 + 3 + 0.25)) < 0.15, 'three seconds: ' + length);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sentencePrefsV1')));
  assert.strictEqual(saved.pauseLen, 's3');
  await context.close();
});

// Conversations use every sentence. Clips: Korean 0.5s, English fast 0.5s + pause + slow 0.7s.
const EVERY = Array.from({ length: 298 }, (_, i) => ({ ...ITEMS[1], no: i + 1, ko: '한국어 ' + (i + 1), en: 'English ' + (i + 1), state: '못외움' }));
const plain = async page => {   // the recording as it is, no music and no extra pauses
  await page.selectOption('#pace', 'normal'); await page.selectOption('#gap', '0');
  for (const on of await page.$$('#music button[aria-pressed="true"]')) await on.evaluate(n => n.click());
};
async function openTalk(options = {}) {
  const made = await open(null, { bundle: true, readings: true, items: EVERY, ...options });
  await made.page.evaluate(version => { DECKS.talk.voice.version = version; }, 'voiceB' in options ? 'test' : '');
  await made.page.click('[data-deck="talk"]');
  await made.page.waitForFunction(() => document.getElementById('title').textContent === '대화문' && /준비 완료/.test(document.getElementById('notice').textContent));
  return made;
}
const programEnd = async page => {
  await page.waitForFunction(() => { const a = document.getElementById('audio'); return (window.mediaLog.srcs || []).length >= 2 && a._end > 0; });
  return page.evaluate(() => document.getElementById('audio')._end);
};
const near = (value, wanted, slack, text) => assert.ok(Math.abs(value - wanted) < slack, text + ': ' + value + ', not ' + wanted);

test('conversations: six weeks of scenes, each from its own week, in the recording that is already on the phone', async () => {
  const { page, calls, context } = await openTalk();
  assert.strictEqual(await page.inputValue('#group'), 'w1');
  assert.strictEqual((await page.$$('#list h3')).length, 5); assert.strictEqual((await page.$$('#list .row')).length, 84);
  assert.match(await page.textContent('#list .row .text'), /A\. English 18한국어 18/);
  assert.strictEqual((await page.$$('#group optgroup')).length, 6);
  const strays = await page.evaluate(() => state.items.filter(item => Math.ceil(item.src / 50) !== item.week).length);
  assert.strictEqual(strays, 0); assert.strictEqual(await page.evaluate(() => new Set(state.items.map(item => item.src)).size), 298, 'every sentence is used');
  assert.deepStrictEqual(calls.filter(c => c.fn === 'sentenceDeckLoad').map(c => c.args[0]).filter((x, i, all) => all.indexOf(x) === i), ['s300']);
  assert.strictEqual(calls.filter(c => c.fn === 'sentenceAudioPart' && /^part/.test(c.args[0])).length, 2, 'the 300문장 audio is not downloaded again');
  for (const id of ['#weekLabel', '#filterLabel', '#orderLabel', '#startLabel', '#rangeLabel', '#rateLabel']) assert.ok(await page.$eval(id, n => n.hidden), id);
  await plain(page);
  await page.selectOption('#group', 'w3');
  assert.match(await page.textContent('#summary'), /3주차 · 대화 5편/);
  await page.selectOption('#group', { index: 3 });   // 모든 주차, 1주차 전체, scene 1, scene 2
  assert.strictEqual((await page.$$('#list .row')).length, 16);
  await page.click('#play');
  const order = await playedOrder(page, 700);
  assert.deepStrictEqual(order.slice(0, 5), [17, 18, 19, 20, 21], order.join(','));
  await page.click('#play');
  await page.$eval('[data-deck="s300"]', n => n.click());   // (the list is scrolling) back to the 300 sentences: its own settings are untouched
  await page.waitForFunction(() => document.getElementById('title').textContent === '300문장');
  assert.ok(!(await page.$eval('#filterLabel', n => n.hidden))); assert.ok(!(await page.$eval('#rateLabel', n => n.hidden)));
  assert.strictEqual(await page.inputValue('#filter'), 'left'); assert.strictEqual(await page.inputValue('#gap'), '0');
  assert.strictEqual((await page.$$('#music button[aria-pressed="true"]')).length, 0);
  await context.close();
});

test('conversations: "A 역할은 내가 말하기" leaves A a hint, time to speak and the answer', async () => {
  const { page, context } = await openTalk();
  await plain(page); await page.selectOption('#mode', 'roleA');
  await page.evaluate(() => { window.PROGRAM_SECONDS = 0.1; window.mediaLog.srcs = []; });
  await page.click('#play');
  near(await programEnd(page), 0.75 + 1.16 + 0.81, 0.15, 'my line');   // Korean, silence 1.2 x the slow reading, the answer
  await page.click('#play');
  await page.evaluate(() => { window.mediaLog.srcs = []; });
  await page.$eval('[data-no="3"] .text', n => n.click());
  near(await programEnd(page), 0.81, 0.15, 'the other one just speaks');
  await context.close();
});

test('conversations start slow, with a pause after each line; the pace and the pause can be chosen', async () => {
  const { page, context } = await openTalk();
  assert.deepStrictEqual(await page.evaluate(() => ['pace', 'gap'].map(id => document.getElementById(id).value)), ['slow', '0.6']);
  assert.ok(await page.evaluate(async () => (await heard(state.items[0], 'b1')) === (await clipPcm(state.items[0].src, 'b2'))), 'the recording itself, untouched');
  const seconds = (pace, gap) => page.evaluate(async ([pace, gap]) => {
    document.getElementById('pace').value = pace; document.getElementById('gap').value = gap;
    return (await voiceOf(state.items[0], 0, () => true)).reduce((sum, part) => sum + part.length, 0) / RATE;
  }, [pace, gap]);
  const normal = await seconds('normal', '0'), slow = await seconds('slow', '0'), xslow = await seconds('xslow', '0'), easy = await seconds('easy', '0');
  assert.ok(easy > normal + 0.1 && slow > normal + 0.1 && xslow > slow + 0.1, [normal, easy, slow, xslow].join(' '));
  near(await seconds('normal', '1.5') - normal, 1.5, 0.01, 'the pause');
  await context.close();
});

test('conversations: B has a voice of its own, A and the 300 sentences keep the recording', async () => {
  const { page, calls, context } = await openTalk({ voiceB: true });
  assert.doesNotMatch(await page.textContent('#notice'), /받지 못해/);
  const seconds = (who, part, pace) => page.evaluate(async ([who, part, pace]) => { document.getElementById('pace').value = pace; return (await heard(state.items.find(item => item.speaker === who), part)).length / RATE; }, [who, part, pace]);
  near(await seconds('B', 'b1', 'slow'), 1.3, 0.08, 'B slowly'); near(await seconds('B', 'b1', 'normal'), 0.9, 0.08, 'B naturally'); near(await seconds('B', 'b1', 'xslow'), 1.625, 0.1, 'B very slowly');
  assert.ok(await page.evaluate(async () => { document.getElementById('pace').value = 'slow'; const a = state.items.find(item => item.speaker === 'A'), b = state.items.find(item => item.speaker === 'B'); return (await heard(a, 'b1')) === (await clipPcm(a.src, 'b2')) && (await heard(b, 'a')) === (await clipPcm(b.src, 'a')); }), 'A and the Korean are the recording');
  assert.strictEqual(calls.filter(c => c.fn === 'sentenceAudioPart' && /^toeic-301/.test(c.args[0])).length, 4);
  await page.$eval('[data-deck="s300"]', n => n.click()); await page.waitForFunction(() => document.getElementById('title').textContent === '300문장' && /준비 완료/.test(document.getElementById('notice').textContent));
  assert.ok(await page.evaluate(() => !Object.values(clips).some(clip => clip.m)), 'not in 300문장');
  await context.close();
});

test('conversations: without the second voice both speak in the recording', async () => {
  const { page, context } = await openTalk({ voiceB: false });
  assert.match(await page.textContent('#notice'), /B 목소리를 받지 못해 원본/);
  assert.ok(await page.evaluate(async () => { const b = state.items.find(item => item.speaker === 'B'); return (await heard(b, 'b1')) === (await clipPcm(b.src, 'b2')); }));
  await context.close();
});

test('a new Korean recording replaces the saved one, also when the saved one is already playing', async () => {
  const { page, context } = await open(null, { bundle: true, toeicKorean: true });
  await page.click('[data-deck="toeic"]'); await page.waitForFunction(() => /준비 완료/.test(document.getElementById('notice').textContent));
  await page.selectOption('#mode', 'koen'); await page.waitForFunction(() => clips && clips[1001] && clips[1001].k && /준비 완료/.test(document.getElementById('notice').textContent));
  const length = () => page.evaluate(async () => (await clipPcm(1001, 'k')).length / RATE);
  const before = await length(); await page.click('#play'); await waitNow(page, 1001);
  const newer = bundleBytes(TOEIC.filter(i => i.group === 'Day 01'), 0.8).toString('base64');
  await page.evaluate(newer => {   // what the study API says a moment after the page has opened
    const old = JSON.parse(localStorage.getItem('sentenceDeckData:toeic')), was = api; const data = JSON.parse(JSON.stringify(old)); data.audio.groups['Day 101'].version = 'b';
    api = async (fn, args) => fn === 'sentenceDeckLoad' ? new Promise(ok => { window.answer = () => ok(data); }) : fn === 'sentenceAudioPart' && args[0] === 'toeic-101-part-00' ? newer : was(fn, args);
    loadDeck();
  }, newer);
  await page.waitForFunction(() => window.answer && clips && /준비 완료/.test(document.getElementById('notice').textContent));
  near(await length(), before, 0.01, 'the saved one first');
  await page.click('#play'); await page.waitForFunction(() => !document.getElementById('audio').paused);
  await page.evaluate(() => window.answer());
  await page.waitForFunction(() => /새 음성을 받았습니다/.test(document.getElementById('notice').textContent));
  near(await length(), 0.8, 0.08, 'then the new one'); assert.ok(!(await page.$eval('#audio', n => n.paused)), 'without stopping');
  await context.close();
});

test('the player at the bottom follows the sound when iOS sends no timeupdate', async () => {
  const { page, context } = await open(null, { bundle: true });
  await page.evaluate(() => window.addEventListener('timeupdate', event => event.stopImmediatePropagation(), true));
  await page.click('[data-deck="toeic"]'); await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  await page.click('#play'); await waitNow(page, 1001); await waitNow(page, 1002);
  assert.match(await page.textContent('#nowMain'), /Sentence 1002/); assert.strictEqual(await page.getAttribute('.row.current', 'data-no'), '1002');
  await context.close();
});

test('a far sentence silences the old one while its program is made, also when a setting is changed meanwhile', async () => {
  const { page, context } = await open(null, { bundle: true, items: EVERY.slice(0, 80), prefs: { filter: 'all', week: 'all' } });
  await page.evaluate(() => { window.PROGRAM_SECONDS = 5; }); await page.click('#play'); await waitNow(page, 2);
  const heardWhile = await page.evaluate(async () => {
    const real = clipPcm; let open; const gate = new Promise(ok => { open = ok; }); clipPcm = async (no, part) => { await gate; return real(no, part); };
    document.querySelector('[data-no="60"] .text').click(); const quiet = audio.getAttribute('src') === quietUrl;
    document.getElementById('gap').value = '1'; document.getElementById('gap').dispatchEvent(new Event('change')); await new Promise(ok => setTimeout(ok, 700)); open();
    return [quiet, document.getElementById('nowNo').textContent];
  });
  assert.ok(heardWhile[0], 'silence'); assert.match(heardWhile[1], /^60번/);
  await page.waitForFunction(() => onProgram() && program.segs[0].item.no === 60 && !audio.paused); assert.match(await page.textContent('#nowNo'), /^6[01]번/);
  await context.close();
});

test('the button to the top shows on a long list and leaves it there', async () => {
  const { page, context } = await open(null, { bundle: true, items: EVERY.slice(0, 80), prefs: { filter: 'all', week: 'all' } });
  assert.ok(!(await page.isVisible('#toTop')));
  await page.evaluate(() => scrollTo(0, 3000)); await page.waitForSelector('#toTop', { state: 'visible' });
  await page.click('#toTop'); await page.waitForFunction(() => scrollY === 0); await page.waitForSelector('#toTop', { state: 'hidden' });
  await page.click('#play'); await waitNow(page, 2); assert.strictEqual(await page.evaluate(() => scrollY), 0);
  await context.close();
});

test('another tab opens over the one that is playing; only one speaks, and the sign leads back', async () => {
  const { page, context } = await open(null, { bundle: true });
  await page.click('[data-deck="toeic"]'); await page.waitForFunction(() => document.getElementById('title').textContent === '토익 예문' && /준비 완료/.test(document.getElementById('notice').textContent));
  await page.click('#play'); await waitNow(page, 1001);
  await page.click('[data-deck="s300"]');
  const frame = await (await page.waitForSelector('iframe.view:not(.away)')).contentFrame();
  await frame.waitForFunction(() => document.getElementById('title').textContent === '300문장' && /준비 완료/.test(document.getElementById('notice').textContent));
  assert.ok(!(await page.isVisible('.app')));
  await waitNow(page, 1002);   // the TOEIC page goes on
  await frame.waitForFunction(() => /^토익 예문 재생 중 · 1002번/.test(document.getElementById('elsewhereGo').textContent));
  await frame.click('#elsewhereHold'); assert.ok(await page.$eval('#audio', n => n.paused)); assert.match(await frame.textContent('#elsewhereGo'), /멈춤/);
  await frame.click('#elsewhereHold'); assert.ok(!(await page.$eval('#audio', n => n.paused)));
  await frame.click('#play');   // now the 300 sentences speak
  await page.waitForFunction(() => document.getElementById('audio').paused); assert.ok(!(await frame.$eval('#audio', n => n.paused)));
  await frame.click('[data-deck="toeic"]'); await page.waitForSelector('.app', { state: 'visible' });
  assert.ok(!(await frame.$eval('#audio', n => n.paused)), 'still speaking behind');
  await page.waitForFunction(() => /^300문장 재생 중/.test(document.getElementById('elsewhereGo').textContent));
  await page.click('[data-deck="talk"]');   // this page is silent: it is reused
  await page.waitForFunction(() => document.getElementById('title').textContent === '대화문'); assert.strictEqual(await page.$$eval('iframe', all => all.length), 1);
  await page.click('#elsewhereGo'); await page.waitForSelector('iframe.view:not(.away)'); assert.strictEqual(await page.title(), '300문장');
  await context.close();
});

test('splitReadings keeps a soft first and last sound, and nothing more of the pause', async () => {
  const { page, context } = await open(null, { bundle: true });
  const [fast, slow] = await page.evaluate(() => {
    const parts = [[0.5, 12000], [0.1, 500], [1, 4], [0.2, 400], [0.8, 12000]], out = [];   // seconds, loudness
    parts.forEach(([s, level]) => { for (let i = 0; i < s * 22050; i++) out.push(Math.sin(i * 0.125) * level); });
    return splitReadings(Int16Array.from(out)).map(part => part.length / 22050);
  });
  assert.ok(fast > 0.62 && fast < 0.72, 'fast ' + fast); assert.ok(slow > 1.02 && slow < 1.12, 'slow ' + slow);
  await context.close();
});

test('reshape: another tempo keeps the pitch', async () => {
  const { page, context } = await openTalk();
  const made = await page.evaluate(() => {
    const tone = new Int16Array(RATE * 2).map((_, i) => Math.sin(i * 200 * 2 * Math.PI / RATE) * 9000);
    const read = tempo => { const out = reshape(tone, tempo), mid = out.subarray(4000, out.length - 6000); let up = 0; for (let i = 1; i < mid.length; i++) if (mid[i - 1] < 0 && mid[i] >= 0) up++; return { seconds: out.length / RATE, hz: up / (mid.length / RATE), level: loudness(mid) / loudness(tone) }; };
    return { slow: read(0.75), fast: read(1.2) };
  });
  near(made.slow.seconds, 2.667, 0.03, 'slower'); near(made.slow.hz, 200, 4, 'same pitch');
  near(made.fast.seconds, 1.667, 0.03, 'faster'); near(made.fast.hz, 200, 4, 'same pitch');
  Object.values(made).forEach(one => near(one.level, 1, 0.12, 'as loud'));
  await context.close();
});

test('speed: 300문장 is slowed in the program itself, and a change is heard from the next sentence', async () => {
  const { page, context } = await open(null, { bundle: true, items: EVERY.slice(0, 40) });
  const one = () => page.evaluate(async () => (await voiceOf(state.items[0], 0, () => true)).reduce((sum, part) => sum + part.length, 0) / RATE);
  const before = await one(); await page.click('#play'); await waitNow(page, 2);
  const programsBefore = await programs(page); await page.selectOption('#rate', '0.6');
  near(await one() - before, 0.667, 0.05, 'two clips of 0.5s at 0.6');
  await page.waitForFunction(n => (window.mediaLog.srcs || []).filter((v, i, all) => all.indexOf(v) === i).length - 1 > n, programsBefore);
  assert.strictEqual(await page.evaluate(() => audio.playbackRate), 1);
  await context.close();
});

test('background music: several songs follow each other under the voice and go on where they were', async () => {
  const { page, context } = await openTalk();
  assert.deepStrictEqual(await page.$$eval('#music button[aria-pressed="true"]', l => l.map(n => n.dataset.music)), ['night']);
  assert.strictEqual((await page.$$('#music button')).length, 6);
  await page.click('[data-music="lofi"]');
  assert.match(await page.textContent('#settingsSummary'), /♪ 2곡/);
  const heard = await page.evaluate(async () => {
    const music = await song(), [first, second] = music.parts.map(part => part.data.length), voice = new Int16Array(RATE * 2), end = mix(voice, music, 1000);
    document.getElementById('musicLevel').value = '0.45'; const more = new Int16Array(RATE * 2); mix(more, music, 1000);
    const over = new Int16Array(20000), after = mix(over, music, first - 5);
    return { parts: music.parts.length, all: music.length === first + second, seconds: music.length / RATE, end, quiet: Math.max(...voice), louder: Math.max(...more), after: after - first, wrap: mix(new Int16Array(10), music, music.length - 5), second: Math.max(...over.subarray(5)) };
  });
  assert.ok(heard.parts === 2 && heard.all && heard.seconds > 200, JSON.stringify(heard));
  assert.strictEqual(heard.end, 1000 + 44100); assert.strictEqual(heard.after, 19995); assert.strictEqual(heard.wrap, 5); assert.ok(heard.second > 0);
  assert.ok(heard.quiet > 50 && heard.louder > heard.quiet * 1.5, JSON.stringify(heard));
  await page.evaluate(() => { window.PROGRAM_SECONDS = 3; });
  await page.click('#play');
  const went = await page.waitForFunction(() => upcoming && upcoming.ready && program && { from: upcoming.ready.m0, to: program.cursor.m });
  const { from, to } = await went.jsonValue();
  assert.ok(from === to && to > 60000, from + ' ' + to);
  await context.close();
});

test('settings saved before this version still open: one word of music, no pace', async () => {
  const { page, context } = await open(null, { bundle: true, items: EVERY.slice(0, 6), prefs: { music: 'all', rate: '0.8' } });
  assert.deepStrictEqual(await page.$$eval('#music button[aria-pressed="true"]', l => l.map(n => n.dataset.music).sort()), ['bossa', 'night', 'swing']);
  assert.strictEqual(await page.inputValue('#rate'), '0.8');
  await context.close();
});

test('MP3: the chosen scene becomes one real MP3 file, with music, made on the phone', async () => {
  const { page, context } = await openTalk();
  await plain(page); await page.click('[data-music="blues"]');
  await page.selectOption('#group', { index: 2 });
  await page.click('#makeMp3');
  await page.waitForSelector('#saveMp3:not([hidden])');
  assert.match(await page.textContent('#saveMp3'), /파일 저장 \(0분 1[234]초/);   // 16 lines of 0.81s
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#saveMp3')]);
  assert.match(await page.getAttribute('#saveMp3', 'download'), /^대화문 1주차 1\. 친구 기다리기 \d{4}\.mp3$/);
  const file = path.join(os.tmpdir(), 'talk-' + process.pid + '.mp3'); await download.saveAs(file);
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration', '-of', 'json', file]));
  assert.strictEqual(info.streams[0].codec_name, 'mp3'); near(Number(info.format.duration), 13, 1, 'length');
  assert.ok(!(await page.$eval('#mode', n => n.disabled)), 'settings are free again');
  await page.selectOption('#pace', 'slow');
  assert.ok(await page.$eval('#saveMp3', n => n.hidden), 'a file that no longer matches is taken away');
  await context.close();
});

test('MP3: 300문장 can be saved too, and songs of one\'s own can play behind it', async () => {
  const { page, context } = await open(null, { bundle: true, items: EVERY.slice(0, 6) });
  const wavFile = name => ({ name, mimeType: 'audio/wav', buffer: twoReadings() });
  await page.setInputFiles('#ownSong', [wavFile('my song.wav'), wavFile('other.wav'), { name: 'notes.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not music') }]);
  await page.waitForFunction(() => /2곡을 넣었습니다.*notes.mp3/.test(document.getElementById('notice').textContent));
  assert.deepStrictEqual(await page.$$eval('#music button[aria-pressed="true"]', l => l.map(n => n.textContent)), ['♪ my song', '♪ other']);
  await page.click('#makeMp3');
  await page.waitForSelector('#saveMp3:not([hidden])');
  assert.match(await page.textContent('#saveMp3'), /0분 9초/);   // 6 x (0.75 + 0.75)
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('#music button[aria-pressed="true"]').length === 2);
  await page.click('#ownClear');
  await page.waitForFunction(() => document.querySelectorAll('#music button').length === 6);
  await context.close();
});
