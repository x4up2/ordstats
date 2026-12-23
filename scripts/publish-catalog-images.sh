#!/bin/zsh

set -u
set -o pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export GIT_TERMINAL_PROMPT=0

SCRIPT_DIR="${0:A:h}"
PROJECT_DIR="${SCRIPT_DIR:h}"

NPM_BIN="/opt/homebrew/bin/npm"
GIT_BIN="/usr/bin/git"

cd "$PROJECT_DIR" || exit 1

echo
echo "Downloading missing collection images…"

"$NPM_BIN" run catalog:images -- --download-only
download_exit_code=$?

if [ "$download_exit_code" -eq 2 ]; then
  echo "WARNING: some images are missing or failed; publishing available images."
elif [ "$download_exit_code" -ne 0 ]; then
  echo "ERROR: collection image download failed."
  exit "$download_exit_code"
fi

new_images=()

while IFS= read -r image_path; do
  [ -n "$image_path" ] || continue

  extension="${image_path##*.}"

  case "$extension" in
    webp|png|jpg|jpeg|gif|avif|svg)
      new_images+=("$image_path")
      ;;
    *)
      echo \
        "Ignoring unsupported untracked file: " \
        "$image_path"
      ;;
  esac
done < <(
  "$GIT_BIN" ls-files \
    --others \
    --exclude-standard \
    -- public/collection-images
)

# Even tracked files can be missing on the production deployment.
# Reconcile Supabase with the catalogue after every download pass.
publish_verified_images() {
  local publish_code
  "$NPM_BIN" run catalog:images -- --publish-local --recover-deploy
  publish_code=$?
  if [ "$publish_code" -ne 0 ]; then
    echo "WARNING: image publication incomplete (exit $publish_code)."
    return "$publish_code"
  fi
  return "$download_exit_code"
}

if [ "${#new_images[@]}" -eq 0 ]; then
  echo "No new files to commit. Checking for unpublished images…"
  publish_verified_images
  exit $?
fi

echo
echo "New collection images:"
printf '  %s\n' "${new_images[@]}"

if ! "$GIT_BIN" diff --cached --quiet --; then
  echo
  echo \
    "ERROR: Git already contains staged changes. " \
    "Automatic image publication was cancelled."
  exit 1
fi

branch="$("$GIT_BIN" branch --show-current)"

if [ "$branch" != "main" ]; then
  echo
  echo \
    "ERROR: current Git branch is '$branch', " \
    "not 'main'."
  exit 1
fi

echo
echo "Checking synchronization with origin/main…"

if ! "$GIT_BIN" fetch --quiet origin main; then
  echo "ERROR: unable to contact GitHub."
  exit 1
fi

counts="$(
  "$GIT_BIN" rev-list \
    --left-right \
    --count \
    origin/main...HEAD
)"

read -r behind ahead <<< "$counts"

if [ "$behind" != "0" ] || [ "$ahead" != "0" ]; then
  echo
  echo \
    "ERROR: local main is not aligned with " \
    "origin/main."
  echo "Behind: $behind"
  echo "Ahead:  $ahead"
  echo \
    "The new image files remain local and " \
    "uncommitted."
  exit 1
fi

echo
echo "Creating an image-only commit…"

if ! "$GIT_BIN" add -- "${new_images[@]}"; then
  echo "ERROR: unable to stage new image files."
  exit 1
fi

if ! "$GIT_BIN" commit \
  -m "Add images for newly ranked collections"
then
  "$GIT_BIN" reset -- "${new_images[@]}" \
    >/dev/null 2>&1 || true

  echo "ERROR: unable to create the image commit."
  exit 1
fi

commit_hash="$("$GIT_BIN" rev-parse --short HEAD)"

echo
echo "Pushing commit $commit_hash to origin/main…"

if ! "$GIT_BIN" push origin main; then
  echo
  echo \
    "ERROR: Git push failed. Restoring the " \
    "pre-commit state so the next run can retry."

  "$GIT_BIN" reset --mixed HEAD~1
  exit 1
fi

publish_verified_images
exit $?
