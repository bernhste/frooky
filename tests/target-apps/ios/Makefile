REPO_URL       := https://github.com/cpholguera/mas-app-ios
PREPARE_SCRIPT := $(CURDIR)/prepare_ios_build.py
# A third-party SDK that every app embeds as a dynamic framework
SDK_SOURCE     := $(CURDIR)/MastgSDK/MastgSDK.swift

# PLATFORM: simulator (default) | device
PLATFORM       ?= simulator
ifeq ($(filter simulator device,$(PLATFORM)),)
  $(error PLATFORM "$(PLATFORM)" must be 'simulator' or 'device')
endif

# GADGET_ADDRESS defaults to 127.0.0.1 so Simulator builds do not expose port 27042 on the host network;
# pass GADGET_ADDRESS=0.0.0.0 explicitly when reaching a physical device over Wi-Fi/LAN.
GADGET            ?= 0
GUM_GRAFT_ENABLED ?= 0
ifeq ($(PLATFORM)-$(GUM_GRAFT_ENABLED),simulator-1)
  $(error GUM_GRAFT_ENABLED=1 applies only to PLATFORM=device; iOS Simulator does not need gum-graft)
endif
GADGET_ADDRESS    ?= 127.0.0.1
GADGET_PORT       ?= 27042
# resume | wait: wait holds the app before its own code runs, until a client resumes it. An app's app.mk can set it.
GADGET_ON_LOAD    ?= resume
SIM_UDID          ?= booted
DEVICE_UDID       ?=
TEAM_ID           ?=
FRIDA_VERSION     ?=
GUM_GRAFT         ?= gum-graft

DIST_ROOT      := $(CURDIR)/dist
DIST_DIR       := $(if $(filter device,$(PLATFORM)),$(DIST_ROOT)/device,$(DIST_ROOT))

