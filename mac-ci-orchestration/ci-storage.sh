#!/usr/bin/env bash
# Keep CI's hot small-file caches on the Mac's internal disk and put only
# rarely-read data on the external drive.
#
#   ci-storage.sh           report: where each path lives now, sizes, what --apply would do
#   ci-storage.sh --apply   do it (quit Xcode and the Simulator first)
#
# HOT paths (thousands of small files, touched on every build) must be on the
# internal disk. If one is a symlink into /Volumes, --apply replaces the link
# with an empty folder. The data on the external drive is NOT deleted; the tool
# rebuilds its cache on the next run, and you can delete the old copy yourself.
#
# COLD paths (Xcode archives, device support) are read rarely. --apply copies
# them to the CI volume, checks the copy, deletes the original and leaves a
# symlink behind. The CI volume is an APFS image, so it can hold symlinks inside
# those bundles; the ExFAT drive itself cannot.
#
# Settings: CI_COLD_VOLUME (default /Volumes/ci-work).
set -eu

apply=0
case "${1:-}" in
  --apply) apply=1 ;;
  ''|--report) ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

VOL="${CI_COLD_VOLUME:-/Volumes/ci-work}"
COLD_DEST="$VOL/cold"
X="$HOME/Library/Developer/Xcode"

HOT=(
  "$X/DerivedData"
  "$HOME/Library/Developer/CoreSimulator"
  "$HOME/Library/Caches/Homebrew"
  "$HOME/Library/Caches/pnpm"
  "$HOME/Library/Caches/CocoaPods"
  "$HOME/.npm"
  "$HOME/.gradle/caches"
  "$HOME/.pub-cache"
)
COLD=(
  "$X/Archives"
  "$X/iOS DeviceSupport"
  "$X/watchOS DeviceSupport"
)

kb() { du -sk "$1" 2>/dev/null | awk '{print $1}'; }
human() { awk -v k="${1:-0}" 'BEGIN { if (k>=1048576) printf "%.1f GB", k/1048576; else if (k>=1024) printf "%.0f MB", k/1024; else printf "%d KB", k }'; }

echo "Internal disk:"; df -h "$HOME" | tail -n 1
echo

echo "HOT paths (belong on the internal disk):"
for p in "${HOT[@]}"; do
  if [ -L "$p" ]; then
    target="$(readlink "$p")"
    case "$target" in
      /Volumes/*)
        if [ "$apply" -eq 1 ]; then
          rm "$p"; mkdir -p "$p"
          echo "  moved back: $p (was a link to $target; old data left there)"
        else
          echo "  SLOW: $p -> $target   (--apply replaces the link with a real folder)"
        fi ;;
      *) echo "  ok (link to internal path): $p -> $target" ;;
    esac
  elif [ -d "$p" ]; then
    echo "  ok ($(human "$(kb "$p")")): $p"
  else
    echo "  absent: $p"
  fi
done

# Xcode keeps a custom DerivedData location in its preferences.
if command -v defaults >/dev/null 2>&1; then
  custom="$(defaults read com.apple.dt.Xcode IDECustomDerivedDataLocation 2>/dev/null || true)"
  case "$custom" in
    /Volumes/*)
      if [ "$apply" -eq 1 ]; then
        defaults delete com.apple.dt.Xcode IDECustomDerivedDataLocation
        echo "  Xcode DerivedData preference reset (was $custom)"
      else
        echo "  SLOW: Xcode DerivedData preference points to $custom (--apply resets it)"
      fi ;;
  esac
fi

echo
echo "COLD paths (fine on the CI volume):"
if [ ! -d "$VOL" ]; then
  echo "  CI volume $VOL is not mounted; skipping cold data."
else
  for p in "${COLD[@]}"; do
    if [ -L "$p" ]; then echo "  already moved: $p -> $(readlink "$p")"; continue; fi
    [ -d "$p" ] || { echo "  absent: $p"; continue; }
    size_kb="$(kb "$p")"
    dst="$COLD_DEST/$(basename "$p")"
    if [ "$apply" -eq 0 ]; then
      echo "  would move ($(human "$size_kb")): $p -> $dst"
      continue
    fi
    free_kb="$(df -Pk "$VOL" | awk 'NR==2 {print $4}')"
    if [ "$free_kb" -lt $((size_kb + size_kb / 10)) ]; then
      echo "  SKIPPED (not enough space on $VOL for $(human "$size_kb")): $p"
      continue
    fi
    mkdir -p "$dst"
    cp -a "$p/." "$dst/"
    if diff -rq "$p" "$dst" >/dev/null 2>&1; then
      rm -rf "$p"
      ln -s "$dst" "$p"
      echo "  moved ($(human "$size_kb")): $p -> $dst"
    else
      echo "  copy did not verify; original left in place: $p" >&2
    fi
  done
fi

echo
if [ "$apply" -eq 1 ]; then echo "Internal disk after:"; df -h "$HOME" | tail -n 1; else echo "Report only. Run with --apply to change anything."; fi
