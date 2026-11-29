"""Read the Korean translation of each TOEIC sentence aloud and store one clip bundle per Day.

The voice is an open model run here (sherpa-onnx, mimic3 Korean "kss"); no text leaves the runner except to the
study API. The bundle of Day N is saved as Day 100+N so the app can fetch it beside the recording's own bundle.
Nothing from the sheet is printed.
"""
import base64, json, os, re, struct, subprocess, sys, tempfile, time
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'toeic'))
from items import api

MODEL = os.environ.get('KO_MODEL_DIR', 'vits-mimic3-ko_KO-kss_low')
DAYS = [int(d) for d in os.environ.get('DAYS', '').split(',') if d.strip()]


def speakable(text):
    """Notes in brackets are for the eye only."""
    return re.sub(r'\s+', ' ', re.sub(r'\([^)]*\)', ' ', text)).strip()


def main():
    if not DAYS: print('No DAYS given; nothing to do.'); return 0
    import sherpa_onnx, soundfile as sf
    tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
        vits=sherpa_onnx.OfflineTtsVitsModelConfig(model=os.path.join(MODEL, 'ko_KO-kss_low.onnx'), tokens=os.path.join(MODEL, 'tokens.txt'), data_dir=os.path.join(MODEL, 'espeak-ng-data')),
        num_threads=2)))
    items = api('sentenceDeckLoad', 'toeic')['items']
    for day in DAYS:
        started, rows = time.time(), [it for it in items if it.get('group') == f'Day {day:02d}' and speakable(str(it.get('ko') or ''))]
        if not rows: print(f'Day {day:02d}: no translations yet'); continue
        index, body = {}, bytearray()
        with tempfile.TemporaryDirectory() as folder:
            wav, clip = os.path.join(folder, 'k.wav'), os.path.join(folder, 'k.m4a')
            for it in rows:
                audio = tts.generate(speakable(str(it['ko'])), sid=0, speed=1.0)
                sf.write(wav, audio.samples, audio.sample_rate)
                run = subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', '44100', '-c:a', 'aac', '-b:a', '56k', '-movflags', '+faststart', clip], capture_output=True, text=True)
                if run.returncode: sys.exit('ffmpeg failed: ' + run.stderr.strip()[-400:])
                data = open(clip, 'rb').read(); index[str(it['no'])] = [len(body), len(data), 0, 0]; body += data
        head = json.dumps(index, separators=(',', ':')).encode()
        data = b'SCB1' + struct.pack('>I', len(head)) + head + bytes(body)
        size = 2000000; total = (len(data) + size - 1) // size
        for i in range(total): api('toeicSaveBundlePart', 100 + day, i, total, base64.b64encode(data[i * size:(i + 1) * size]).decode())
        print(f'Day {day:02d}: {len(rows)} Korean readings, bundle {len(data) / 1e6:.1f} MB, {time.time() - started:.0f}s', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
