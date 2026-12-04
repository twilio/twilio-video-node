# Developer Guide

> This guide is for Twilio employees working on the SDK. If you're an external developer, the best way to contribute is by building with the SDK, reporting issues, and sharing feedback. See the [developer docs](https://www.twilio.com/docs/video/node) for usage and the [API reference](https://twilio.github.io/twilio-video-node/latest/) for API docs.

## 1. Prerequisites

| Tool          | Version                                | Install (macOS)          | Install (Debian/Ubuntu)           |
| ------------- | -------------------------------------- | ------------------------ | --------------------------------- |
| Node.js       | >= 24.0.0                              | `nvm install 24`         | `nvm install 24`                  |
| CMake         | >= 3.15                                | `brew install cmake`     | `apt-get install cmake`           |
| Maven         | >= 3.8                                 | `brew install maven`     | `apt-get install maven`           |
| C++ toolchain | C++20 (clang++ on macOS, g++ on Linux) | Xcode Command Line Tools | `apt-get install build-essential` |

### Linux: X11 development libraries

The link step needs them even though this SDK never captures a screen: libwebrtc's
Linux build pulls in desktop capture, which links X11. Without them the build
fails at link time with `cannot find -lX11` and six similar errors.

```bash
sudo apt-get install -y --no-install-recommends \
  libx11-dev libxext-dev libxdamage-dev libxfixes-dev \
  libxcomposite-dev libxrandr-dev libxtst-dev
```

`docker/Dockerfile` installs the same set, so a container build needs no extra step. `docker/build.sh`
builds the image and `docker/run.sh` opens a shell in it. It mounts `../rtc-cpp` at
`/opt/twilio/rtc-cpp` when that checkout exists, for a source build.

### macOS: deployment target and Xcode

The addon targets macOS 26. CMakeLists pins `CMAKE_OSX_DEPLOYMENT_TARGET`, so a
local build on an older macOS compiles but will not load.

rtc-cpp's darwin library is built with Apple clang 17, which Xcode 26.0 provides.
Newer Xcode releases ship a clang that rejects rtc-cpp's headers. If you have
several Xcodes installed, select that one with `DEVELOPER_DIR`, as CI does.

## 2. Get rtc-cpp

