"""Read the Korean meaning of every TOEIC headword anew and put it behind the recording's own English word.

In the recording an entry begins "word, word, meaning". The English stays the recording's; the meaning is read by
the voice of the sentence translations (scripts/toeic_ko). The place where the Korean begins is found by listening to
the pieces between the pauses in both languages, since the word and its meaning are known. A second meaning of the
same word has no English before it, in the recording as here. The bundle of Day N is saved as Day 200+N, one clip per
sentence, and the app plays it in place of the recording's. Only numbers are printed, never any text.
"""
import base64, difflib, json, os, re, struct, subprocess, sys, tempfile, time
import numpy as np
HERE = os.path.dirname(__file__)
sys.path[:0] = [os.path.join(HERE, '..', 'toeic'), os.path.join(HERE, '..', 'toeic_ko')]
from items import api, pieces
from ko_tts import DAYS, GOOD, SPEAKER, Reader, letters, level_to, pcm, recording_level, trimmed

RATE, TRIES = 24000, 6


def spoken(meaning):
    """As a teacher reads it: notes in brackets left out, "~" said as "뭐뭐"."""
    text = re.sub(r'\([^)]*\)', '', meaning)
    for sign, word in (('~이 ', '뭐뭐가 '), ('~을 ', '뭐뭐를 '), ('~으로 ', '뭐뭐로 '), ('~', '뭐뭐')): text = text.replace(sign, word)
    return re.sub(r'\s+', ' ', text).strip(' ,')


def alike(a, b): return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() if a and b else 0.0


class Listener:
    def __init__(self):
        from faster_whisper import WhisperModel
        self.model = WhisperModel('small', device='cpu', compute_type='int8')

    def hear(self, samples, language):
        padded = np.concatenate([np.zeros(4800, np.float32), samples, np.zeros(4800, np.float32)])
        return ' '.join(s.text for s in self.model.transcribe(padded, language=language, beam_size=1, temperature=0, without_timestamps=True, condition_on_previous_text=False)[0])

    def split(self, audio, parts, head, meaning):
        """How many of the pieces are the English word: (count, likeness of the word, likeness of the meaning)."""
        word, ko = re.sub('[^a-z]', '', head.lower()), letters(re.sub(r'\([^)]*\)|~', '', meaning)); best = (0, 0.0, 0.0)
        cut = lambda some: audio[int(max(0, some[0][0] - 0.1) * 16000):int((some[-1][1] + 0.1) * 16000)]
        for k in range(len(parts) + 1):
            said = re.sub('[^a-z]', '', self.hear(cut(parts[:k]), 'en').lower()) if k else ''
            en = max(alike(said, word), alike(said, word * 2)); back = alike(letters(self.hear(cut(parts[k:]), 'ko')), ko) if k < len(parts) else 0.0
            if en + back > best[1] + best[2] + 0.01: best = (k, en, back)
        return best


def match(reader, samples, rate, text):
    """How well a reading is understood. A word this short needs silence around it, or the recognizer mishears it."""
    size = int(len(samples) / rate * 16000); quiet = np.zeros(8000, np.float32)
    heard = np.concatenate([quiet, np.interp(np.arange(size) * rate / 16000, np.arange(len(samples)), samples).astype(np.float32), quiet])
    said = ' '.join(s.text for s in reader.ear.transcribe(heard, language='ko', beam_size=1, temperature=0, without_timestamps=True, condition_on_previous_text=False)[0])
    return alike(letters(text), letters(said))


def read(reader, text, seed):
    """The best of a few readings: (match, samples, rate, tries)."""
    best = None
    for attempt in range(TRIES):
        reader.torch.manual_seed(seed * 10 + attempt)
        made, rate = reader.voice.generate_custom_voice(text=text + '.', language='Korean', speaker=SPEAKER, max_new_tokens=40 + 6 * len(text))
        samples = trimmed(np.asarray(made[0], np.float32), rate); score = match(reader, samples, rate, text)
        seconds, count = len(samples) / rate - 0.17, len(letters(text)) + 1.5 * text.count(',')
        if not 0.09 * count <= seconds <= 0.3 * count + 0.6: score -= 0.25   # a rush or a stall
        if best is None or score > best[0]: best = (score, samples, rate, attempt + 1)
        if score >= GOOD: break
    return best


def between(spans, begin, end): return [(max(a, begin), min(b, end)) for a, b in spans if min(b, end) - max(a, begin) > 0.12]


