"""Mark in every "word + new meaning" clip (Day 200+N, made by scripts/toeic_words) where the Korean begins.

The app plays the two at different speeds and leaves time between them to say the word. The English in a clip is a copy
of the recording, so its end is found by laying the recording's pieces over the clip: no speech recognizer and no new
audio. The index entry [offset, length, 0, 0] becomes [offset, length, place in ms, 1]; 0 ms = the clip has no English.
Run it again after scripts/toeic_words has made a Day anew. Only numbers are printed. SAVE=1 stores the result.
"""
import base64, json, os, struct, subprocess, sys, tempfile, time
import numpy as np
HERE = os.path.dirname(__file__)
sys.path[:0] = [os.path.join(HERE, '..', n) for n in ('toeic', 'toeic_ko', 'toeic_words')]
from items import api, pieces
from ko_tts import DAYS, pcm
from meanings import RATE, between

SAVE = os.environ.get('SAVE') == '1'


def same(clip, source, at, length, start):
    """How alike clip[at:] and the recording from `start` on are, over `length` samples (a few ms of shift allowed)."""
    best, room = 0.0, int(0.06 * RATE); piece = source[start:start + length]
    if at + length > len(clip) or len(piece) < length: return 0.0
    for shift in range(-room, room + 1):
        part = clip[max(0, at + shift):at + shift + length]
        if len(part) < length: continue
        power = float(np.sqrt((part[::4] ** 2).sum() * (piece[::4] ** 2).sum())); best = max(best, float((part[::4] * piece[::4]).sum()) / power if power else 0.0)
    return best


def place(clip, source, spans, windows):
    """(ms where the Korean begins or 0, likeness of the last English piece, silence there, likeness of the next piece)."""
    for begin, end in windows:
        parts = between(spans, begin, end)
        if not parts: continue
        a, count, last, after = parts[0][0] - 0.1, 0, 0.0, 0.0
        for x, y in parts:
            after = same(clip, source, int((x - a) * RATE), int(min(y - x, 0.5) * RATE), int(x * RATE))
            if after < 0.6: break
            count, last, after = count + 1, after, 0.0
        if not count: continue
        gap = min(0.6, max(0.35, parts[count][0] - parts[count - 1][1])) if count < len(parts) else 0.45
        word = parts[count - 1][1] + 0.08 - a; quiet = clip[int((word + 0.06) * RATE):int((word + gap - 0.18) * RATE)]
        return round((word + (gap - 0.12) / 2) * 1000), last, float(np.abs(quiet).max()) if len(quiet) else 1.0, after
    return 0, 0.0, 0.0, 0.0


def load(group):
    data = b''.join(base64.b64decode(api('sentenceAudioPart', part['name'])) for part in group['parts'])
    size = struct.unpack('>I', data[4:8])[0]; return json.loads(data[8:8 + size]), data[8 + size:]


def mark(index, body, rows, source, spans):
    out, notes = {}, dict(word=0, odd=[])
    for n, it in enumerate(rows):
        at, length = index[str(it['no'])][:2]; before = rows[n - 1] if n else None; begin, end = it['start'], it['enStart']
        back = max(before['end'] - 0.1, 0) if before and end - before['end'] < 8 else begin
        ms, like, quiet, after = place(pcm(body[at:at + length], RATE), source, spans, [(begin, end), (back, end)] if end - begin >= 0.8 else [(back, end)])
        out[str(it['no'])] = [at, length, ms, 1]; notes['word'] += ms > 0
        if ms and (quiet > 0.01 or like < 0.8 or after > 0.4): notes['odd'].append((it['no'], ms, round(like, 2), round(quiet, 3), round(after, 2)))
    return out, notes


def main():
    deck = api('sentenceDeckLoad', 'toeic'); groups, files = deck['audio']['groups'], {f['day']: f['parts'] for f in api('toeicFiles')}
    for day in DAYS:
        started, rows = time.time(), sorted((it for it in deck['items'] if it.get('group') == f'Day {day:02d}'), key=lambda it: it['no'])
        index, body = load(groups[f'Day {200 + day}'])
        with tempfile.TemporaryDirectory() as folder:
            mp3, wav = os.path.join(folder, 'a.mp3'), os.path.join(folder, 'a.wav')
            with open(mp3, 'wb') as out:
                for i in range(files[day]): out.write(base64.b64decode(api('toeicSourcePart', day, i)))
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', mp3, '-vn', '-ac', '1', '-ar', '16000', wav], check=True)
            source, spans = pcm(open(mp3, 'rb').read(), RATE), pieces(wav)
        marked, notes = mark(index, body, rows, source, spans)
        print(f'Day {day:02d}: {len(rows)} entries, {notes["word"]} with the word, {time.time() - started:.0f}s, odd (no, ms, likeness, silence, next piece): {notes["odd"]}', flush=True)
        if SAVE and set(marked) == set(index):
            head = json.dumps(marked, separators=(',', ':')).encode(); data = b'SCB1' + struct.pack('>I', len(head)) + head + body
            size = 2000000; total = (len(data) + size - 1) // size
            for i in range(total): api('toeicSaveBundlePart', 200 + day, i, total, base64.b64encode(data[i * size:(i + 1) * size]).decode())
    return 0


if __name__ == '__main__':
    sys.exit(main())
