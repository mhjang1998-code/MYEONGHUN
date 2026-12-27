"""Check that each English clip holds two readings (fast, then slow) with a pause between them.

The app splits the English part of every sentence at that pause (splitReadings in docs/sentences.html); this runs
the same rule on the real 300문장 and TOEIC Day 01 bundles and prints only counts and durations, never any text.
"""
import base64, json, os, struct, subprocess, sys, tempfile
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'toeic'))
from items import api

RATE, FRAME = 22050, 441


def split_readings(s):
    """Same rule as splitReadings() in docs/sentences.html: the longest pause in the middle part of the clip."""
    n = len(s) // FRAME
    if n < 20: return None
    rms = np.sqrt((s[:n * FRAME].astype(np.float64).reshape(n, FRAME) ** 2).mean(axis=1))
    loud = np.percentile(rms, 95)
    if loud < 300: return None
    quiet, best, i = rms < loud * 0.08, None, 0
    while i < n:
        if not quiet[i]: i += 1; continue
        j = i
        while j < n and quiet[j]: j += 1
        if i > n * 0.1 and j < n * 0.85 and j - i >= 8 and (best is None or j - i > best[1] - best[0]): best = (i, j)
        i = j
    if not best: return None
    a, b = best; pause = np.sort(rms[a:b]); floor = max(12, pause[int(len(pause) * 0.2)] * 2.5)
    def reach(at):   # weak sounds beyond the limit, down to the noise of the pause
        far = k = 0
        while k < (b - a) / 2 - 3 and k <= far + 2:
            if rms[at(k)] > floor: far = k + 1
            k += 1
        return far
    return (a + reach(lambda k: a + k) + 3) * FRAME, (b - reach(lambda k: b - 1 - k) - 3) * FRAME, b - a


def bundle(parts):
    data = b''.join(base64.b64decode(api('sentenceAudioPart', p['name'])) for p in parts)
    assert data[:4] == b'SCB1'
    size = struct.unpack('>I', data[4:8])[0]
    return json.loads(data[8:8 + size]), data[8 + size:]


def pcm(clip):
    with tempfile.NamedTemporaryFile(suffix='.m4a') as f:
        f.write(clip); f.flush()
        out = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', f.name, '-f', 's16le', '-ac', '1', '-ar', str(RATE), '-'], capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.int16)


def report(name, index, body):
    found, slower, gaps, ratios, b1s, b2s, misses = 0, 0, [], [], [], [], []
    for no, e in index.items():
        s = pcm(body[e[2]:e[2] + e[3]])
        cut = split_readings(s)
        if not cut: misses.append(round(len(s) / RATE, 1)); continue
        found += 1; b1, b2 = cut[0] / RATE, (len(s) - cut[1]) / RATE
        b1s.append(b1); b2s.append(b2); slower += b2 > b1; gaps.append(cut[2] * FRAME / RATE); ratios.append(cut[0] / len(s))
    q = lambda v: [round(float(x), 2) for x in np.percentile(v, [5, 50, 95])] if v else []
    print(f'{name}: {len(index)} clips, split {found}, second reading longer {slower}')
    print(f'  pause s (5/50/95%): {q(gaps)}  split at fraction: {q(ratios)}  first s: {q(b1s)}  second s: {q(b2s)}')
    print(f'  not split, clip lengths s: {sorted(misses)[:40]}')


if __name__ == '__main__':
    s300 = api('sentenceDeckLoad', 's300')['audio']['parts']
    report('300문장', *bundle(s300))
    toeic = api('sentenceDeckLoad', 'toeic')['audio']['groups'].get('Day 01')
    if toeic: report('토익 Day 01', *bundle(toeic['parts']))
