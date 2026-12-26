"""Compose and render the study app's background jazz (docs/music/*.mp3).

Original pieces written here note by note (common ii-V-I style harmony, seeded improvisation), played by FluidSynth
with the MIT-licensed FluidR3 GM soundfont, so nothing in them belongs to anyone else.
  apt install fluidsynth fluid-soundfont-gm ffmpeg; pip install mido; python scripts/music/jazz.py
"""
import os, random, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
import mido

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'docs', 'music')
FONT = '/usr/share/sounds/sf2/FluidR3_GM.sf2'
ROOTS = dict(zip(['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'], range(12)))
SHAPES = {'maj': [4, 7, 11, 14], 'm': [3, 7, 10, 14], '7': [4, 9, 10, 14], '6': [4, 7, 9, 14], 'o': [3, 6, 9, 12]}
SCALES = {'maj': [0, 2, 4, 7, 9, 11], 'm': [0, 2, 3, 5, 7, 10], '7': [0, 2, 4, 7, 9, 10], '6': [0, 2, 4, 7, 9], 'o': [0, 3, 6, 9]}


def chord(name):
    root = name[:2] if name[1:2] == 'b' else name[:1]
    return ROOTS[root], name[len(root):] or 'maj'


class Song:
    def __init__(self, bpm, seed, swing):
        self.bpm, self.swing, self.notes, self.rnd, self.last = bpm, swing, [], random.Random(seed), None

    def at(self, beat):
        """Off-beat eighths come late when the piece swings."""
        whole, part = int(beat), beat - int(beat)
        return whole + (0.64 if self.swing and abs(part - 0.5) < 0.01 else part)

    def add(self, channel, note, beat, length, velocity):
        start = self.at(beat) + self.rnd.uniform(-0.012, 0.012)
        self.notes.append((max(0, start), max(0.05, length), channel, note, max(1, min(127, int(velocity + self.rnd.randint(-6, 6))))))

    def voicing(self, name):
        root, kind = chord(name)
        options = []
        for inversion in range(4):
            tones = [root + t for t in SHAPES[kind]]
            tones = sorted(t % 12 for t in tones); tones = tones[inversion:] + [t + 12 for t in tones[:inversion]]
            options.append([t + 48 + (12 if tones[0] < 5 else 0) for t in tones])
        middle = self.last or 60
        best = min(options, key=lambda o: abs(sum(o) / 4 - middle)); self.last = sum(best) / 4 * 0.7 + 60 * 0.3
        return best

    def comp(self, channel, name, beat, hits, velocity):
        notes = self.voicing(name)
        for offset, length in hits:
            for i, note in enumerate(notes): self.add(channel, note, beat + offset + i * 0.008, length, velocity)

    def walk(self, bars):
        """Walking bass: root, two chord or scale tones, then a half step into the next root."""
        previous = 40
        for bar, name in enumerate(bars):
            root, kind = chord(name); following, _ = chord(bars[(bar + 1) % len(bars)])
            near = lambda pitch: min((pitch % 12 + 12 * o for o in range(2, 5)), key=lambda n: abs(n - previous) + (20 if n < 28 or n > 52 else 0))
            line = [near(root)]; previous = line[0]
            for tone in self.rnd.sample([t for t in SCALES[kind] if t], 2): line.append(near(root + tone)); previous = line[-1]
            line.append(near(following + self.rnd.choice([-1, 1]))); previous = line[-1]
            for i, note in enumerate(line): self.add(1, note, bar * 4 + i, 0.92, 88 if i % 2 == 0 else 80)

    def melody(self, channel, bars, start, velocity, density, low=67, high=86):
        """A sparse line that sings for two bars and rests for two."""
        note = 74
        for bar, name in enumerate(bars):
            if bar % 4 in (2, 3) and self.rnd.random() < 0.75: continue
            root, kind = chord(name); beat = self.rnd.choice([0, 0.5, 1])
            while beat < 3.6:
                if self.rnd.random() < density:
                    choices = [n for n in range(low, high) if (n - root) % 12 in SCALES[kind] and 0 < abs(n - note) <= 5]
                    if choices: note = self.rnd.choice(choices)
                    length = self.rnd.choice([0.45, 0.45, 0.9, 1.4]); self.add(channel, note, (start + bar) * 4 + beat, length, velocity)
                    beat += max(0.5, round(length * 2) / 2)
                else: beat += 0.5

    def render(self, name, programs, volumes, beats):
        mid = mido.MidiFile(ticks_per_beat=480); track = mido.MidiTrack(); mid.tracks.append(track)
        track.append(mido.MetaMessage('set_tempo', tempo=mido.bpm2tempo(self.bpm)))
        for channel, program in programs.items():
            track.append(mido.Message('program_change', channel=channel, program=program))
        for channel, (volume, pan, reverb) in volumes.items():
            for control, value in ((7, volume), (10, pan), (91, reverb)): track.append(mido.Message('control_change', channel=channel, control=control, value=value))
        events = []
        for start, length, channel, note, velocity in self.notes:
            events += [(int(start * 480), 1, channel, note, velocity), (int((start + length) * 480), 0, channel, note, 0)]
        now = 0
        for tick, on, channel, note, velocity in sorted(events):
            track.append(mido.Message('note_on' if on else 'note_off', channel=channel, note=note, velocity=velocity, time=tick - now)); now = tick
        seconds = beats * 60 / self.bpm
        with tempfile.TemporaryDirectory() as folder:
            midi, wav = os.path.join(folder, 's.mid'), os.path.join(folder, 's.wav'); mid.save(midi)
            subprocess.run(['fluidsynth', '-ni', '-q', '-g', '0.6', '-r', '44100', '-F', wav, FONT, midi], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            # Mono, because the app plays mono; a gentle top cut keeps the cymbals out of the way of the speech.
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-t', f'{seconds + 2:.2f}', '-af', f'highpass=f=50,lowpass=f=7500,afade=t=out:st={seconds - 3:.2f}:d=5,loudnorm=I=-20:TP=-2',
                            '-ac', '1', '-ar', '44100', '-b:a', '64k', '-map_metadata', '-1', os.path.join(OUT, name + '.mp3')], check=True)
        return f'{name}: {seconds:.0f}s, {len(self.notes)} notes'


