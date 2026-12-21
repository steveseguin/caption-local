from pathlib import Path
from urllib.request import urlretrieve
import os
import re
import subprocess
import sys
import wave
import av
import numpy as np
from huggingface_hub import snapshot_download

rev = "536b0662742c02347bc0e980a01041f333bce120"
model = Path(snapshot_download("Systran/faster-whisper-small", revision=rev,
    allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]))
assert model.name == rev
source = Path("conférence.wav")
urlretrieve("https://raw.githubusercontent.com/ggml-org/whisper.cpp/c331e9ca30b539cb5104150cabd654b6d6cd011c/samples/jfk.wav", source)
video_path = Path("conférence.mp4")
with av.open(str(source)) as reader, av.open(str(video_path), "w") as writer:
    stereo = writer.add_stream("aac", rate=16000)
    stereo.layout = "stereo"
    video = writer.add_stream("mpeg4", rate=5)
    video.width, video.height, video.pix_fmt = 160, 90, "yuv420p"
    convert = av.AudioResampler(format="s16p", layout="mono", rate=16000)
    sound = [np.zeros(16000 * 4, dtype=np.int16)]
    for frame in reader.decode(audio=0):
        sound.extend(out.to_ndarray()[0] for out in convert.resample(frame))
    sound.extend(out.to_ndarray()[0] for out in convert.resample(None))
    right = np.concatenate(sound).astype(np.float32) / 32768
    for start in range(0, right.size, 3200):
        if start < right.size - 3200 or start == 0:
            image = av.VideoFrame.from_ndarray(np.zeros((90, 160, 3), dtype=np.uint8), format="rgb24")
            for packet in video.encode(image):
                writer.mux(packet)
        chunk = right[start:start+3200]
        audio = av.AudioFrame.from_ndarray(np.stack((np.zeros_like(chunk), chunk)),
                                           format="fltp", layout="stereo")
        audio.sample_rate = 16000
        for packet in stereo.encode(audio):
            writer.mux(packet)
    for stream in (video, stereo):
        for packet in stream.encode():
            writer.mux(packet)
with wave.open("silence.wav", "wb") as wav:
    wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
    wav.writeframes(bytes(16000 * 6))
env = dict(os.environ, HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")

def run(path, model_path=model):
    return subprocess.run([sys.executable, "scripts/transcribe_file.py", str(path),
                           "--model", str(model_path), "--language", "en"],
                          env=env, capture_output=True, timeout=120)

result = run(source)
assert result.returncode == 0, result.stderr
transcript = " ".join(re.findall(r"[a-z]+", result.stdout.decode("utf-8").lower()))
early = "ask not what your country can do for you"
tail = "ask what you can do for your country"
assert transcript.count(early) == transcript.count(tail) == 1, transcript
assert transcript.index(early) < transcript.index(tail), transcript
mp4 = run(video_path)
assert mp4.returncode == 0, mp4.stderr
assert " ".join(re.findall(r"[a-z]+", mp4.stdout.decode("utf-8").lower())) == transcript, mp4.stdout
silence = run("silence.wav")
assert silence.returncode == 0 and not silence.stdout, silence
missing = run(source, "missing-model")
assert missing.returncode == 2 and b"tokenizer.json" in missing.stderr and not missing.stdout, missing
print("WINDOWS_FILE_CLI_PASS: native Windows CPU WAV/MP4 transcript equality, Unicode path, silence, missing model")
