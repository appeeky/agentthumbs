# syntax=docker/dockerfile:1.7
#
# ghcr.io/appeeky/agentthumbs-android: headless Android emulators plus
# agentthumbs, for Linux hosts with KVM. Build from the repository root:
#
#   docker build -f docker/android/Dockerfile -t ghcr.io/appeeky/agentthumbs-android .
#
# Android system images are NOT in this image. The entrypoint downloads one on
# first start, after you accept the Android SDK License with
# ACCEPT_ANDROID_SDK_LICENSE=yes, into the /opt/android-sdk-data volume.

ARG UBUNTU_VERSION=24.04
ARG NODE_IMAGE=node:22-bookworm-slim

# --- agentthumbs from this checkout ------------------------------------------
FROM ${NODE_IMAGE} AS agentthumbs
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/agentthumbs/package.json packages/agentthumbs/
RUN npm ci --no-audit --no-fund
COPY packages/agentthumbs packages/agentthumbs
RUN mkdir -p /out && npm run build \
 # --ignore-scripts: the prepack step builds the macOS-only iPhone Mirroring helper.
 && npm pack --ignore-scripts -w packages/agentthumbs --pack-destination /out \
 && mv /out/appeeky-agentthumbs-*.tgz /out/agentthumbs.tgz

FROM ${NODE_IMAGE} AS node

# --- runtime -------------------------------------------------------------------
FROM ubuntu:${UBUNTU_VERSION}

# Android command-line tools build number (sdkmanager, avdmanager).
ARG CMDLINE_TOOLS_BUILD=11076708
# Empty: install agentthumbs from this checkout. A version (e.g. 0.5.0): from npm.
ARG AGENTTHUMBS_VERSION=

ENV DEBIAN_FRONTEND=noninteractive \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    ANDROID_AVD_HOME=/opt/android-sdk-data/avd \
    ANDROID_EMULATOR_HOME=/opt/android-sdk-data/emulator-home \
    PATH=/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/emulator:/opt/android-sdk/platform-tools:/usr/local/bin:$PATH

# JDK: sdkmanager and avdmanager are Java programs. The rest are the shared
# libraries the emulator loads even without a window.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tini procps \
      openjdk-17-jre-headless \
      libpulse0 libgl1 libegl1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6 \
      libxdamage1 libxrandr2 libxkbfile1 libxkbcommon0 libdbus-1-3 libasound2t64 libbsd0 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version

# Android SDK tools: cmdline-tools, emulator and platform-tools. System images
# live in the data volume (see the entrypoint), linked in so the emulator finds them.
RUN mkdir -p /opt/android-sdk/cmdline-tools /opt/android-sdk-data \
 && curl -fsSL -o /tmp/cmdline-tools.zip "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_BUILD}_latest.zip" \
 && unzip -q /tmp/cmdline-tools.zip -d /tmp/cmdline-tools \
 && mv /tmp/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \
 && rm -rf /tmp/cmdline-tools /tmp/cmdline-tools.zip \
 && yes | sdkmanager --licenses > /dev/null \
 && sdkmanager --install "emulator" "platform-tools" > /dev/null \
 # The licence answers above are the image builder's, for the tools only. Each user
 # accepts again at first start before a system image is downloaded.
 && rm -rf /opt/android-sdk/licenses /root/.android \
 && ln -s /opt/android-sdk-data/system-images /opt/android-sdk/system-images

COPY --from=agentthumbs /out/agentthumbs.tgz /tmp/agentthumbs.tgz
RUN if [ -n "$AGENTTHUMBS_VERSION" ]; then npm install -g --no-audit --no-fund "@appeeky/agentthumbs@${AGENTTHUMBS_VERSION}"; \
    else npm install -g --no-audit --no-fund /tmp/agentthumbs.tgz; fi \
 && rm /tmp/agentthumbs.tgz && npm cache clean --force \
 && agentthumbs --help > /dev/null

COPY docker/android/entrypoint.sh /usr/local/bin/agentthumbs-android
RUN chmod 755 /usr/local/bin/agentthumbs-android

VOLUME ["/opt/android-sdk-data"]
# The emulators are ready once this file exists.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10m --retries=3 CMD test -f /run/agentthumbs-android/ready
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agentthumbs-android"]
CMD ["serve"]
