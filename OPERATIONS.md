# Linux CPU operations

Native Windows CPU functional checks are also available in the
[Windows validation report](evidence/windows-rtx/report.md). Use the
[Windows commands](docs/WINDOWS-GPU.md) for that platform. These short tests do
not establish sustained GPU operation; the Linux results below remain separate.

Supported configuration: Linux x86-64, Python 3.12 or the supplied CPU Docker
image, up to twelve input sessions, Chrome/Edge capture, multilingual small model on CPU int8.
The measured host has a Ryzen 5 5500 and 32 GiB RAM. Start with at least 4 GiB RAM
and measure your machine with the release probes; this is a suggested starting
allocation, not a tested minimum. Model speed depends on CPU and language/output.

## Routine use

1. Provision the environment/model before the event; test a short recording.
2. Open localhost directly or through the documented SSH tunnel. Check the
   microphone meter, language and output mode. Download a short transcript to
   verify the end-to-end workflow.
3. Keep the capture page active and watch buffering/relay status. If the model
   cannot keep up, use transcription-only, or explicitly choose the smaller base
   model and re-evaluate accuracy. Do not increase buffers to hide accumulating delay.
4. Use Stop to drain captured speech, then download the transcript. Closing the
   tab discards unsaved text and pending audio. Nothing is persisted automatically.

## Supervision

Docker Compose already uses `restart: unless-stopped`, a readiness health check,
a 100-second stop grace period, a non-root user, dropped capabilities and a localhost
port binding. Inspect with `docker compose ps` and `docker compose logs --tail=100`.

For a native user service, provision the default environment and cached model,
then install the generated unit deliberately:

```sh
python3 deploy.py setup
python3 deploy.py download --model small
mkdir -p ~/.config/systemd/user
python3 scripts/systemd_unit.py > ~/.config/systemd/user/caption-local.service
systemctl --user daemon-reload
systemctl --user enable --now caption-local.service
journalctl --user -u caption-local.service -f
```

Stop with `systemctl --user stop caption-local.service`; remove automatic startup
with `systemctl --user disable caption-local.service`. A user service normally
requires a logged-in user manager. If unattended boot is required, configure user
lingering according to the host's administration policy. The setup script does
not enable lingering or install a service silently. The unit generator was syntax
validated; the release's actual restart test uses Docker.

The inference watchdog exits when the oldest running job exceeds 90 seconds.
A continuously busy queue does not trigger it merely because other jobs keep arriving. Docker/systemd restarts
it. A foreground launcher exits instead; rerun it. Model warmup occurs before
readiness. Pending browser audio can be retried after startup. A lost microphone
or browser audio suspension stops capture and drains already captured speech.

## Recovery

- **Network/server error:** automatic retries reuse audio and request ID. If they
  fail, use Retry pending audio after restoring the service. Discard is explicit.
- **More than 30 seconds buffered:** capture stops and drains. Reduce model cost or
  competing CPU load before starting again. Reduce the active stream count or use a faster model.
