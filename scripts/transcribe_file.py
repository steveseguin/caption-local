"""Transcribe a short, trusted local MP4 or WAV with an on-disk model."""
import argparse
import os
from pathlib import Path
import sys

SAMPLE_RATE = 16_000
MAX_SECONDS = 15 * 60
MODEL_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def read_audio(path):
    import av
    import numpy as np

    # Check decoded samples, not duration metadata. A short file can have
    # missing/incorrect metadata, and only the first audio track is used.
    pcm = np.empty(MAX_SECONDS * SAMPLE_RATE, dtype=np.float32)
    written = 0
    with path.open("rb") as media, av.open(media, format={".mp4": "mov", ".wav": "wav"}[path.suffix.lower()]) as source:
        if not source.streams.audio:
            raise ValueError("The file has no audio track.")
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)

        def copy_frames(frames):
            nonlocal written
            for frame in frames:
                end = written + frame.samples
                if end > pcm.size:
                    raise ValueError("Audio is longer than 15 minutes. Split the file first.")
                pcm[written:end] = frame.to_ndarray().ravel() * (1.0 / 32768)
                written = end

        for frame in source.decode(audio=0):
            copy_frames(resampler.resample(frame))
        copy_frames(resampler.resample(None))
    if not written:
        raise ValueError("The file has no decodable audio samples.")
    return pcm[:written]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("media", type=Path, help="an existing local .mp4 or .wav file")
    parser.add_argument("--model", type=Path, required=True,
                        help="path to an already downloaded faster-whisper model directory")
    parser.add_argument("--language", help="speech language code, e.g. en; default: auto-detect")
    args = parser.parse_args(argv)
    media = args.media.expanduser()
    model_path = args.model.expanduser()
    if media.suffix.lower() not in {".mp4", ".wav"} or not media.is_file():
        parser.error("media must be an existing local .mp4 or .wav file")
    missing = [name for name in MODEL_FILES if not (model_path / name).is_file()]
    if missing:
        parser.error("missing local model files: " + ", ".join(missing))

    # Set before importing faster-whisper or huggingface_hub.
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        from faster_whisper import WhisperModel

        audio = read_audio(media.resolve())
        model = WhisperModel(str(model_path.resolve()), device="cpu",
                             compute_type="int8", local_files_only=True)
        segments, _ = model.transcribe(audio, language=args.language, beam_size=5, vad_filter=True)
        transcript = "\n".join(segment.text.strip() for segment in segments if segment.text.strip())
    except Exception as exc:
        print(f"Could not transcribe: {exc}", file=sys.stderr)
        return 1
    if transcript:
        sys.stdout.reconfigure(encoding="utf-8")
        print(transcript)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
