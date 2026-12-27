"""Transcribe a short, trusted local MP4 or WAV with an on-disk model."""
import argparse
import json
import os
from pathlib import Path
import sys

SAMPLE_RATE = 16_000
MAX_SECONDS = 15 * 60
MODEL_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def audio_tracks(path):
    import av

    with path.open("rb") as media, av.open(media, format={".mp4": "mov", ".wav": "wav"}[path.suffix.lower()]) as source:
        if not source.streams.audio:
            raise ValueError("The file has no audio track.")
        rows = []
        for ordinal, stream in enumerate(source.streams.audio):
            metadata = stream.metadata
            row = {"audio_track": ordinal, "channels": stream.codec_context.channels}
            for name in ("title", "name", "handler_name", "language"):
                if metadata.get(name):
                    row[name] = metadata[name]
            rows.append(row)
        return rows


def read_audio(path, audio_track=0):
    import av
    import numpy as np

    # Check decoded samples, not duration metadata. A short file can have
    # missing/incorrect metadata. Decode only the selected audio track.
    with path.open("rb") as media, av.open(media, format={".mp4": "mov", ".wav": "wav"}[path.suffix.lower()]) as source:
        if not source.streams.audio:
            raise ValueError("The file has no audio track.")
        if not 0 <= audio_track < len(source.streams.audio):
            raise ValueError(f"Audio track {audio_track} is out of range; choose 0..{len(source.streams.audio) - 1}.")
        pcm = np.empty(MAX_SECONDS * SAMPLE_RATE, dtype=np.float32)
        written = 0
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)

        def copy_frames(frames):
            nonlocal written
            for frame in frames:
                end = written + frame.samples
                if end > pcm.size:
                    raise ValueError("Audio is longer than 15 minutes. Split the file first.")
                pcm[written:end] = frame.to_ndarray().ravel() * (1.0 / 32768)
                written = end

        for frame in source.decode(audio=audio_track):
            copy_frames(resampler.resample(frame))
        copy_frames(resampler.resample(None))
    if not written:
        raise ValueError("The file has no decodable audio samples.")
    return pcm[:written]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("media", type=Path, help="an existing local .mp4 or .wav file")
    parser.add_argument("--model", type=Path,
                        help="path to an already downloaded faster-whisper model directory")
    tracks = parser.add_mutually_exclusive_group()
    tracks.add_argument("--audio-track", type=int, default=0,
                        help="zero-based audio track ordinal; default: 0 (first audio track)")
    tracks.add_argument("--list-audio-tracks", action="store_true",
                        help="list audio track ordinals, channels and available labels without a model")
    parser.add_argument("--language", help="speech language code, e.g. en; default: auto-detect")
    args = parser.parse_args(argv)
    media = args.media.expanduser()
    if media.suffix.lower() not in {".mp4", ".wav"} or not media.is_file():
        parser.error("media must be an existing local .mp4 or .wav file")
    if args.list_audio_tracks:
        try:
            for row in audio_tracks(media.resolve()):
                print(json.dumps(row, ensure_ascii=True))
        except Exception as exc:
            print(f"Could not list audio tracks: {exc}", file=sys.stderr)
            return 1
        return 0
    if args.audio_track < 0:
        parser.error("--audio-track must be a nonnegative audio ordinal")
    if args.model is None:
        parser.error("--model is required for transcription")
    model_path = args.model.expanduser()
    missing = [name for name in MODEL_FILES if not (model_path / name).is_file()]
    if missing:
        parser.error("missing local model files: " + ", ".join(missing))

    # Set before importing faster-whisper or huggingface_hub.
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        audio = read_audio(media.resolve(), args.audio_track)
        from faster_whisper import WhisperModel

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