ifdef TARGET_APP
  _APP_ABS := $(realpath $(CURDIR)/$(TARGET_APP))

  ifeq ($(filter $(CURDIR)/%,$(_APP_ABS)),)
    $(error TARGET_APP "$(TARGET_APP)" must be a directory inside $(CURDIR))
  endif

  # An app's app.mk can set CONFIGURATION and BUILD_SETTINGS, e.g. for a stripped Release build, and GADGET_ON_LOAD.
  CONFIGURATION  := Debug
  BUILD_SETTINGS :=
  -include $(_APP_ABS)/app.mk

  APP_ID       := $(subst -,_,$(TARGET_APP)).frooky.target.app
  BUILD_DIR    := $(_APP_ABS)/build
  CLONE_DIR    := $(BUILD_DIR)/mas-app-ios
  DERIVED_DATA := $(BUILD_DIR)/derived-data-$(PLATFORM)
  GADGET_STAGE := $(BUILD_DIR)/gadget-$(PLATFORM)
  SDK_DIR      := $(BUILD_DIR)/sdk-$(PLATFORM)
  # Code that runs before main(), which frooky can only hook while Gadget holds the app.
  OBJC_SOURCES := $(if $(filter 1,$(GADGET)),$(wildcard $(_APP_ABS)/*.m))
  OBJECTS_DIR  := $(BUILD_DIR)/objects-$(PLATFORM)
  SDK_SUFFIX   := $(if $(filter device,$(PLATFORM)),iphoneos,iphonesimulator)
  IOS_APP_SRC  := $(DERIVED_DATA)/Build/Products/$(CONFIGURATION)-$(SDK_SUFFIX)
  APP_DST      := $(DIST_DIR)/$(TARGET_APP).app
endif

ALL_APPS := $(shell for f in */MastgTest.swift; do [ -f "$$f" ] && dirname "$$f"; done)

.PHONY: build build-all install install-all uninstall uninstall-all clean clean-all

build: $(BUILD_DIR) $(DIST_DIR)
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make build TARGET_APP=<name>"; exit 1; }

	python3 "$(PREPARE_SCRIPT)" check-prereqs \
		--platform "$(PLATFORM)" \
		$(if $(filter 1,$(GADGET)),--gadget) \
		$(if $(filter 1,$(GUM_GRAFT_ENABLED)),--enable-gum-graft,--no-enable-gum-graft) \
		$(if $(TEAM_ID),--team-id "$(TEAM_ID)") \
		--gum-graft "$(GUM_GRAFT)"

	@if [ ! -d "$(CLONE_DIR)/.git" ]; then \
		git clone $(REPO_URL) $(CLONE_DIR); \
	else \
		echo "Repo already cloned, skipping git clone."; \
	fi

	@[ -f "$(TARGET_APP)/MastgTest.swift" ] && \
		cp -f "$(TARGET_APP)/MastgTest.swift" \
			"$(CLONE_DIR)/MASTestApp/MastgTest.swift" && \
		echo "Copied MastgTest.swift" || true

	cp $(CLONE_DIR)/.github/Local.xcconfig.ci $(CLONE_DIR)/Local.xcconfig

	@perl -i -pe 's|^(PRODUCT_BUNDLE_IDENTIFIER\s*=\s*).*|$${1}$(APP_ID)|' \
		"$(CLONE_DIR)/Local.xcconfig" && \
		echo "Set PRODUCT_BUNDLE_IDENTIFIER to $(APP_ID)"

	@printf '\nINFOPLIST_KEY_CFBundleDisplayName = frooky: %s\n' "$(TARGET_APP)" >> "$(CLONE_DIR)/Local.xcconfig" && \
		echo "Set CFBundleDisplayName to frooky: $(TARGET_APP)"

	python3 "$(PREPARE_SCRIPT)" build-sdk \
		--platform "$(PLATFORM)" \
		--source "$(SDK_SOURCE)" \
		--out-dir "$(SDK_DIR)" \
		--project-dir "$(CLONE_DIR)" \
		--configuration "$(CONFIGURATION)"
# Local.xcconfig is applied at both project and target level, so avoid $(inherited) on linker flags.
	@printf 'FRAMEWORK_SEARCH_PATHS = $$(inherited) "%s"\nFROOKY_SDK_LDFLAGS = -framework MastgSDK -Wl,-rpath,@executable_path/Frameworks\nOTHER_LDFLAGS = $$(FROOKY_SDK_LDFLAGS) $$(FROOKY_OBJECT_LDFLAGS) $$(FROOKY_GADGET_LDFLAGS)\n' "$(SDK_DIR)" >> "$(CLONE_DIR)/Local.xcconfig" && \
		echo "Configured MastgSDK.framework link flags ($(SDK_DIR))"

	@OBJECTS=""; \
	for source in $(OBJC_SOURCES); do \
		OBJECT=$$(python3 "$(PREPARE_SCRIPT)" build-object \
			--platform "$(PLATFORM)" \
			--source "$$source" \
			--out-dir "$(OBJECTS_DIR)" \
			--project-dir "$(CLONE_DIR)" \
			--configuration "$(CONFIGURATION)") || exit 1; \
		OBJECTS="$$OBJECTS \"$$OBJECT\""; \
		echo "Configured $$(basename "$$source") link flags ($$OBJECT)"; \
	done; \
	if [ -n "$$OBJECTS" ]; then \
		printf 'FROOKY_OBJECT_LDFLAGS =%s\n' "$$OBJECTS" >> "$(CLONE_DIR)/Local.xcconfig"; \
	fi

	@if [ "$(GADGET)" = "1" ]; then \
		STAGED=$$(python3 "$(PREPARE_SCRIPT)" stage-gadget \
			--platform "$(PLATFORM)" \
			--stage-dir "$(GADGET_STAGE)" \
			$(if $(FRIDA_VERSION),--frida-version "$(FRIDA_VERSION)")) && \
		printf 'FROOKY_GADGET_LDFLAGS = -Wl,-needed_library,"%s"\n' "$$STAGED" >> "$(CLONE_DIR)/Local.xcconfig" && \
		if [ "$(GADGET_ADDRESS)" != "127.0.0.1" ] && [ "$(GADGET_ADDRESS)" != "localhost" ] && [ "$(GADGET_ADDRESS)" != "::1" ]; then \
			printf 'INFOPLIST_KEY_NSLocalNetworkUsageDescription = Frida Gadget local network listener\n' >> "$(CLONE_DIR)/Local.xcconfig"; \
		fi && \
		echo "Configured Frida Gadget link flags ($$STAGED, address=$(GADGET_ADDRESS):$(GADGET_PORT))"; \
	fi

# gum-graft adds segments without updating LC_DYLD_CHAINED_FIXUPS.seg_count, which dyld rejects on MH_DYLIB (*.debug.dylib).
	@if [ "$(PLATFORM)" = "simulator" ]; then \
		cd "$(CLONE_DIR)" && \
		IOS_SCHEME=$$(xcodebuild -list -json | jq -r '.project.targets[0]') && \
		SIM_NAME=$$(xcrun simctl list devices available -j | \
			jq -r '[.devices | to_entries[] | select(.key | contains("iOS")) | .value[]] | map(select(.isAvailable == true)) | first | .name') && \
		echo "Using scheme: $$IOS_SCHEME" && \
		echo "Using simulator: $$SIM_NAME" && \
		echo "Using configuration: $(CONFIGURATION) (GADGET=$(GADGET))" && \
		xcodebuild build \
			-project "MASTestApp.xcodeproj" \
			-scheme "$$IOS_SCHEME" \
			-configuration "$(CONFIGURATION)" \
			-destination "platform=iOS Simulator,name=$$SIM_NAME" \
			-derivedDataPath "$(DERIVED_DATA)" \
			CODE_SIGN_IDENTITY="" \
			CODE_SIGNING_REQUIRED=NO \
			CODE_SIGNING_ALLOWED=NO \
			$(BUILD_SETTINGS); \
	else \
		RESOLVED_TEAM=$$(python3 "$(PREPARE_SCRIPT)" resolve-team-id $(if $(TEAM_ID),--team-id "$(TEAM_ID)")) && \
		cd "$(CLONE_DIR)" && \
		IOS_SCHEME=$$(xcodebuild -list -json | jq -r '.project.targets[0]') && \
		echo "Using scheme: $$IOS_SCHEME" && \
		echo "Using destination: generic/platform=iOS (TEAM_ID=$$RESOLVED_TEAM, GADGET=$(GADGET))" && \
		echo "Using configuration: $(CONFIGURATION)" && \
		xcodebuild build \
			-project "MASTestApp.xcodeproj" \
			-scheme "$$IOS_SCHEME" \
			-configuration "$(CONFIGURATION)" \
			-destination "generic/platform=iOS" \
			-derivedDataPath "$(DERIVED_DATA)" \
			-allowProvisioningUpdates \
			CODE_SIGN_STYLE=Automatic \
			CODE_SIGN_IDENTITY="Apple Development" \
			DEVELOPMENT_TEAM="$$RESOLVED_TEAM" \
			$(if $(filter 1,$(GUM_GRAFT_ENABLED)),ENABLE_DEBUG_DYLIB=NO) \
			$(BUILD_SETTINGS); \
	fi

	mkdir -p $(DIST_DIR)
	rm -rf $(APP_DST)
	cp -r $(IOS_APP_SRC)/*.app $(APP_DST)

	python3 "$(PREPARE_SCRIPT)" embed-sdk \
		--platform "$(PLATFORM)" \
		--app "$(APP_DST)" \
		--sdk-dir "$(SDK_DIR)" \
		$(if $(TEAM_ID),--team-id "$(TEAM_ID)")

	@if [ "$(GADGET)" = "1" ]; then \
		python3 "$(PREPARE_SCRIPT)" finalize-app \
			--platform "$(PLATFORM)" \
			--app "$(APP_DST)" \
			--staged-gadget "$(GADGET_STAGE)/FridaGadget.dylib" \
			--address "$(GADGET_ADDRESS)" \
			--port "$(GADGET_PORT)" \
			--on-load "$(GADGET_ON_LOAD)" \
			$(if $(TEAM_ID),--team-id "$(TEAM_ID)") \
			--gum-graft "$(GUM_GRAFT)" \
			$(if $(filter 1,$(GUM_GRAFT_ENABLED)),--enable-gum-graft,--no-enable-gum-graft); \
	fi

	@echo "iOS app available at: $(APP_DST)"

build-all:
	@set -e; for app in $(ALL_APPS); do \
		echo "=== Building $$app (PLATFORM=$(PLATFORM), GADGET=$(GADGET)) ==="; \
		$(MAKE) build TARGET_APP=$$app; \
	done

install:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make install TARGET_APP=<name>"; exit 1; }
	@[ -d "$(APP_DST)" ] || { echo "ERROR: $(APP_DST) not found. Run 'make build TARGET_APP=$(TARGET_APP) PLATFORM=$(PLATFORM)' first."; exit 1; }
	@if [ "$(PLATFORM)" = "simulator" ]; then \
		xcrun simctl terminate "$(SIM_UDID)" "$(APP_ID)" >/dev/null 2>&1 || true; \
		xcrun simctl install "$(SIM_UDID)" "$(APP_DST)"; \
	else \
		UDID=$$(python3 "$(PREPARE_SCRIPT)" resolve-device-udid $(if $(DEVICE_UDID),--device-udid "$(DEVICE_UDID)")) && \
		xcrun devicectl device install app --device "$$UDID" "$(APP_DST)"; \
	fi

install-all:
	@set -e; for app in $(ALL_APPS); do \
		echo "=== Installing $$app (PLATFORM=$(PLATFORM)) ==="; \
		$(MAKE) install TARGET_APP=$$app; \
	done

uninstall:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make uninstall TARGET_APP=<name>"; exit 1; }
	@if [ "$(PLATFORM)" = "simulator" ]; then \
		xcrun simctl uninstall "$(SIM_UDID)" "$(APP_ID)"; \
	else \
		UDID=$$(python3 "$(PREPARE_SCRIPT)" resolve-device-udid $(if $(DEVICE_UDID),--device-udid "$(DEVICE_UDID)")) && \
		xcrun devicectl device uninstall app --device "$$UDID" "$(APP_ID)"; \
	fi

uninstall-all:
	@set -e; for app in $(ALL_APPS); do \
		echo "=== Uninstalling $$app (PLATFORM=$(PLATFORM)) ==="; \
		$(MAKE) uninstall TARGET_APP=$$app; \
	done

clean:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make clean TARGET_APP=<name>"; exit 1; }
	rm -rf $(BUILD_DIR)

clean-all:
	@set -e; for app in $(ALL_APPS); do \
		echo "=== Cleaning $$app ==="; \
		$(MAKE) clean TARGET_APP=$$app; \
	done
	rm -rf $(DIST_ROOT)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(DIST_DIR):
	mkdir -p $(DIST_DIR)