def swing():
    song = Song(124, 7, True)
    a = ['Dm', 'G7', 'Cmaj', 'A7', 'Dm', 'G7', 'Em', 'A7']
    b = ['Fmaj', 'Bb7', 'Em', 'A7', 'Dm', 'G7', 'C6', 'A7']
    bars = (a + a + b + a) * 2 + ['Dm', 'G7', 'C6', 'C6']
    song.walk(bars)
    rhythms = [[(0, 0.4), (1.5, 0.4)], [(0.5, 0.4), (2.5, 0.9)], [(1.5, 1.2)], [(0, 1.4), (2.5, 0.4)]]
    for bar, name in enumerate(bars):
        song.comp(0, name, bar * 4, song.rnd.choice(rhythms), 52)
        for beat, v in ((0, 62), (1, 74), (1.5, 50), (2, 62), (3, 74), (3.5, 50)): song.add(9, 51, bar * 4 + beat, 0.2, v)
        for beat in (1, 3): song.add(9, 44, bar * 4 + beat, 0.1, 60)
        if song.rnd.random() < 0.35: song.add(9, 38, bar * 4 + song.rnd.choice([1.5, 2.5, 3.5]), 0.1, 28)
    song.melody(2, bars[4:-2], 4, 70, 0.62)
    return song.render('swing', {0: 0, 1: 32, 2: 11}, {0: (88, 50, 40), 1: (104, 64, 20), 2: (84, 80, 60), 9: (74, 64, 30)}, len(bars) * 4)


def bossa():
    song = Song(132, 21, False)
    a = ['Fmaj', 'Fmaj', 'Gm', 'C7', 'Am', 'D7', 'Gm', 'C7']
    b = ['Bbmaj', 'Bbmaj', 'Am', 'D7', 'Gm', 'C7', 'F6', 'F6']
    bars = (a + b) * 4 + ['Gm', 'C7', 'F6', 'F6']
    for bar, name in enumerate(bars):
        root, _ = chord(name); low = root + 36 if root >= 4 else root + 48
        for beat, step in ((0, 0), (1.5, 7), (2, 7), (3.5, 0)): song.add(1, low + (step if low + step < 53 else step - 12), bar * 4 + beat, 0.45 if beat % 1 else 1.3, 84)
        song.comp(0, name, bar * 4, [(0, 0.7), (1, 0.4), (2.5, 0.9)] if bar % 2 == 0 else [(0.5, 0.7), (2, 0.4), (3, 0.8)], 58)
        for half in range(8): song.add(9, 70, bar * 4 + half / 2, 0.1, 44 if half % 2 == 0 else 30)
        for beat in ((0, 1.5, 3) if bar % 2 == 0 else (1, 2.5)): song.add(9, 37, bar * 4 + beat, 0.1, 46)
        for beat in (0, 2): song.add(9, 36, bar * 4 + beat, 0.1, 44)
    song.melody(2, bars[8:-2], 8, 66, 0.55, 65, 84)
    return song.render('bossa', {0: 24, 1: 32, 2: 73}, {0: (100, 52, 45), 1: (100, 64, 20), 2: (72, 78, 70), 9: (70, 64, 30)}, len(bars) * 4)


def night():
    song = Song(72, 5, True)
    a = ['Ebmaj', 'Cm', 'Fm', 'Bb7', 'Gm', 'C7', 'Fm', 'Bb7']
    b = ['Abmaj', 'Db7', 'Gm', 'C7', 'Fm', 'Bb7', 'Eb6', 'Bb7']
    bars = (a + b) * 2 + a + ['Fm', 'Bb7', 'Eb6', 'Eb6']
    for bar, name in enumerate(bars):
        root, _ = chord(name); low = root + 36 if root >= 4 else root + 48
        song.add(1, low, bar * 4, 1.8, 82); song.add(1, low + 7 if low < 46 else low - 5, bar * 4 + 2, 1.4, 74)
        song.comp(0, name, bar * 4, [(0, 1.9), (2.5, 1.2)] if bar % 2 else [(0, 3.4)], 54)
        for beat in range(4): song.add(9, 42, bar * 4 + beat, 0.1, 34)
        song.add(9, 36, bar * 4, 0.1, 50); song.add(9, 36, bar * 4 + 2.5, 0.1, 38)
        for beat in (1, 3): song.add(9, 37, bar * 4 + beat, 0.1, 42)
    song.melody(2, bars[4:-2], 4, 58, 0.5, 67, 84)
    return song.render('night', {0: 4, 1: 32, 2: 0}, {0: (96, 56, 60), 1: (100, 64, 25), 2: (80, 76, 75), 9: (64, 64, 35)}, len(bars) * 4)


