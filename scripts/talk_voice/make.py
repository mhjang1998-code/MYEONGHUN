"""Read the 300 sentences in a second voice, for speaker B of the conversations.

The voice is an open model run here (Supertonic 3, "M1", an American man); no text leaves the runner except to the study
API. Each sentence is read twice, like the recording: at a natural speed, and slowly, at about the pace of the
recording's own slow reading. Every reading is written down again by a speech recognizer and read anew when it
does not match. The clips are as loud as the recording and are stored as the bundle of "Day 301" (first clip: natural,
second: slow). Only numbers are printed.
"""
import base64, difflib, json, os, re, struct, subprocess, sys, tempfile, time
import numpy as np
for folder in ('toeic', 'toeic_ko', 'sentences'): sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', folder))
from items import api
from ko_tts import level_to, loudness, trimmed
from split_check import bundle, pcm, split_readings, RATE

SLOT, VOICE, STEPS, TRIES, GOOD = 301, 'M1', 16, 5, 0.95


def letters(text):
    text = text.lower().replace('’', "'")
    for short, full in (("i'm", 'i am'), ("n't", ' not'), ("'ll", ' will'), ("'re", ' are'), ("'ve", ' have'), ("it's", 'it is'), ("that's", 'that is'), ("what's", 'what is'), ("let's", 'let us')): text = text.replace(short, full)
    return re.sub(r'[^a-z0-9]', '', text)


class Reader:
    def __init__(self):
        import supertonic
        from faster_whisper import WhisperModel
        self.voice = supertonic.TTS(); self.style = self.voice.get_voice_style(VOICE); self.rate = 44100
        self.ear = WhisperModel('small.en', device='cpu', compute_type='int8')

    def make(self, text, speed, seed):
        np.random.seed(seed)
        made = self.voice.synthesize(text, voice_style=self.style, lang='en', total_steps=STEPS, speed=speed)[0]
        return trimmed(np.asarray(made, np.float32).reshape(-1), self.rate)

    def match(self, samples, text):
        size = int(len(samples) / self.rate * 16000)
        heard = np.interp(np.arange(size) * self.rate / 16000, np.arange(len(samples)), samples).astype(np.float32)
        said = ' '.join(part.text for part in self.ear.transcribe(heard, language='en', beam_size=3)[0])
        return difflib.SequenceMatcher(None, letters(text), letters(said), autojunk=False).ratio()

    def read(self, text, speed, seed):
        best = None
        for attempt in range(TRIES):
            samples = self.make(text, speed, seed * 10 + attempt); score = self.match(samples, text)
            if best is None or score > best[0]: best = (score, samples, attempt + 1)
            if score >= GOOD: break
        return best


def main():
    started, deck = time.time(), api('sentenceDeckLoad', 's300'); reader = Reader()
    items = sorted((it for it in deck['items'] if str(it.get('en') or '').strip()), key=lambda it: it['no'])
    index, body = bundle(deck['audio']['parts']); levels, paces = [], []
    for it in items[::8]:   # how loud the recording is, and how much longer its slow reading takes than this voice
        entry = index.get(str(it['no']))
        if not entry: continue
        samples = pcm(body[entry[2]:entry[2] + entry[3]]); cut = split_readings(samples)
        if not cut: continue
        slow = trimmed(samples[cut[1]:].astype(np.float32) / 32768, RATE); levels.append(loudness(slow, RATE))
        paces.append(len(reader.make(it['en'], 1.0, 1)) / reader.rate / (len(slow) / RATE))
    level, slow_speed = float(np.median(levels)), float(np.clip(np.median(paces), 0.7, 0.9))
    print(f'recording: level {level:.3f}, this voice takes {np.median(paces):.2f} of its slow reading; slow speed {slow_speed:.2f}', flush=True)
    index, body, weak, again, seconds = {}, bytearray(), {}, 0, [0.0, 0.0]
    with tempfile.TemporaryDirectory() as folder:
        wav, clip = os.path.join(folder, 'v.wav'), os.path.join(folder, 'v.m4a')
        import soundfile as sf
        for it in items:
            entry = []
            for n, speed in enumerate((1.0, slow_speed)):
                score, samples, tries = reader.read(str(it['en']).strip(), speed, int(it['no'])); again += tries > 1; seconds[n] += len(samples) / reader.rate
                if score < 0.9: weak.setdefault(it['no'], []).append(round(score, 2))
                sf.write(wav, level_to(samples, reader.rate, level), reader.rate)
                run = subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', '44100', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', clip], capture_output=True, text=True)
                if run.returncode: sys.exit('ffmpeg failed: ' + run.stderr.strip()[-400:])
                data = open(clip, 'rb').read(); entry += [len(body), len(data)]; body += data
            index[str(it['no'])] = entry
    head = json.dumps(index, separators=(',', ':')).encode(); data = b'SCB1' + struct.pack('>I', len(head)) + head + bytes(body)
    size = 2000000; total = (len(data) + size - 1) // size
    for i in range(total): api('toeicSaveBundlePart', SLOT, i, total, base64.b64encode(data[i * size:(i + 1) * size]).decode())
    print(f'{len(items)} sentences, natural {seconds[0]:.0f}s, slow {seconds[1]:.0f}s, {again} read again, below 0.9: {weak}, '
          f'{total} parts, {len(data) / 1e6:.1f} MB, {time.time() - started:.0f}s', flush=True)


if __name__ == '__main__':
    main()
