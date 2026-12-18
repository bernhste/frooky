FROM mcr.microsoft.com/devcontainers/base:trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 \
        adb \
        openjdk-21-jdk-headless \
        unzip \
        cmake \
        ninja-build \
    && rm -rf /var/lib/apt/lists/*

ARG USERNAME=vscode

# the uv version and Python of CI (version: and python-version: of astral-sh/setup-uv in .github/)
COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /uvx /bin/
ENV UV_PYTHON=3.14

RUN mkdir -p /commandhistory \
    && touch /commandhistory/.bash_history /commandhistory/.zsh_history \
    && chown -R $USERNAME /commandhistory \
    && echo "export PROMPT_COMMAND='history -a' && export HISTFILE=/commandhistory/.bash_history" >> "/home/$USERNAME/.bashrc" \
    && echo "export HISTFILE=/commandhistory/.zsh_history\nsetopt INC_APPEND_HISTORY" >> "/home/$USERNAME/.zshrc"

# --- Android SDK / NDK / CMake ---
# Newer cmdline-tools delegate sdkmanager to an x86_64 android binary, which fails in linux/arm64 containers
ARG CMDLINE_TOOLS_VERSION=15859902
# Version 36 is required for android-arm-build-tools used in linux/arm64 environments
ARG PLATFORM_VERSION=36
ARG BUILD_TOOLS_VERSION=36.0.0
# NDK r28c and CMake 3.22.1, the defaults of the Android Gradle plugin the target apps build with; CI installs the
# same in .github/workflows/build-target-apps-android.yml.
# NDK_RELEASE must name the same NDK: setup-arm64-android-tools.sh downloads its arm64 build.
ARG NDK_VERSION=28.2.13676358
ARG NDK_RELEASE=r28c
ARG CMAKE_VERSION=3.22.1

ENV ANDROID_SDK_ROOT=/opt/android-sdk
ENV ANDROID_HOME=$ANDROID_SDK_ROOT
ENV ANDROID_NDK_HOME=$ANDROID_SDK_ROOT/ndk/${NDK_VERSION}
ENV PATH=$PATH:$ANDROID_SDK_ROOT/cmdline-tools/latest/bin:$ANDROID_SDK_ROOT/platform-tools:$ANDROID_NDK_HOME

ENV ANDROID_BUILD_TOOLS_VERSION=${BUILD_TOOLS_VERSION}
ENV ANDROID_CMAKE_VERSION=${CMAKE_VERSION}
ENV ANDROID_NDK_RELEASE=${NDK_RELEASE}

RUN mkdir -p $ANDROID_SDK_ROOT/cmdline-tools \
    && curl -fsSL "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" -o /tmp/cmdline-tools.zip \
    && unzip -q /tmp/cmdline-tools.zip -d $ANDROID_SDK_ROOT/cmdline-tools \
    && mv $ANDROID_SDK_ROOT/cmdline-tools/cmdline-tools $ANDROID_SDK_ROOT/cmdline-tools/latest \
    && rm /tmp/cmdline-tools.zip

COPY setup-arm64-android-tools.sh $ANDROID_SDK_ROOT/setup-arm64-android-tools.sh

# switch to vscode user
RUN chown -R $USERNAME:$USERNAME $ANDROID_SDK_ROOT
USER $USERNAME

RUN yes | sdkmanager --licenses > /dev/null \
    && sdkmanager \
        "platform-tools" \
        "platforms;android-${PLATFORM_VERSION}" \
        "build-tools;${BUILD_TOOLS_VERSION}" \
        "ndk;${NDK_VERSION}" \
        "cmake;${CMAKE_VERSION}"

# for the user, in ~/.local/share/uv/python
RUN uv python install 3.14

RUN chmod +x $ANDROID_SDK_ROOT/setup-arm64-android-tools.sh && \
    $ANDROID_SDK_ROOT/setup-arm64-android-tools.sh
