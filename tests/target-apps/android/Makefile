REPO_URL       := https://github.com/cpholguera/mas-app-android
PREPARE_SCRIPT := $(CURDIR)/prepare_android_build.py
DIST_DIR       := $(CURDIR)/dist

GADGET         ?= 0
GADGET_ADDRESS ?= 127.0.0.1
GADGET_PORT    ?= 27042
FRIDA_VERSION  ?=

ifdef TARGET_APP
  _APP_ABS := $(realpath $(CURDIR)/$(TARGET_APP))

  ifeq ($(filter $(CURDIR)/%,$(_APP_ABS)),)
    $(error TARGET_APP "$(TARGET_APP)" must be a directory inside $(CURDIR))
  endif

  APP_ID    := $(subst -,_,$(TARGET_APP)).frooky.target.app
  BUILD_DIR := $(_APP_ABS)/build
  APK_SRC   := $(BUILD_DIR)/app/build/outputs/apk/debug/app-debug.apk
  APK_DST   := $(DIST_DIR)/$(TARGET_APP).apk
endif

JAVA_HOME ?= $(shell java -XshowSettings:property -version 2>&1 | grep java.home | awk '{print $$3}')

ALL_APPS := $(shell for f in */MastgTest.kt; do [ -f "$$f" ] && dirname "$$f"; done)

GRADLE_FILE = $(BUILD_DIR)/app/build.gradle.kts

# $(call inject,<snippet file suffix>,<marker>)
define inject
@[ -f "$(TARGET_APP)/build.gradle.kts.$(1)" ] && \
	perl -i -pe "s|// $(2)|$$(cat "$(TARGET_APP)/build.gradle.kts.$(1)")|" \
		"$(GRADLE_FILE)" && \
	echo "Injected build.gradle.kts.$(1) at // $(2)" || true
endef

.PHONY: build build-all install install-all uninstall uninstall-all clean clean-all

build: $(BUILD_DIR) $(DIST_DIR)
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make build TARGET_APP=<name>"; exit 1; }

	@# The clone is patched in place below, so a newer upstream replaces it (reset + clean) instead of a pull.
	@if [ ! -d "$(BUILD_DIR)/.git" ]; then \
		git clone $(REPO_URL) $(BUILD_DIR); \
	elif ! git -C "$(BUILD_DIR)" fetch --quiet origin; then \
		echo "WARNING: cannot fetch $(REPO_URL), building on $$(git -C "$(BUILD_DIR)" rev-parse --short HEAD)."; \
	elif [ "$$(git -C "$(BUILD_DIR)" rev-parse HEAD)" != "$$(git -C "$(BUILD_DIR)" rev-parse origin/HEAD)" ]; then \
		echo "Upstream changed: $$(git -C "$(BUILD_DIR)" rev-parse --short HEAD) -> $$(git -C "$(BUILD_DIR)" rev-parse --short origin/HEAD), clean build."; \
		git -C "$(BUILD_DIR)" reset --quiet --hard origin/HEAD && git -C "$(BUILD_DIR)" clean --quiet -ffdx; \
	else \
		echo "Upstream unchanged ($$(git -C "$(BUILD_DIR)" rev-parse --short HEAD))."; \
	fi
	@echo "Base app: $(REPO_URL) @ $$(git -C "$(BUILD_DIR)" rev-parse --short HEAD)"

	@# Reset tracked base-app files and overlays while keeping Gradle/CMake build outputs intact.
	@git -C "$(BUILD_DIR)" checkout --quiet -- .
	@rm -rf "$(BUILD_DIR)/app/cpp" \
		"$(BUILD_DIR)/app/src/main/jniLibs" \
		"$(BUILD_DIR)/app/src/main/java/org/owasp/mastestapp/FrookyGadgetInitProvider.kt"

	@[ -n "$(TARGET_APP)" ] && \
		perl -i -pe 's|applicationId = "org.owasp.mastestapp"|applicationId = "$(APP_ID)"|' \
			"$(GRADLE_FILE)" && \
		echo "Set applicationId to $(APP_ID)" || true

	@[ -f "$(TARGET_APP)/MastgTest.kt" ] && \
		cp -f "$(TARGET_APP)/MastgTest.kt" \
			"$(BUILD_DIR)/app/src/main/java/org/owasp/mastestapp/MastgTest.kt" && \
		echo "Copied MastgTest.kt" || true

	$(call inject,plugins,ADD_PLUGINS_HERE)
	$(call inject,build,ADD_BUILD_HERE)
	$(call inject,android,ADD_ANDROID_HERE)
	$(call inject,sections,ADD_SECTIONS_HERE)
	$(call inject,libs,ADD_LIBS_HERE)

	@[ -f "$(TARGET_APP)/AndroidManifest.xml" ] && \
		cp "$(TARGET_APP)/AndroidManifest.xml" "$(BUILD_DIR)/app/src/main/AndroidManifest.xml" && \
		echo "Replaced AndroidManifest.xml" || true

	@[ -d "$(TARGET_APP)/cpp" ] && \
		mkdir -p "$(BUILD_DIR)/app/cpp" && cp -R "$(TARGET_APP)/cpp/." "$(BUILD_DIR)/app/cpp/" && \
		echo "Copied native source code folder." || true

	@[ -f "$(BUILD_DIR)/app/src/main/res/values/strings.xml" ] && \
		perl -i -pe "s|<string name=\"app_name\">MASTestApp</string>|<string name=\"app_name\">frooky: $(TARGET_APP)</string>|" \
			"$(BUILD_DIR)/app/src/main/res/values/strings.xml" && \
		echo "Replaced app_name in strings.xml" || true

	@if [ "$(GADGET)" = "1" ]; then \
		python3 "$(PREPARE_SCRIPT)" stage-gadget \
			--build-dir "$(BUILD_DIR)" \
			--address "$(GADGET_ADDRESS)" \
			--port "$(GADGET_PORT)" \
			$(if $(FRIDA_VERSION),--frida-version "$(FRIDA_VERSION)"); \
	fi

	cd $(BUILD_DIR) && JAVA_HOME="$(JAVA_HOME)" ./gradlew assembleDebug
	mv $(APK_SRC) $(APK_DST)
	@echo "APK available at: $(APK_DST)"

build-all:
	@for app in $(ALL_APPS); do \
		echo "=== Building $$app ==="; \
		$(MAKE) build TARGET_APP=$$app || exit 1; \
	done

install:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make install TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	adb install -r "$(APK_DST)"

install-all:
	@for app in $(ALL_APPS); do \
		echo "=== Installing $$app ==="; \
		$(MAKE) install TARGET_APP=$$app || exit 1; \
	done

uninstall:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make uninstall TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	adb uninstall "$(APP_ID)"

uninstall-all:
	@for app in $(ALL_APPS); do \
		echo "=== Uninstalling $$app ==="; \
		$(MAKE) uninstall TARGET_APP=$$app || exit 1; \
	done

clean:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make clean TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	rm -rf $(BUILD_DIR)

clean-all:
	@for app in $(ALL_APPS); do \
		echo "=== Cleaning $$app ==="; \
		$(MAKE) clean TARGET_APP=$$app || exit 1; \
	done
	rm -rf $(DIST_DIR)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(DIST_DIR):
	mkdir -p $(DIST_DIR)
