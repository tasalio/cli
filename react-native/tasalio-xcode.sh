#!/bin/sh
# Xcode's "Bundle React Native code and images" phase: runs React Native's own script (its path is
# the first argument), then uploads the release bundle's source map to Tasalio. An upload problem
# never fails the build; the bundle step's own result is what this script exits with.
RN_XCODE="$1"
[ -n "$RN_XCODE" ] || RN_XCODE="$("${NODE_BINARY:-node}" --print "require('path').dirname(require.resolve('react-native/package.json')) + '/scripts/react-native-xcode.sh'")"
export SOURCEMAP_FILE="${SOURCEMAP_FILE:-$DERIVED_FILE_DIR/main.jsbundle.map}"

/bin/sh "$RN_XCODE" || exit $?

case "$CONFIGURATION" in *Debug*) exit 0 ;; esac
[ "$TASALIO_DISABLE" = "1" ] && exit 0
RELEASE="${TASALIO_RELEASE:-${EXPO_PUBLIC_TASALIO_RELEASE:-$MARKETING_VERSION+$CURRENT_PROJECT_VERSION}}"
if [ "$RELEASE" = "+" ] || [ ! -f "$SOURCEMAP_FILE" ]; then
  echo "warning: [tasalio] no release (MARKETING_VERSION, CURRENT_PROJECT_VERSION) or no source map at $SOURCEMAP_FILE; nothing uploaded"
  exit 0
fi

"${NODE_BINARY:-node}" "$(dirname "$0")/../dist/bin.js" sourcemaps upload \
  --bundle "$CONFIGURATION_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/main.jsbundle" \
  --bundle-sourcemap "$SOURCEMAP_FILE" --release "$RELEASE" --soft
exit 0
