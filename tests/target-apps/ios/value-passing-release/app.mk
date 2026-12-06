# A Release build with all symbols stripped, as an app in the App Store is built
CONFIGURATION  := Release
BUILD_SETTINGS := DEPLOYMENT_POSTPROCESSING=YES STRIP_INSTALLED_PRODUCT=YES STRIP_STYLE=all COPY_PHASE_STRIP=YES
