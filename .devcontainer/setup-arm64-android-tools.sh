#!/usr/bin/env bash
set -euo pipefail

ARCH="$(uname -m)"
if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    echo "Installing ARM64 Android build tools (v${ANDROID_BUILD_TOOLS_VERSION})..."
    curl -fsSL https://raw.githubusercontent.com/Commit451/android-arm-build-tools/main/install.sh -o /tmp/install.sh
    chmod +x /tmp/install.sh
    /tmp/install.sh --version "${ANDROID_BUILD_TOOLS_VERSION}" --sdk "${ANDROID_SDK_ROOT}"
    rm /tmp/install.sh

    # Symlink native system CMake and Ninja into SDK directory
    mkdir -p "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin"
    ln -sf /usr/bin/cmake "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin/cmake"
    ln -sf /usr/bin/ninja "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin/ninja"

    # The NDK from sdkmanager is x86_64 only: replace it with the arm64 musl build of the same release
    # from https://github.com/HomuHomu833/android-ndk-custom, e.g. android-ndk-r28c-aarch64-linux-musl.tar.xz
    echo "Installing ARM64 Android NDK ${ANDROID_NDK_RELEASE} into ${ANDROID_NDK_HOME}..."
    NDK_ARCHIVE="android-ndk-${ANDROID_NDK_RELEASE}-aarch64-linux-musl.tar.xz"
    NDK_TAG="${ANDROID_NDK_RELEASE%%[a-z]}"   # r28c -> r28
    rm -rf "${ANDROID_NDK_HOME}"
    mkdir -p "${ANDROID_NDK_HOME}"
    curl -fsSL "https://github.com/HomuHomu833/android-ndk-custom/releases/download/${NDK_TAG}/${NDK_ARCHIVE}" -o "/tmp/${NDK_ARCHIVE}"
    tar -xf "/tmp/${NDK_ARCHIVE}" -C "${ANDROID_NDK_HOME}" --strip-components=1
    rm "/tmp/${NDK_ARCHIVE}"
fi