- **Relay disconnected:** caption.ninja output queues at most 100 captions. Queue
  length and dropped messages are visible. Local text remains downloadable.
  The public relay has no acknowledgement or guaranteed replay. The optional
  [private relay](https://github.com/steveseguin/captionninja/blob/master/relay/README.md)
  acknowledges delivery and replays bounded in-memory history. Expired history
  and server restarts can still cause visible gaps; recovery is not durable.
- **Wrong words at a boundary:** check the recording and sensitivity; use human
  review. This is still automatic recognition, not an exact transcription promise.
- **Port already used:** stop the previous instance or choose `--port` / CAPTION_PORT.

## Offline operation, upgrades and rollback

The default `small` model is pinned to Hugging Face revision
`536b0662742c02347bc0e980a01041f333bce120`. The throughput `base` model is pinned to
`ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66`. The `medium` and `large-v3` models are
also pinned in `server.py`; other model names use upstream resolution unless you
supply a local model directory. The runtime graph on Linux
is pinned in `requirements-linux.lock`; Windows uses the direct requirement file
with tested versions recorded in the [Windows report](evidence/windows-rtx/report.md).
Model and audio files are excluded from the release.

Before going offline, download the selected model and run real inference once.
Native: `python3 deploy.py run --offline`. Docker: set `CAPTION_OFFLINE=1` in `.env`
and recreate the service. The release tests include inference under Docker
`--network none` using prepopulated weights.

For upgrade, save any transcript, stop capture/service, retain the previous release
archive or image, replace the application files, rerun `deploy.py setup` or rebuild
the Docker image, and run the smoke test. Keep model volumes/caches. Roll back by
restoring the previous archive/image and its matching requirements. Do not run
`docker compose down -v` unless model deletion is intended.

### Keep the Docker model cache across release folders

Compose normally derives its project name from the folder containing `compose.yaml`.
Caption Local's `models` volume is scoped to that project. Extracting a new release
into a differently named folder can therefore select an empty cache, even though
the old volume still exists. An offline model startup can fail in this case.

Before replacing the files, note the existing project name locally:

```sh
docker compose ls --all
docker volume ls --filter label=com.docker.compose.volume=models
```

If the old containers were removed, inspect the retained models volume with
`docker volume inspect VOLUME_NAME` (replace the placeholder with the actual volume
name) and read its `com.docker.compose.project` label. Confirm which installation
owns that volume if several projects are present; do not choose one by guesswork.

Keep using that project name even in a new release folder. For example, **replace
`original-project` with the existing name** in each command:

```sh
# In the old release folder, after stopping capture and saving transcripts:
docker compose -p original-project down
# In the new release folder, after preserving the previous local configuration:
docker compose -p original-project up --build -d
docker compose -p original-project ps
```

Preserve the needed settings from the old `.env` privately; it may contain the
service access token. Keep the same override files and parameters (such as
`-f compose.yaml -f compose.gpu.yaml`) if previously used. Rebuild while online,
or prepare the required image before going offline and use `up -d --no-build`
with that image available. Reusing the project name
preserves the existing cache, not models that were never downloaded.

For rollback, stop the new service with the same `-p original-project down`, return
to the previous release folder, and start its matching image/configuration using
the same `-p original-project`. Use that name for subsequent `ps`, logs, stops and
starts as well. Do not delete or rename the retained volume. See Docker's
[project-name rules](https://docs.docker.com/compose/how-tos/project-name/) and
[named volumes](https://docs.docker.com/reference/compose-file/volumes/).

## Privacy and scope

Audio buffers and the bounded retry cache are in process memory. Logs contain
operational messages and errors, not transcripts/audio. Transcript downloads are
explicit. The browser confirms navigation while capture, retries or relay output
are pending, but a crashed browser cannot preserve in-memory work.

An optional shared service token and request metadata logs are described in
[deployment profiles](docs/DEPLOYMENT-PROFILES.md). Individual accounts, tenant
isolation and TLS termination are not supplied.
For remote microphones, keep the inference host on loopback and use SSH. Public
relay room names act as access secrets; the private relay uses separate viewing
and publishing tokens. Neither replaces encrypted transport. Do not reuse real event rooms in
tests. Windows CPU development tests are recorded separately from the published
Linux CPU release. Native Windows and WSL NVIDIA inference are now tested on a
TITAN RTX; see the [GPU sustained report](evidence/gpu-sustained/report.md) for
the hour-tested workload, overload failures and accuracy limits. ARM, background
mobile capture and full-event accessibility validation remain pending.

For multiple streams, tune model, workers and threads using the [capacity report](evidence/multistream/report.md). Monitor `/health` running/pending counts and response queue times. Stop adding streams when delays grow across successive chunks. A twelve-session limit is an admission bound, not a hardware throughput guarantee.
