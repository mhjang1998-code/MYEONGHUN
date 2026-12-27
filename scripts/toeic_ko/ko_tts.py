"""Read the Korean translation of each TOEIC sentence aloud and store one clip bundle per Day.

The voice is an open model run here (Qwen3-TTS, its Korean speaker "Sohee"); no text leaves the runner except to the
study API. Every reading is written down again by a speech recognizer and read anew when it does not match, and
is made as loud as the recording it is played beside. The bundle of Day N is saved as Day 100+N so the app can fetch
it beside the recording's own bundle. Nothing from the sheet is printed.
"""
import base64, difflib, json, os, re, struct, subprocess, sys, tempfile, time
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'toeic'))
from items import api

MODEL, SPEAKER = 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', 'Sohee'
DAYS = [int(d) for d in os.environ.get('DAYS', '').split(',') if d.strip()]
TRIES, GOOD = 4, 0.93
DIGITS = str.maketrans('0123456789', '영일이삼사오육칠팔구')


def speakable(text):
    """Notes in brackets are for the eye only."""
    return re.sub(r'\s+', ' ', re.sub(r'\([^)]*\)', ' ', text)).strip()


def letters(text):
    return re.sub(r'[^가-힣A-Za-z]', '', text.translate(DIGITS)).lower()


def pcm(data, rate):
    """Decode any audio bytes to mono samples from -1 to 1."""
    with tempfile.NamedTemporaryFile(suffix='.bin') as file:
        file.write(data); file.flush()
        run = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', file.name, '-ac', '1', '-ar', str(rate), '-f', 's16le', '-'], capture_output=True)
    return np.frombuffer(run.stdout, np.int16).astype(np.float32) / 32768


def loudness(samples, rate):
    """RMS of the parts where someone speaks (20 ms frames within 30 dB of the loudest)."""
    size = rate // 50; frames = samples[:len(samples) // size * size].reshape(-1, size)
    if not len(frames): return 0.0
    level = np.sqrt((frames ** 2).mean(axis=1)); return float(np.sqrt((level[level > level.max() / 31.6] ** 2).mean()))


def recording_level(day):
    """How loud the Day's own recording is, from a few of its English readings."""
    group = (api('sentenceDeckLoad', 'toeic')['audio'].get('groups') or {}).get(f'Day {day:02d}')
    if not group: return 0.0
    data = b''.join(base64.b64decode(api('sentenceAudioPart', part['name'])) for part in group['parts'])
    size = struct.unpack('>I', data[4:8])[0]; index, body = json.loads(data[8:8 + size]), data[8 + size:]
    levels = [loudness(pcm(body[at:at + length], 16000), 16000) for _, _, at, length in list(index.values())[::6]]
    return float(np.median(levels)) if levels else 0.0


def trimmed(samples, rate):
    """Without the silence around the speech, but for a short breath at the end."""
    size = rate // 100; frames = samples[:len(samples) // size * size].reshape(-1, size); level = np.sqrt((frames ** 2).mean(axis=1))
    loud = np.flatnonzero(level > level.max() / 100)
    return samples[max(0, loud[0] - 4) * size:(loud[-1] + 13) * size] if len(loud) else samples


def level_to(samples, rate, wanted):
    """At the wanted loudness; peaks are rounded off, never cut."""
    now = loudness(samples, rate); out = samples * (wanted / now if wanted and now else 1.0)
    over = np.abs(out) > 0.8; out[over] = np.sign(out[over]) * (0.8 + 0.18 * np.tanh((np.abs(out[over]) - 0.8) / 0.18))
    return out


class Reader:
    def __init__(self):
        import torch
        from faster_whisper import WhisperModel
        from qwen_tts import Qwen3TTSModel
        self.torch = torch; torch.set_num_threads(os.cpu_count() or 4)
        cpu = open('/proc/cpuinfo').read(); fast = 'avx512_bf16' in cpu or 'amx_bf16' in cpu   # without these the short format is many times slower
        print('processor:', re.search(r'model name\s*: (.*)', cpu)[1], '| short format:', fast, flush=True)
        self.voice = Qwen3TTSModel.from_pretrained(MODEL, device_map='cpu', dtype=torch.bfloat16 if fast else torch.float32)
        self.ear = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8')

    def match(self, samples, rate, text):
        size = int(len(samples) / rate * 16000)
        heard = np.interp(np.arange(size) * rate / 16000, np.arange(len(samples)), samples).astype(np.float32)
        said = ' '.join(part.text for part in self.ear.transcribe(heard, language='ko', beam_size=1)[0])
        return difflib.SequenceMatcher(None, letters(text), letters(said), autojunk=False).ratio()

    def read(self, text, seed):
        """The best of a few readings: (match, samples, rate, tries)."""
        best = None
        for attempt in range(TRIES):
            self.torch.manual_seed(seed * 10 + attempt)
            made, rate = self.voice.generate_custom_voice(text=text, language='Korean', speaker=SPEAKER, max_new_tokens=60 + 6 * len(text))
            samples = trimmed(np.asarray(made[0], np.float32), rate); score = self.match(samples, rate, text)
            pace = len(letters(text)) / (len(samples) / rate)   # syllables a second; far off means a stall or a rush
            if not 3 <= pace <= 9: score -= 0.2
            if best is None or score > best[0]: best = (score, samples, rate, attempt + 1)
            if score >= GOOD: break
        return best


def main():
    if not DAYS: print('No DAYS given; nothing to do.'); return 0
    import soundfile as sf
    items, reader = api('sentenceDeckLoad', 'toeic')['items'], Reader()
    for day in DAYS:
        started, rows = time.time(), [it for it in items if it.get('group') == f'Day {day:02d}' and speakable(str(it.get('ko') or ''))]
        if not rows: print(f'Day {day:02d}: no translations yet'); continue
        index, body, scores, seconds, again, wanted = {}, bytearray(), [], 0.0, 0, recording_level(day)
        with tempfile.TemporaryDirectory() as folder:
            wav, clip = os.path.join(folder, 'k.wav'), os.path.join(folder, 'k.m4a')
            for it in rows:
                score, samples, rate, tries = reader.read(speakable(str(it['ko'])), int(it['no']))
                scores.append((round(score, 2), it['no'])); again += tries > 1; seconds += len(samples) / rate
                sf.write(wav, level_to(samples, rate, wanted), rate)
                run = subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', '44100', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', clip], capture_output=True, text=True)
                if run.returncode: sys.exit('ffmpeg failed: ' + run.stderr.strip()[-400:])
                data = open(clip, 'rb').read(); index[str(it['no'])] = [len(body), len(data), 0, 0]; body += data
        head = json.dumps(index, separators=(',', ':')).encode()
        data = b'SCB1' + struct.pack('>I', len(head)) + head + bytes(body)
        size = 2000000; total = (len(data) + size - 1) // size
        for i in range(total): api('toeicSaveBundlePart', 100 + day, i, total, base64.b64encode(data[i * size:(i + 1) * size]).decode())
        weak = [no for score, no in sorted(scores) if score < 0.85]
        print(f'Day {day:02d}: {len(rows)} Korean readings, {seconds:.0f}s of speech, level {wanted:.3f}, {again} read again, '
              f'mean match {sum(s for s, _ in scores) / len(scores):.3f}, below 0.85: {weak}, bundle {len(data) / 1e6:.1f} MB, {time.time() - started:.0f}s', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