def lofi():
    song = Song(74, 11, True)
    a = ['Dm', 'G7', 'Cmaj', 'Am', 'Dm', 'G7', 'Em', 'Am']
    b = ['Fmaj', 'Em', 'Dm', 'Cmaj', 'Fmaj', 'Em', 'Dm', 'G7']
    bars = (a + b) * 2 + a + ['Dm', 'G7', 'Cmaj', 'Cmaj']
    for bar, name in enumerate(bars):
        root, _ = chord(name); low = root + 36 if root >= 4 else root + 48
        song.add(1, low, bar * 4, 1.6, 80); song.add(1, low, bar * 4 + 2.5, 1.0, 68)
        song.comp(0, name, bar * 4, [(0, 1.4), (1.5, 0.5), (2.5, 1.3)] if bar % 2 else [(0, 2.2), (2.5, 1.3)], 50)
        for beat in (0, 2.5): song.add(9, 36, bar * 4 + beat, 0.1, 62)
        for beat in (1, 3): song.add(9, 37, bar * 4 + beat, 0.1, 54)
        for half in range(8): song.add(9, 42, bar * 4 + half / 2, 0.1, 36 if half % 2 == 0 else 24)
    song.melody(2, bars[4:-2], 4, 54, 0.42, 65, 82)
    return song.render('lofi', {0: 4, 1: 33, 2: 11}, {0: (98, 54, 50), 1: (100, 64, 15), 2: (66, 76, 75), 9: (72, 64, 25)}, len(bars) * 4)


def blues():
    song = Song(66, 17, True)
    bars = ['F7', 'Bb7', 'F7', 'F7', 'Bb7', 'Bb7', 'F7', 'D7', 'Gm', 'C7', 'F7', 'C7'] * 3 + ['Gm', 'C7', 'F6', 'F6']
    song.walk(bars)
    for bar, name in enumerate(bars):
        song.comp(0, name, bar * 4, [(0, 0.9), (1.5, 0.5), (2.5, 1.2)] if bar % 2 == 0 else [(0.5, 1.2), (3, 0.8)], 50)
        for beat, v in ((0, 52), (1, 60), (1.5, 40), (2, 52), (3, 60), (3.5, 40)): song.add(9, 51, bar * 4 + beat, 0.2, v)
        for beat in (1, 3): song.add(9, 44, bar * 4 + beat, 0.1, 50)
    song.melody(2, bars[4:-2], 4, 60, 0.55, 62, 80)
    return song.render('blues', {0: 0, 1: 32, 2: 26}, {0: (84, 50, 45), 1: (100, 64, 20), 2: (84, 78, 60), 9: (62, 64, 30)}, len(bars) * 4)


def waltz():
    song = Song(96, 29, True)
    a = ['Gmaj', 'Em', 'Am', 'D7', 'Bm', 'E7', 'Am', 'D7']
    b = ['Cmaj', 'Cmaj', 'Bm', 'E7', 'Am', 'D7', 'G6', 'G6']
    bars = (a + b) * 4 + ['Am', 'D7', 'G6', 'G6']; note = 74
    for bar, name in enumerate(bars):
        root, kind = chord(name); low = root + 36 if root >= 4 else root + 48; start = bar * 3
        song.add(1, low, start, 2.6, 82)
        song.comp(0, name, start, [(1, 0.7), (2, 0.6)] if bar % 2 == 0 else [(1, 1.6)], 50)
        for beat, v in ((0, 56), (1, 44), (2, 48)): song.add(9, 51, start + beat, 0.2, v)
        song.add(9, 44, start + 1, 0.1, 44)
        if 8 <= bar < len(bars) - 2 and bar % 4 != 3:   # a singing line of long notes
            for beat, length in song.rnd.choice([[(0, 2.4)], [(0, 1.4), (1.5, 1.2)], [(0, 0.9), (1, 1.7)]]):
                choices = [n for n in range(66, 85) if (n - root) % 12 in SCALES[kind] and 0 < abs(n - note) <= 5]
                if choices: note = song.rnd.choice(choices)
                song.add(2, note, start + beat, length, 60)
    return song.render('waltz', {0: 0, 1: 32, 2: 73}, {0: (90, 50, 50), 1: (100, 64, 20), 2: (72, 78, 75), 9: (58, 64, 30)}, len(bars) * 3)


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    with ThreadPoolExecutor(3) as pool:
        for line in pool.map(lambda make: make(), (swing, bossa, night, lofi, blues, waltz)): print(line)
