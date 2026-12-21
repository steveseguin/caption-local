"""One-shot bounded proof, not a shipped CLI."""
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
import re
import socket
import subprocess
import wave

from faster_whisper import WhisperModel

NEEDED = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def require_local_model(path: Path) -> None:
    missing = [name for name in NEEDED if not (path / name).is_file()]
    if missing:
        raise ValueError("Missing local model files: " + ", ".join(missing))


def audio_levels(file):
    # Verify the actual AAC contains speech only on the right, mostly after the delay.
    import array
    raw = subprocess.check_output(["ffmpeg", "-v", "error", "-i", file,
        "-map", "0:a:0", "-f", "s16le", "-ac", "2", "-ar", "16000", "-"])
    samples = array.array("h")
    samples.frombytes(raw)
    left = max(map(abs, samples[::2]))
    early = max(map(abs, samples[1:8 * 16000:2]))
    right = max(map(abs, samples[1::2]))
    assert right > 500 and max(left, early) < right / 100, (left, early, right)
    return len(samples) / 32000


def main():
    assert version("av") == "18.1.1"
    assert version("faster-whisper") == "1.2.1"
    assert {name for _, name in socket.if_nameindex()} == {"lo"}
    path = Path(Path("model-path.txt").read_text())
    require_local_model(path)
    with TemporaryDirectory() as empty:
        p = Path(empty)
        for name in NEEDED:
            if name != "tokenizer.json":
                (p / name).symlink_to(path / name)
        try:
            require_local_model(p)
        except ValueError as exc:
            assert str(exc) == "Missing local model files: tokenizer.json"
        else:
            raise AssertionError("Missing tokenizer accepted")
    duration = audio_levels("right-tail.mp4")
    with wave.open("control.wav") as wav:
        control_duration = wav.getnframes() / wav.getframerate()
    assert 4.3 < duration - control_duration < 4.8, duration
    model = WhisperModel(str(path), device="cpu", compute_type="int8", cpu_threads=2,
                         local_files_only=True)

    def transcribe(file):
        segments, _ = model.transcribe(file, language="en", beam_size=5, vad_filter=True)
        return " ".join(" ".join(re.findall(r"[a-z]+", s.text.lower())) for s in segments).strip()

    early = "ask not what your country can do for you"
    tail = "ask what you can do for your country"
    for file in ("control.wav", "right-tail.mp4"):
        words = transcribe(file)
        assert words.count(early) == 1 and words.count(tail) == 1, (file, words)
        assert words.index(early) < words.index(tail), (file, words)
        print(file, words, flush=True)
    assert not transcribe("silent.mp4")
    # Friendly check belongs outside the decoder; it does not expose a user-facing workflow yet.
    import av
    with av.open("no-audio.mp4") as container:
        assert not container.streams.audio
    print(f"OFFLINE_MP4_TXT_PASS duration_s={duration:.3f} av=18.1.1 faster_whisper=1.2.1 ctranslate2={version('ctranslate2')}", flush=True)


if __name__ == "__main__":
    main()
