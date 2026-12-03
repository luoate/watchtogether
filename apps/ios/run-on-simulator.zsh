#!/bin/zsh
set -euo pipefail

if (( $# > 1 )) || [[ ${1:-} == --help ]]; then
    print '用法: run-on-simulator.zsh [模拟器 UDID]'
    print '默认使用已启动的模拟器'
    exit $(( $# > 1 ))
fi

project_dir=${0:A:h}
device_id=${1:-booted}
build_dir="$project_dir/build"
bundle_id=local.watchtogether.ios

xcrun simctl bootstatus "$device_id" -b
xcodebuild -quiet \
    -project "$project_dir/WatchTogether.xcodeproj" \
    -target WatchTogether -configuration Debug -sdk iphonesimulator \
    SYMROOT="$build_dir/Products" OBJROOT="$build_dir/Intermediates.noindex" build
xcrun simctl install "$device_id" "$build_dir/Products/Debug-iphonesimulator/WatchTogether.app"
xcrun simctl launch --terminate-running-process "$device_id" "$bundle_id"
