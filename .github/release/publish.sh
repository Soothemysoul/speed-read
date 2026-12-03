#!/usr/bin/env bash
set -euo pipefail

# The reserved draft is disposable until the upload finishes. Publishing renames
# it and creates the version tag at the tested SHA in the same API operation.
draft=speed-read-release-staging
notes="$RUNNER_TEMP/release-notes.md"
args=(-f "tag_name=$TAG" -f "target_commitish=$GITHUB_SHA")
if [[ -n "$PREVIOUS" ]]; then args+=(-f "previous_tag_name=$PREVIOUS"); fi
gh api "repos/$GITHUB_REPOSITORY/releases/generate-notes" "${args[@]}" --jq .body > "$notes"

# If a runner died while uploading, rebuild the draft from this run's artifacts.
if gh release view "$draft" --json isDraft --jq .isDraft > "$RUNNER_TEMP/draft-status"; then
  [[ "$(cat "$RUNNER_TEMP/draft-status")" == true ]]
  gh release delete "$draft" --yes
fi
gh release create "$draft" --draft --target "$GITHUB_SHA" --title "$TAG" --notes-file "$notes"
archive="speed-read-${TAG#v}.tgz"
cp "$archive" speed-read.tgz
assets=("$archive" speed-read.tgz docs/media/demo-en.mp4 docs/media/demo-ru.mp4)
gh release upload "$draft" "${assets[@]}"
gh release edit "$draft" --tag "$TAG" --target "$GITHUB_SHA" --draft=false --latest
