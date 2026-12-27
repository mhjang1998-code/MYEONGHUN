"""Look for sentences whose beginning or end is cut off: in the clips themselves and where the app splits them.

For each of the 300문장 clips it measures, in ms, how much sound (clearly over the noise of the pause) lies outside the
app's cuts, and lets a speech recognizer say whether the first or last word is still heard (only with --ear: it takes half an hour). Prints numbers only.
"""
import difflib, os, re, sys
import numpy as np
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.dirname(__file__))
from split_check import api, bundle, pcm, split_readings, RATE, FRAME

SMALL = 110   # 5 ms


def levels(s):
    n = len(s) // SMALL
    return np.sqrt((s[:n * SMALL].astype(np.float64).reshape(n, SMALL) ** 2).mean(axis=1))


def lost(s, cut):
    """Sound beyond the app's cuts inside the pause: (after the first reading, before the second) in ms."""
    end, start, _ = cut; pause = levels(s[end:start])
    if len(pause) < 10: return 0, 0
    floor = max(np.percentile(pause, 20) * 2.5, 12); over = pause > floor
    def run(flags):   # how far sound goes on from the edge, forgiving gaps of 40 ms
        far = quiet = 0
        for i, on in enumerate(flags):
            quiet = 0 if on else quiet + 1
            if on: far = i + 1
            if quiet > 8: break
        return far * 5
    return run(over), run(over[::-1])


PROFILE = [35, 205, 246, 30, 54, 71, 95, 48]


def shape(no, b, cut):
    """The loudness (dB under the loud parts, 20 ms steps) at the start and around the cuts; | marks the cut."""
    lv = levels(b); loud = np.percentile(lv, 95); n = len(lv) // 4; db = np.round(20 * np.log10(np.maximum(np.sqrt((lv[:n * 4].reshape(n, 4) ** 2).mean(axis=1)), 1) / loud)).astype(int)
    c, d = cut[0] // (4 * SMALL), cut[1] // (4 * SMALL); t = lambda x: ' '.join(str(-v) for v in x)
    print(f'{no} start: {t(db[:30])}\n{no} fast ends: {t(db[c - 12:c])} | {t(db[c:c + 14])}\n{no} slow begins: {t(db[d - 30:d])} | {t(db[d:d + 20])}', flush=True)


def main():
    deck = api('sentenceDeckLoad', 's300'); index, body = bundle(deck['audio']['parts'])
    text = {it['no']: str(it['en']) for it in deck['items']}; rows = {}
    def measure(no):
        e = index[str(no)]; a, b = pcm(body[e[0]:e[0] + e[1]]), pcm(body[e[2]:e[2] + e[3]]); cut = split_readings(b)
        la, lb = levels(a), levels(b); loud = np.percentile(lb, 95); on = np.flatnonzero(lb > loud * 0.08); off = len(lb) - 1 - on[-1]
        tail, lead = lost(b, cut)
        return no, dict(lead=int(on[0] * 5), end=int(off * 5), start_level=round(float(lb[2:12].mean() / loud), 3), before=round(float(la[-20:].mean() / loud), 3), tail_lost=tail, lead_lost=lead), b, cut
    with ThreadPoolExecutor(4) as pool: found = list(pool.map(measure, [n for n in sorted(text) if str(n) in index]))
    rows = {no: row for no, row, b, cut in found}
    if '--ear' in sys.argv: listen(found, text)
    show = lambda label, nos: print(f'{label}: {len(nos)} {nos[:60]}', flush=True)
    for n in (35, 1, 2, 3): print('no', n, rows[n])
    profile = {no: (b, cut) for no, row, b, cut in found}
    for n in PROFILE: shape(n, *profile[n])
    print('longest lead_lost:', sorted(((r['lead_lost'], n) for n, r in rows.items()), reverse=True)[:25])
    print('longest tail_lost:', sorted(((r['tail_lost'], n) for n, r in rows.items()), reverse=True)[:25])
    print('softest starts (level, ms before the first loud sound):', sorted((r['start_level'], r['lead'], n) for n, r in rows.items() if r['lead'] <= 60)[-25:])
    q = lambda k: [round(float(x), 3) for x in np.percentile([r[k] for r in rows.values()], [5, 50, 95, 100])]
    for k in ('lead', 'end', 'start_level', 'before', 'tail_lost', 'lead_lost'): print(k, '(5/50/95/100%)', q(k))
    show('slow reading: sound of 30 ms or more before the cut', [n for n, r in rows.items() if r['lead_lost'] >= 30])
    show('fast reading: sound of 60 ms or more after the cut', [n for n, r in rows.items() if r['tail_lost'] >= 60])
    show('clip begins in the middle of sound', [n for n, r in rows.items() if r['lead'] <= 20 and r['start_level'] > 0.05])
    show('sound right before the clip', [n for n, r in rows.items() if r['before'] > 0.05])
    show('clip ends in the middle of sound', [n for n, r in rows.items() if r['end'] <= 20])
    if '--ear' not in sys.argv: return
    show('first word not heard, fast', [n for n, r in rows.items() if not r['fast_first']]); show('first word not heard, slow', [n for n, r in rows.items() if not r['slow_first']])
    show('first word heard only with 0.3 s more', [n for n, r in rows.items() if not r['slow_first'] and r['slow+_first']])
    show('last word not heard, fast', [n for n, r in rows.items() if not r['fast_last']]); show('last word not heard, slow', [n for n, r in rows.items() if not r['slow_last']])


def listen(found, text):
    from faster_whisper import WhisperModel
    ear = WhisperModel('small.en', device='cpu', compute_type='int8'); words = lambda t: re.sub(r"[^a-z0-9' ]", ' ', t.lower().replace('’', "'")).split()
    def said(s):
        x = s.astype(np.float32) / 32768; n = int(len(x) / RATE * 16000)
        return words(' '.join(p.text for p in ear.transcribe(np.interp(np.arange(n) * RATE / 16000, np.arange(len(x)), x).astype(np.float32), language='en', beam_size=1)[0]))
    for no, row, b, cut in found:
        want = words(text[no]); row['words'] = len(want)
        for name, part in (('fast', b[:cut[0]]), ('slow', b[cut[1]:]), ('slow+', b[max(0, cut[1] - int(RATE * 0.3)):])):
            got = said(part); row[name] = round(difflib.SequenceMatcher(None, want, got).ratio(), 2)
            row[name + '_first'] = bool(got) and got[0] == want[0]; row[name + '_last'] = bool(got) and got[-1] == want[-1]


if __name__ == '__main__':
    main()
