from pathlib import Path
import re
import shutil
import subprocess
import sys

model = Path("model-path.txt").read_text()

def invoke(path, local_model=model):
    return subprocess.run([sys.executable, "scripts/transcribe_file.py", path,
                           "--model", local_model, "--language", "en"],
                          text=True, capture_output=True, timeout=90)

def text(result):
    assert result.returncode == 0, result.stderr
    return " ".join(re.findall(r"[a-z]+", result.stdout.lower()))

wav = text(invoke("control.wav"))
shutil.copyfile("right-tail.mp4", "conférence.mp4")
mp4 = text(invoke("conférence.mp4"))
assert mp4 == wav and mp4.count("ask what you can do for your country") == 1, (wav, mp4)
assert text(invoke("silent.mp4")) == ""
no_audio = invoke("no-audio.mp4")
assert no_audio.returncode == 1 and "no audio track" in no_audio.stderr and not no_audio.stdout
missing = invoke("control.wav", "./missing-local-model")
assert missing.returncode == 2 and "tokenizer.json" in missing.stderr and not missing.stdout
long = invoke("long.wav")
assert long.returncode == 1 and "longer than 15 minutes" in long.stderr and not long.stdout
print("OFFLINE_FILE_CLI_PASS six cases: WAV, delayed right-channel MP4, silence, no track, missing model, duration bound")
