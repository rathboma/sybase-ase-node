#!/usr/bin/env bash
# Cuts a release: bumps the version in package.json (and package-lock.json),
# commits it on main, tags it vX.Y.Z and pushes both. The tag starts
# .github/workflows/release.yml, which publishes to npm.
#
#   bin/make-release.sh            # asks for the version, suggesting the next one
#   bin/make-release.sh 1.2.0      # uses this version (still asks to confirm)
#
# Run the tests first: the release workflow doesn't. Versions are x.y.z or
# x.y.z-channel.n (e.g. 1.0.0-beta.1); a prerelease publishes to npm's `next`.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

die() {
  echo "Error: $*" >&2
  exit 1
}

# 1. On an up-to-date main with nothing uncommitted.
branch=$(git rev-parse --abbrev-ref HEAD)
[[ "$branch" == "main" ]] || die "you're on '$branch'; releases are cut from main (git checkout main)"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || die "uncommitted changes; commit or stash them first"

echo "Fetching origin..."
git fetch --quiet --tags origin main
local_sha=$(git rev-parse HEAD)
remote_sha=$(git rev-parse origin/main)
if [[ "$local_sha" != "$remote_sha" ]]; then
  if git merge-base --is-ancestor HEAD origin/main; then
    die "main is behind origin/main; run git pull first"
  else
    die "main has commits that aren't on origin/main; push or drop them first"
  fi
fi

# 2. Suggest the next version: one past the newest of package.json's version
# and the release tags (prereleases count up their number).
current=$(node -p "require('./package.json').version")
latest_tag=$(git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$' | head -n 1 || true)

echo ""
echo "package.json version: $current"
echo "Latest release tags:"
git tag --list 'v*' --sort=-v:refname | head -n 5 | sed 's/^/  /'
[[ -n "$latest_tag" ]] || echo "  (none yet)"

newest=$(printf '%s\n%s\n' "$current" "${latest_tag#v}" | grep . | sort -V | tail -n 1)

next_version() {
  if [[ "$1" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-([a-z]+)\.([0-9]+))?$ ]]; then
    local major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
    local channel=${BASH_REMATCH[5]:-} n=${BASH_REMATCH[6]:-}
    if [[ -n "$channel" ]]; then
      echo "$major.$minor.$patch-$channel.$((n + 1))"
    elif [[ "$1" == "0.0.0" ]]; then
      echo "0.1.0"
    else
      echo "$major.$minor.$((patch + 1))"
    fi
  else
    echo "0.1.0"
  fi
}
suggested=$(next_version "$newest")

# 3. Pick and confirm the version.
if [[ $# -ge 1 ]]; then
  input=$1
else
  echo ""
  read -r -p "New version (default: $suggested): " input
  input=${input:-$suggested}
fi
[[ "$input" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?)$ ]] ||
  die "'$input' isn't a version like 1.2.3 or 1.2.3-beta.1"
version=${BASH_REMATCH[1]}
tag="v$version"

if git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null ||
  [[ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]]; then
  die "tag $tag already exists"
fi
if [[ "$version" != "$current" ]] &&
  [[ "$(printf '%s\n%s\n' "$current" "$version" | sort -V | tail -n 1)" != "$version" ]]; then
  die "$version is lower than package.json's $current"
fi

dist_tag=latest
[[ "$version" == *-* ]] && dist_tag=next

echo ""
echo "This will:"
if [[ "$version" != "$current" ]]; then
  echo "  - set the version to $version in package.json and package-lock.json, and commit it on main"
fi
echo "  - tag that commit $tag"
echo "  - push main and $tag to origin, which publishes $version to npm (dist-tag $dist_tag)"
read -r -p "Continue? (y/n): " confirm
[[ "$confirm" == "y" || "$confirm" == "Y" ]] || {
  echo "Aborted."
  exit 0
}

# 4. Bump, commit, tag, push. --atomic: both refs land, or neither does.
if [[ "$version" != "$current" ]]; then
  npm version "$version" --no-git-tag-version >/dev/null
  git add package.json package-lock.json
  git commit --quiet -m "Release $tag"
fi
git tag -a "$tag" -m "Release $tag"
git push --atomic origin main "$tag"

repo=$(git remote get-url origin | sed -E 's#(git@github\.com:|https://github\.com/)##; s#\.git$##')
echo ""
echo "Pushed $tag. The release workflow publishes it:"
echo "  https://github.com/$repo/actions/workflows/release.yml"
