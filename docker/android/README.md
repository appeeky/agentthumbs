# agentthumbs-android

`ghcr.io/appeeky/agentthumbs-android` runs headless Android emulators and
`agentthumbs serve` in one container, so a relay (the hosted Appeeky one, or
your own) can drive them, and `prepare` can set their language, text size,
theme and network before each test run.

**Linux with KVM only.** The emulators need hardware virtualization through
`/dev/kvm`: a Linux machine or a cloud VM with nested virtualization, x86_64.
Docker Desktop on macOS and Windows cannot run them (it has no `/dev/kvm` to
pass through), and neither can a VM without nested virtualization.

## Android SDK License

The image holds the Android SDK command-line tools, emulator and platform
tools, but no Android system image. On first start the container downloads one
into the `/opt/android-sdk-data` volume, and only after you accept the
[Android Software Development Kit License Agreement](https://developer.android.com/studio/terms)
by setting `ACCEPT_ANDROID_SDK_LICENSE=yes`. Without it the container prints
where to read the licence and exits with code 64.

## Run

```bash
docker run --rm --device /dev/kvm \
  -e ACCEPT_ANDROID_SDK_LICENSE=yes \
  -e EMULATORS=2 \
  -e AGENTTHUMBS_TOKEN \
  -v android-sdk:/opt/android-sdk-data \
  ghcr.io/appeeky/agentthumbs-android
```

The first start downloads the system image (about 1.5 GB) and cold-boots each
emulator, which takes a few minutes. It then saves a clean snapshot, so later
starts take seconds and every start begins from that clean state.

`serve` authenticates in one of three ways:

| Variables | |
| - | - |
| `AGENTTHUMBS_TOKEN` | A connector token for a hosted server (`AGENTTHUMBS_SERVER`, default `https://api.appeeky.com`). `serve` looks up the server's relay. |
| `AGENTTHUMBS_RELAY_URL` and `AGENTTHUMBS_RELAY_TOKEN` | Your own relay (`agentthumbs relay`) and its shared token |
| a mounted `/root/.agentthumbs/credentials.json` | The login `agentthumbs login` saved on another machine |

Any other command runs once the emulators are up, and the container stops when
it exits:

```bash
docker run --rm --device /dev/kvm -e ACCEPT_ANDROID_SDK_LICENSE=yes \
  -v android-sdk:/opt/android-sdk-data \
  ghcr.io/appeeky/agentthumbs-android agentthumbs devices
```

`serve` options go after `serve`, for example `serve --no-prepare` to refuse
`prepare` requests. See [`docker-compose.yml`](docker-compose.yml) for a
compose file.

## Environment

| Variable | Default | |
| - | - | - |
| `ACCEPT_ANDROID_SDK_LICENSE` | | Must be `yes` |
| `EMULATORS` | `1` | Emulators to boot, as `emulator-5554`, `emulator-5556`, … |
| `API_LEVEL` | `34` | Android API level of the system image |
| `IMAGE_TAG` | `google_apis` | System image flavour. `google_apis` allows `adb root`, which `prepare` needs to change the language; `google_apis_playstore` does not |
| `ABI` | `x86_64` | System image ABI |
| `DEVICE` | `pixel_6` | `avdmanager` device profile |
| `EMULATOR_MEMORY_MB` | `2048` | RAM per emulator |
| `EMULATOR_ARGS` | | Extra `emulator` arguments |
| `FRESH_START` | `1` | `1`: boot from the clean snapshot and save nothing. `0`: keep each emulator's state across restarts |
| `BOOT_TIMEOUT` | `600` | Seconds to wait for each emulator to boot |
| `AGENTTHUMBS_NAME` | host name | Connector name shown in the relay |
| `AGENTTHUMBS_NO_PREPARE` | | `1` refuses `prepare` requests |

Plan on 2 to 4 GB of RAM and two CPU cores per emulator. The container
becomes healthy once every emulator has booted, and `docker stop` shuts the
emulators down before it exits (give it `--stop-timeout 60`).

## Build

From the repository root:

```bash
docker build -f docker/android/Dockerfile -t ghcr.io/appeeky/agentthumbs-android .
```

This builds agentthumbs from the checkout. `--build-arg AGENTTHUMBS_VERSION=0.5.0`
installs that version from npm instead. CI builds the image on pull requests
that touch `docker/`, and pushes it to GHCR for each release.