The native addon links against rtc-cpp (Twilio's C++ Video library).

### Download from Artifactory

The simplest option is an access token. Get one from [twilio.jfrog.io](https://twilio.jfrog.io) under your user profile, then:

```sh
RTC_CPP_ARTIFACTORY_TOKEN=YOUR_ARTIFACTORY_TOKEN npm run fetch-deps
```

This downloads the artifact directly, with no Maven setup. CI uses the same path, with a short-lived token from OIDC.

#### Via Maven

Alternatively, configure Maven with your Artifactory credentials by creating `~/.m2/settings.xml`:

```xml
<settings>
  <servers>
    <server>
      <id>artifactory</id>
      <username>your.name@twilio.com</username>
      <password>YOUR_ARTIFACTORY_TOKEN</password>
    </server>
  </servers>
  <profiles>
    <profile>
      <id>artifactory</id>
      <repositories>
        <repository>
          <id>artifactory</id>
          <url>https://twilio.jfrog.io/artifactory/releases</url>
        </repository>
      </repositories>
    </profile>
  </profiles>
</settings>
```

Then fetch the deps:

```sh
npm run fetch-deps
```

The rtc-cpp version is pinned in `.rtc-cpp-version`; bump that file to move to a new release.

Optional vars: `RTC_CPP_VERSION` (overrides the pin), `RTC_CPP_BUILD_TYPE` (default: `release`), `MAVEN_REPO` (default: `releases`).

#### Maven auth troubleshooting

If Maven authentication fails, set `RTC_CPP_ARTIFACTORY_TOKEN` as shown above. To download the artifact by hand instead and pass it via `RTC_CPP_ARCHIVE`:

```sh
VERSION=$(cat .rtc-cpp-version)
curl -L -H "Authorization: Bearer $RTC_CPP_ARTIFACTORY_TOKEN" \
  "https://twilio.jfrog.io/artifactory/releases/com/twilio/sdk/twilio-video/$VERSION/twilio-video-$VERSION-darwin.tar.bz2" \
  -o /tmp/twilio-video-darwin.tar.bz2

RTC_CPP_ARCHIVE=/tmp/twilio-video-darwin.tar.bz2 npm run fetch-deps
```

### Local source checkout

To build against a local twilio-video-cpp source tree, point the build at it with `TWILIO_VIDEO_SRC_ROOT=/path/to/rtc-cpp` (or `npm run build -- --twilio-video-src /path/to/rtc-cpp`). The tree must already be built; CMake expects the output under `cmake-build-{build_type}/` (e.g. `cmake-build-release`). When set, this source takes priority over downloaded artifacts and `deps/twilio-video/`.

## 3. Build

```sh
npm install
npm run build
npm run build:ts
```

| Script                  | Description                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run build`         | Native addon via `scripts/build.js` (release by default; set `RTC_CPP_BUILD_TYPE=Debug` for debug) |
| `npm run build:debug`   | Native addon (debug) via cmake-js                                                                  |
| `npm run build:release` | Native addon (release) via cmake-js                                                                |
| `npm run build:ts`      | TypeScript (tsdown -> dist/)                                                                       |
| `npm run rebuild`       | Clean + full native build                                                                          |
| `npm run clean`         | Remove native build artifacts                                                                      |

### Tests and checks

Unit tests need the native addon built; integration tests additionally need the
credentials in [section 4](#4-credentials) and reach the live Twilio service.

| Script                     | Description                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `npm run test:unit`        | Unit suite (requires the native addon)                                              |
| `npm run test:unit:pure`   | The subset that does not load the addon                                             |
| `npm run test:coverage`    | Unit suite with the coverage thresholds CI enforces                                 |
| `npm run test:integration` | End-to-end suite against live Twilio rooms                                          |
| `npm run test:browser`     | Interop tests with a headless Google Chrome participant                             |
| `npm test`                 | Everything - needs the credentials in section 4 and Google Chrome                   |
| `npm run lint`             | ESLint                                                                              |
| `npm run format:check`     | Prettier, check only (`npm run format` writes)                                      |
| `npm run typecheck`        | `tsc --noEmit` over lib and tests (run `npm run build:ts` first)                    |
| `npm run check:examples`   | Syntax-checks the examples and typechecks them against the built `.d.cts`           |
| `npm run docs`             | TypeDoc API reference into `docs/`                                                  |
| `npm run api:check`        | Builds `dist/` and fails if the public API differs from `etc/video-node-sdk.api.md` |
| `npm run api:report`       | Builds `dist/` and rewrites `etc/video-node-sdk.api.md`                             |

`etc/video-node-sdk.api.md` is the public API as [API Extractor](https://api-extractor.com/) reads it from the built declarations. CI runs `npm run api:check`. When a change to the public API is intended, run `npm run api:report` and commit the updated report, so the change shows in the PR diff.

`npm run test:browser` needs Google Chrome installed and the same credentials as `test:integration`.

## 4. Credentials

The examples load credentials from a `.env` file at the repo root (via the shared
`examples/helpers/token.js` helper). Copy the committed template and fill in your
values:

```sh
cp .env.example .env
# then edit .env and set TWILIO_ACCOUNT_SID / TWILIO_API_KEY / TWILIO_API_SECRET
node examples/audio_push.js [room-name]
```

Get these from the [Twilio Console](https://www.twilio.com/console) under API Keys.
`.env` is gitignored, so your real credentials are never committed.

## 5. Troubleshooting

This section covers building from source. For errors installing or loading the
published package, see
[Troubleshooting](https://www.twilio.com/docs/video/media-sdk-troubleshooting)
in the developer docs.

### `CMake Error ... unable to find Twilio-Video-C++`

No twilio-video-cpp could be located: `TWILIO_VIDEO_SRC_ROOT` is unset and `deps/twilio-video` does not exist. Run `npm run fetch-deps`, or point `TWILIO_VIDEO_SRC_ROOT` at a built local source tree (see [Local source checkout](#local-source-checkout)).

### `No prebuilt binary for <platform>-<arch>, and no local build in build/Release or build/Debug.`

A `NativeBindingLoadError`: the native addon isn't built and no matching prebuild exists. Run `npm run build`. If the message also says to fetch dependencies, `deps/twilio-video` is missing - run `npm run fetch-deps` first.

### `The local build at <path> failed to load.`

A `NativeBindingLoadError` with a local build present. It was built for a different Node ABI, or a system library it needs is missing. On Linux that is usually the X11 development packages; see [section 1](#linux-x11-development-libraries). Rebuild with `npm run build`.

### `<platform>-<arch> is not a supported platform.`

An `UnsupportedPlatformError`: the addon is not built for this `process.platform`/`process.arch`. The SDK builds for `linux-x64` and `darwin-arm64`; Intel Macs and Linux arm64 are not supported. On Linux it is also thrown for a glibc older than 2.38.

### `TWILIO_ACCOUNT_SID, TWILIO_API_KEY, and TWILIO_API_SECRET are required`

Your `.env` is missing or has empty values for these keys. Copy `.env.example`
to `.env` and fill them in. See [section 4](#4-credentials).

### Maven auth fails with 401

Check that your `~/.m2/settings.xml` is configured correctly and your Artifactory token is valid. See the [Maven auth troubleshooting](#maven-auth-troubleshooting) section for the `RTC_CPP_ARCHIVE` bypass.
