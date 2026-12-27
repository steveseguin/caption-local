# Caption Local

**Live captions on your own computer, with optional human editing through caption.ninja.**

Caption Local turns microphone audio into text using a locally running speech model.
Open its capture page in a browser, choose a microphone, and start captions. Use the
text locally, download a transcript, or send it to the caption.ninja editor for a
person to correct before publishing to OBS, a venue screen, phones, or a webpage.

You do not need an API key, a paid transcription account, or an AI assistant.
The project is open source and runs independently of caption.ninja.

**New here? [See the workflow and choose your setup](docs/SELF-HOSTING.md).**
The visual guide covers local captions, optional editing/OBS, fully self-hosted
delivery, hardware choices and what the capture page looks like.

[Install and get your first captions](docs/GETTING-STARTED.md) ·
[Capture and sharing setup](docs/CAPTION-NINJA-LOCAL.md) ·
[Private relay setup](https://github.com/steveseguin/captionninja/blob/master/relay/README.md) ·
[All guides and help](docs/README.md)

## Transcribe a prerecorded file locally

For a short recording, the optional native Python command writes plain text without
opening a browser, running a server, or using a virtual audio cable. Use the Python
environment from the [native setup](docs/GETTING-STARTED.md). The command needs the
path to a **local faster-whisper model folder**, not the model name. Point to the
cached snapshot directory containing `config.json`, `model.bin`, `tokenizer.json`,
and `vocabulary.txt`. You only need the network to install dependencies and prepare
the model, not to transcribe.

```sh
.venv/bin/python scripts/transcribe_file.py "clip.mp4" --model "/path/to/model/snapshot" > transcript.txt
```

In Windows PowerShell, use `& .\.venv\Scripts\python.exe` in place of `.venv/bin/python`.
Use `--language en` to skip automatic language detection for English. Without output
redirection, text is printed in your terminal. By default it uses audio track 0 (the first audio track) of an
MP4 or WAV and rejects more than 15 minutes of decoded audio on the selected track. Use only local files
you trust. This is a transcript, not timed subtitles or a new live caption source.

For an MP4 with separate recording tracks (for example, a Program mix plus
isolated source tracks exported from Desktop Studio), list the available tracks
without loading a model, then select one:

```sh
.venv/bin/python scripts/transcribe_file.py "clip.mp4" --list-audio-tracks
.venv/bin/python scripts/transcribe_file.py "clip.mp4" --audio-track 1 --model "/path/to/model/snapshot" > transcript.txt
```

Track numbers are **zero-based audio ordinals**, like FFmpeg's `0:a:N`, not
absolute container stream indices. Track 1 is the second audio track. Listing
prints one JSON object per audio track, with channel count and container labels
when available. Labels are not speaker identification. The command transcribes
only the chosen track and never mixes tracks or silently falls back.

## What to expect

- **Transcription:** captions in the language being spoken.
- **Translation:** speech translated **into English**, or original captions and English together. Other translation targets are not included.
- **Local processing:** audio is processed on the machine running the service. Sharing with caption.ninja is off by default; enabling it sends caption text through its relay.
- **A few seconds of delay:** continuous speech is normally collected in roughly six-second windows before processing. Human review adds more time.
- **Automatic captions need review:** names, accents, overlapping voices and noisy rooms can produce mistakes. Rehearse with your actual event audio.
- **No automatic recording:** audio and text are held in memory. Use Stop, let pending captions finish, then download your transcript before closing the tab.

**Published v1.1.0 scope:** Linux x86-64 CPU was tested with native Python and Docker.
Windows and NVIDIA hardware validation were pending at that release. Twelve simultaneous English streams passed a
five-minute CPU test with the faster preset; that is not a promise of twelve
accurate multilingual streams on any computer. [Read the measurements and limits](evidence/multistream/report.md).

**Windows development validation:** native Python and synthetic Edge capture now
pass on Windows 11 with the small CPU model. On a TITAN RTX, large-v3/CUDA float16
with two workers passed an hour of twelve varied synthetic streams: 9,210 requests,
zero HTTP errors, first captions in 4.59–8.82 seconds. The workload includes six
languages and limited bilingual output; noisy-speech errors remain.
[Windows setup](docs/WINDOWS-GPU.md) and [GPU hour, workload and limits](evidence/gpu-sustained/report.md).
Eight six-language synthetic captures passed an hour on the tested Windows CPU;
twelve hit the protective buffer limit after 40 minutes. Noisy-speech recognition
errors remain. [Sustained results and failed configurations](evidence/deployment-matrix/report.md).

## What you need

| Requirement | Details |
| --- | --- |
| Inference computer | Intel/AMD 64-bit Windows or Linux. Native CPU tests cover Windows 11 and Ubuntu; the published v1.1.0 baseline is Linux CPU. |
| Installation method | Python 3.12 with venv support **or** Docker with the Compose plugin. Docker does not require host Python. |
| Memory and storage | Start with at least 4 GiB RAM and several GB of free disk for one stream; these are planning allowances, not tested minimums. The twelve-stream test host had a six-core Ryzen 5 5500 and 32 GiB RAM. |
| Browser and audio | A current desktop Chrome or Edge browser and an audio input visible to it. Automated tests exercise synthetic capture in Chrome/Edge; physical microphone wiring needs your own rehearsal. |
| Initial internet access | Needed to install dependencies and download a speech model. Later operation can be offline once the selected model is cached. |
| Remote use | SSH access to the inference computer. Each producer opens the capture page through a local SSH tunnel. |

A GPU is optional. No system FFmpeg installation is needed for normal use.
This is a local/trusted-producer service, not a public website with user accounts.

## Install and start

[Download the latest release](https://github.com/steveseguin/caption-local/releases/latest)
and extract it, or use Git:

```sh
git clone https://github.com/steveseguin/caption-local.git
cd caption-local
```

The newer Windows, access-token and caption-interval improvements described here
are included on `main` after v1.1.0. Use the Git command above or
[download the current source ZIP](https://github.com/steveseguin/caption-local/archive/refs/heads/main.zip).
They have not been published as a new release. Follow the documentation included
with the version you download.

Run the following commands **inside the extracted or cloned project folder**.
Choose one installation method.

### Option 1: Windows with Python

Open PowerShell in the extracted project folder. With Python 3.12 installed:

```powershell
py -3.12 deploy.py run
```

This creates the project environment, installs dependencies, downloads the small
model and starts CPU inference. Wait for readiness, then open **http://localhost:8765**.
Keep the terminal open; Ctrl+C stops the service. No Docker, WSL or execution-policy
change is needed. [Step-by-step Windows instructions](docs/GETTING-STARTED.md#windows-with-python).

### Option 2: Linux script

```sh
./start.sh
```

The script creates a local Python environment, installs dependencies and downloads
the default `small` speech model. If Python's venv support is missing, follow the
[Linux setup instructions](DEPLOYMENT.md#native-scripts-and-python).

Wait for the server to report that it is ready, then open **http://localhost:8765**.
Keep the terminal open while using captions. Press **Ctrl+C** to stop the server.

### Option 3: Docker

```sh
docker compose up --build -d
docker compose logs -f
```

The first build and model download can take several minutes. Open
**http://localhost:8765** when `docker compose ps` shows the service is healthy.
Ctrl+C exits the log view; the service continues running in the background.

```sh
docker compose down
```

This stops the service and keeps downloaded models for next time. Do not add `-v`
unless you intend to delete the model cache. No microphone passthrough is needed.

### Other installation options

| Option | Instructions |
| --- | --- |
| Windows native Python | Run `py -3.12 deploy.py run`; `.\start.ps1` is also available where scripts are permitted. [Tested setup and scope](docs/WINDOWS-GPU.md) |
| NVIDIA GPU — native Windows and WSL CUDA tested on TITAN RTX | [Tested configurations and limits](docs/WINDOWS-GPU.md) |
| Linux server, microphone on another computer | [SSH tunnel guide](DEPLOYMENT.md#remote-microphone-through-ssh) |
| Install with an AI assistant | [Copy-and-paste setup prompt and deployment skill](docs/AI-SETUP.md) |
| Offline use or automatic restart | [Operations guide](OPERATIONS.md) |

## Your first captions

1. Open the local capture page and select your microphone and spoken language.
2. Choose transcription, English translation, or both. Start with the default `small` model, especially for multilingual use.
3. Click **Start captions**, speak a few sentences, and check the text and microphone meter.
4. To use human review, follow the [caption.ninja editor walkthrough](docs/FIRST-EVENT.md#send-captions-for-human-review). Use a separate editor source room for each producer.
5. Click **Stop**, wait for pending speech to finish, and download the transcript if you want to keep it.

[The first-event guide](docs/FIRST-EVENT.md) covers rehearsal, audio routing,
producer/editor roles, and what to do if captions fall behind.

## Several microphones or producers

[Deployment profiles](docs/DEPLOYMENT-PROFILES.md) explain CPU VPS, Windows/NVIDIA,
model quality, caption interval, optional access tokens and operational logging.
[API compatibility](API.md#openai-style-wav-api) includes an OpenAI-style WAV subset;
caption.ninja integration continues through its caption relay/editor.

Each capture tab has its own microphone selection, transcript, retry buffer and
stream ID. Independent producers can connect to the same inference service through
separate SSH tunnels. The service admits up to twelve stream sessions by default;
your CPU, chosen model and translation workload determine how many keep up.

For **English throughput on a six-core CPU**, an explicit faster preset is available:

```sh
./start.sh --model base --workers 6 --threads 1 --beam-size 1
# Or use Docker:
docker compose -f compose.yaml -f compose.cpu-throughput.yaml up --build -d
```

This preset passed twelve simultaneous English browser captures, but **failed the
Spanish quality checks**. The normal `small` default passes those checks and needs
more processing time. Use fewer streams for multilingual work on this CPU, or
validate stronger hardware. Do not switch models during a live event without rehearsal.

[Capacity results](evidence/multistream/report.md) explain response times, accuracy,
queue limits and the failed tests that informed this preset.

## Guides and help

| I want to… | Read |
| --- | --- |
| Understand requirements and get my first captions | [Start here](docs/GETTING-STARTED.md) |
| Prepare an event and use the human editor | [First event](docs/FIRST-EVENT.md) |
| Install, configure hardware, or connect remotely | [Deployment](DEPLOYMENT.md) |
| Fix a problem | [Troubleshooting](docs/TROUBLESHOOTING.md) |
| Run unattended, upgrade, or roll back | [Operations](OPERATIONS.md) |
| Ask an AI assistant to install it | [AI setup](docs/AI-SETUP.md) |
| Send audio from my own application | [HTTP audio API](API.md) |
| Check exactly what was tested | [Published Linux baseline](evidence/multistream/report.md) and [Windows multilingual development results](evidence/deployment-matrix/report.md) |
| Report a bug or contribute accessibility improvements | [Contributing](CONTRIBUTING.md) |

Use [GitHub issues](https://github.com/steveseguin/caption-local/issues) for bugs and
feature requests. Reproduce with a short, shareable example when possible; do not
post private event audio, credentials, or caption room names.

## License

[MPL-2.0](LICENSE). The included WebSocket publisher comes from
[caption.ninja](https://github.com/steveseguin/captionninja). Dependencies and model
weights retain their own licenses. Model weights and test audio are downloaded
separately and are not bundled in source releases.
