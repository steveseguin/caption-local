"""Local, synthetic MP4/WAV fixtures; no speech model or network needed."""
from fractions import Fraction
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import wave

import av
import numpy as np
import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "transcribe_file.py"
spec = importlib.util.spec_from_file_location("transcribe_file", SCRIPT)
transcribe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transcribe)


def _write_mp4(path, signals):
    # Put video first to distinguish zero-based *audio* ordinal from
    # absolute stream index. AAC and MPEG-4 are built-in FFmpeg codecs.
    rate = transcribe.SAMPLE_RATE
    with av.open(str(path), "w", format="mp4") as out:
        video = out.add_stream("mpeg4", rate=1)
        video.width = video.height = 16
        video.pix_fmt = "yuv420p"
        streams = []
        for i in range(len(signals)):
            stream = out.add_stream("aac", rate=rate)
            stream.layout = "mono"
            stream.metadata["language"] = ("eng", "fra")[i]
            # FFmpeg's MP4 muxer writes track title as trak/udta/name,
            # the same label representation used by Desktop Studio exports.
            stream.metadata["title"] = ("Program", "Voice 2")[i]
            streams.append(stream)
        frame = av.VideoFrame.from_ndarray(np.zeros((16, 16, 3), dtype=np.uint8), format="rgb24")
        frame.pts = 0
        for packet in video.encode(frame):
            out.mux(packet)
        for packet in video.encode():
            out.mux(packet)
        # Feed in timestamp order across the audio tracks.
        for start in range(0, max(map(len, signals), default=0), 1024):
            for stream, signal in zip(streams, signals):
                chunk = signal[start:start + 1024]
                if not len(chunk):
                    continue
                frame = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="fltp", layout="mono")
                frame.sample_rate = rate
                frame.time_base = Fraction(1, rate)
                frame.pts = start
                for packet in stream.encode(frame):
                    out.mux(packet)
        for stream in streams:
            for packet in stream.encode():
                out.mux(packet)


@pytest.fixture
def mp4(tmp_path):
    path = tmp_path / "two audio tracks.mp4"
    # One quiet track and one speech-free test tone, with different durations.
    rate = transcribe.SAMPLE_RATE
    quiet = np.zeros(8192, dtype=np.float32)
    loud = (0.3 * np.sin(2 * np.pi * 440 * np.arange(32768) / rate)).astype(np.float32)
    _write_mp4(path, [quiet, loud])
    return path


@pytest.fixture
def model(tmp_path):
    path = tmp_path / "local-model"
    path.mkdir()
    for name in transcribe.MODEL_FILES:
        (path / name).touch()
    return path


def test_mp4_selected_audio_and_default(mp4):
    with av.open(str(mp4)) as source:
        assert len(source.streams.audio) == 2
        assert source.streams.audio[0].index != 0
    quiet = transcribe.read_audio(mp4)
    np.testing.assert_array_equal(quiet, transcribe.read_audio(mp4, 0))
    loud = transcribe.read_audio(mp4, 1)
    assert quiet.size and loud.size > quiet.size
    assert np.max(np.abs(quiet)) < 1e-3
    assert np.sqrt(np.mean(loud ** 2)) > 0.1


def test_list_without_model_or_inference(mp4, monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    assert transcribe.main([str(mp4), "--list-audio-tracks"]) == 0
    result = capsys.readouterr()
    rows = [json.loads(line) for line in result.out.splitlines()]
    assert [row["audio_track"] for row in rows] == [0, 1]
    assert [row["channels"] for row in rows] == [1, 1]
    assert [row["name"] for row in rows] == ["Program", "Voice 2"]
    with av.open(str(mp4)) as source:
        for row, stream in zip(rows, source.streams.audio):
            for label in ("title", "name", "handler_name", "language"):
                if stream.metadata.get(label):
                    assert row[label] == stream.metadata[label]
    assert not result.err
    assert transcribe.os.environ["HF_HUB_OFFLINE"] == "0"


def test_entrypoint_passes_selected_audio_to_local_model(mp4, model, monkeypatch, capsys):
    calls = []

    class FakeModel:
        def __init__(self, path, **kwargs):
            assert transcribe.os.environ["HF_HUB_OFFLINE"] == "1"
            assert path == str(model.resolve())
            assert kwargs == {"device": "cpu", "compute_type": "int8", "local_files_only": True}

        def transcribe(self, audio, **kwargs):
            calls.append(audio.copy())
            assert kwargs == {"language": "en", "beam_size": 5, "vad_filter": True}
            return [], None

    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=FakeModel))
    args = [str(mp4), "--model", str(model), "--language", "en"]
    assert transcribe.main(args) == 0
    assert transcribe.main(args + ["--audio-track", "1"]) == 0
    np.testing.assert_array_equal(calls[0], transcribe.read_audio(mp4, 0))
    np.testing.assert_array_equal(calls[1], transcribe.read_audio(mp4, 1))
    assert not capsys.readouterr().out


@pytest.mark.parametrize("value", ["-1", "2", "1.5"])
def test_invalid_track_refuses_before_inference(mp4, model, monkeypatch, capsys, value):
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    args = [str(mp4), "--model", str(model), "--audio-track", value]
    if value == "2":
        assert transcribe.main(args) == 1
        expected = "out of range"
    else:
        with pytest.raises(SystemExit) as error:
            transcribe.main(args)
        assert error.value.code == 2
        expected = "--audio-track"
    result = capsys.readouterr()
    assert expected in result.err
    assert not result.out


def test_transcription_requires_model(mp4, tmp_path, capsys):
    for args, expected in [([], "--model is required"),
                           (["--model", str(tmp_path)], "missing local model files")]:
        with pytest.raises(SystemExit) as error:
            transcribe.main([str(mp4), *args])
        assert error.value.code == 2
        result = capsys.readouterr()
        assert expected in result.err
        assert not result.out


def test_no_audio_refuses_listing_and_transcription(tmp_path, model, monkeypatch, capsys):
    path = tmp_path / "video-only.mp4"
    _write_mp4(path, [])
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    for args in (["--list-audio-tracks"], ["--model", str(model)]):
        assert transcribe.main([str(path), *args]) == 1
        result = capsys.readouterr()
        assert "no audio track" in result.err
        assert not result.out


def test_selected_decoded_sample_limit(mp4, monkeypatch):
    # Shorten the configured limit for a tiny real fixture; the duration
    # of the unselected stream must not prevent reading the first track.
    monkeypatch.setattr(transcribe, "MAX_SECONDS", 1)
    assert transcribe.read_audio(mp4, 0).size < transcribe.SAMPLE_RATE
    with pytest.raises(ValueError, match="Audio is longer"):
        transcribe.read_audio(mp4, 1)


def test_single_track_wav(tmp_path):
    path = tmp_path / "single.wav"
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(transcribe.SAMPLE_RATE)
        wav.writeframes(b"\0\0" * 2048)
    assert [row["audio_track"] for row in transcribe.audio_tracks(path)] == [0]
    assert transcribe.read_audio(path).size == 2048
    with pytest.raises(ValueError, match="out of range"):
        transcribe.read_audio(path, 1)