def day_bundle(day, rows, reader, listener, files):
    with tempfile.TemporaryDirectory() as folder:
        mp3, wav, clip = (os.path.join(folder, n) for n in ('a.mp3', 'a.wav', 'c.m4a'))
        with open(mp3, 'wb') as out:
            for i in range(files[day]): out.write(base64.b64decode(api('toeicSourcePart', day, i)))
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', mp3, '-vn', '-ac', '1', '-ar', '16000', wav], check=True)
        source = pcm(open(mp3, 'rb').read(), RATE); audio = pcm(open(wav, 'rb').read(), 16000); spans = pieces(wav)
        wanted, index, body, known, notes = recording_level(day), {}, bytearray(), {}, dict(again=0, weak=[], doubt=[], noword=[], words=0)
        import soundfile as sf
        for n, it in enumerate(rows):
            before = rows[n - 1] if n else None; begin, end = it['start'], it['enStart']
            head, meaning = it['example'], it['exampleKo']; text, first = spoken(meaning), not before or before['example'] != head
            back = max(before['end'] - 0.1, 0) if before and end - before['end'] < 8 else begin
            if end - begin < 0.8: begin = back   # the word stood apart from its sentence
            parts = between(spans, begin, end); count, en, ko = listener.split(audio, parts, head, meaning) if parts else (0, 0.0, 0.0)
            if first and not count and back < begin - 0.2:   # the word may lie before the entry
                more = between(spans, back, end); again = listener.split(audio, more, head, meaning)
                if again[0]: parts, (count, en, ko) = more, again
            if not first and en < 0.6: count = 0   # a second meaning has no word before it; what sounded like one is the old Korean
            if parts and (en < 0.6 or count == len(parts) if count else first): notes['doubt'].append((it['no'], len(parts), count, round(en, 2), round(ko, 2)))
            if first and not count: notes['noword'].append(it['no'])
            if text not in known: known[text] = read(reader, text, it['no'])
            score, voice, rate, tries = known[text]; notes['again'] += tries > 1
            if score < 0.85: notes['weak'].append((it['no'], len(letters(text)), round(score, 2)))
            voice = level_to(voice, rate, wanted)
            if rate != RATE: size = int(len(voice) / rate * RATE); voice = np.interp(np.arange(size) * rate / RATE, np.arange(len(voice)), voice).astype(np.float32)
            chunks = []
            if count:
                notes['words'] += 1; a, b = parts[0][0] - 0.1, parts[count - 1][1] + 0.08; word = source[int(max(0, a) * RATE):int(b * RATE)].copy()
                fade = np.linspace(0, 1, int(0.03 * RATE), dtype=np.float32); word[:len(fade)] *= fade; word[-len(fade):] *= fade[::-1]
                gap = min(0.6, max(0.35, parts[count][0] - parts[count - 1][1])) if count < len(parts) else 0.45
                chunks = [word, np.zeros(int((gap - 0.12) * RATE), np.float32)]
            sf.write(wav, np.concatenate(chunks + [voice, np.zeros(int(0.35 * RATE), np.float32)]), RATE)
            run = subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', '44100', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', clip], capture_output=True, text=True)
            if run.returncode: sys.exit('ffmpeg failed: ' + run.stderr.strip()[-400:])
            data = open(clip, 'rb').read(); index[str(it['no'])] = [len(body), len(data), 0, 0]; body += data
    head = json.dumps(index, separators=(',', ':')).encode()
    return b'SCB1' + struct.pack('>I', len(head)) + head + bytes(body), known, notes


def main():
    if not DAYS: print('No DAYS given; nothing to do.'); return 0
    items, files = api('sentenceDeckLoad', 'toeic')['items'], {f['day']: f['parts'] for f in api('toeicFiles')}
    reader, listener = Reader(), Listener()
    for day in DAYS:
        started, rows = time.time(), sorted((it for it in items if it.get('group') == f'Day {day:02d}'), key=lambda it: it['no'])
        if not rows or not all(spoken(it['exampleKo']) for it in rows): print(f'Day {day:02d}: a meaning is missing; skipped'); continue
        data, known, notes = day_bundle(day, rows, reader, listener, files)
        size = 2000000; total = (len(data) + size - 1) // size
        for i in range(total): api('toeicSaveBundlePart', 200 + day, i, total, base64.b64encode(data[i * size:(i + 1) * size]).decode())
        print(f'Day {day:02d}: {len(rows)} entries, {notes["words"]} with the word, mean match {np.mean([k[0] for k in known.values()]):.3f}, {notes["again"]} read again, '
              f'{len(data) / 1e6:.1f} MB in {total} parts, {time.time() - started:.0f}s\n  weak (no, syllables, match): {notes["weak"]}\n'
              f'  doubtful cut (no, pieces, English, word, meaning): {notes["doubt"]}\n  first meaning without the word: {notes["noword"]}', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
