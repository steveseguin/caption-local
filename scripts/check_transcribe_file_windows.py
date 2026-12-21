from pathlib import Path
from urllib.request import urlretrieve
import os
import re
import subprocess
import sys
import wave
from huggingface_hub import snapshot_download

rev = "536b0662742c02347bc0e980a01041f333bce120"
model = Path(snapshot_download("Systran/faster-whisper-small", revision=rev,
    allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]))
assert model.name == rev
source = Path("conférence.wav")
urlretrieve("https://raw.githubusercontent.com/ggml-org/whisper.cpp/c331e9ca30b539cb5104150cabd654b6d6cd011c/samples/jfk.wav", source)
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
silence = run("silence.wav")
assert silence.returncode == 0 and not silence.stdout, silence
missing = run(source, "missing-model")
assert missing.returncode == 2 and b"tokenizer.json" in missing.stderr and not missing.stdout, missing
print("WINDOWS_FILE_CLI_PASS: native Windows CPU WAV, Unicode path, silence, missing model")
