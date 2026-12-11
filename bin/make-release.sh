#!/usr/bin/env bash
# Cuts a release: bumps the version in package.json (and package-lock.json),
# commits it on main, tags it vX.Y.Z and pushes both. The tag starts
# .github/workflows/release.yml, which publishes to npm.
#
#   bin/make-release.sh            # asks for the version, suggesting the next one
#   bin/make-release.sh 1.2.0      # uses this version (still asks to confirm)
#   bin/make-release.sh minor      # or patch / major: bumps that part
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

# Asks origin directly (ls-remote) rather than trusting local refs, which a
# narrowed fetch refspec or a stale local tag can leave wrong.
echo "Checking origin..."
remote_refs=$(git ls-remote origin refs/heads/main 'refs/tags/v*') || die "couldn't reach origin"
remote_sha=$(echo "$remote_refs" | awk '$2 == "refs/heads/main" { print $1 }')
[[ -n "$remote_sha" ]] || die "origin has no main branch"
local_sha=$(git rev-parse HEAD)
if [[ "$local_sha" != "$remote_sha" ]]; then
  git fetch --quiet origin main || true
  if git merge-base --is-ancestor HEAD "$remote_sha" 2>/dev/null; then
    die "main is behind origin/main; run git pull first"
  else
    die "main has commits that aren't on origin/main; push or drop them first"
  fi
fi

# 2. Suggest the next version: package.json's version if it was already bumped
# past the newest release tag, else one past that tag (a prerelease counts up
# its number).
current=$(node -p "require('./package.json').version")

# The higher of two x.y.z[-channel.n] versions (a prerelease is below its
# release). Node rather than sort -V, which gets prereleases backwards.
max_version() {
  node -e '
    const key = (v) => {
      const m = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.(\d+))?$/.exec(v);
      return m ? [+m[1], +m[2], +m[3], m[4] ? 0 : 1, m[4] ?? "", m[5] ? +m[5] : 0] : [-1];
    };
    const cmp = (a, b) => {
      const x = key(a), y = key(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++)
        if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return 0;
    };
    const [a, b] = process.argv.slice(1);
    console.log(cmp(a, b) >= 0 ? a : b);
  ' "$1" "$2"
}
# Version tags (vX.Y.Z[-channel.n]) newest first, same order as max_version.
sort_versions() {
  node -e '
    const key = (v) => {
      const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.(\d+))?$/.exec(v);
      return [+m[1], +m[2], +m[3], m[4] ? 0 : 1, m[4] ?? "", m[5] ? +m[5] : 0];
    };
    const cmp = (a, b) => {
      const x = key(a), y = key(b);
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? 1 : -1;
      return 0;
    };
    console.log(process.argv.slice(1).sort(cmp).join(" "));
  ' "$@"
}
# Release tags on origin, newest first.
tags=$(echo "$remote_refs" | awk '{ print $2 }' | grep -v '\^{}$' | sed 's#^refs/tags/##' |
  grep -E '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$' || true)
sorted_tags=$(sort_versions $tags)
latest_tag=$(echo $sorted_tags | awk '{ print $1 }')

echo ""
echo "package.json version: $current"
echo "Latest release tags on origin:"
n=0
for t in $sorted_tags; do
  ((n++ < 5)) || break
  date=$(git log -1 --format=%cs "refs/tags/$t" 2>/dev/null || echo "not fetched")
  echo "  $t  $date"
done
[[ -n "$latest_tag" ]] || echo "  (none yet)"

newest=$(max_version "$current" "${latest_tag#v}")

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
if [[ "$newest" == "$current" && "v$current" != "$latest_tag" ]] &&
  [[ "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$ ]]; then
  suggested=$current # bumped in package.json already, not tagged yet
else
  suggested=$(next_version "$newest")
fi

# What the release would ship: the commits since the newest tag.
if [[ -n "$latest_tag" ]] && git rev-parse --quiet --verify "refs/tags/$latest_tag" >/dev/null; then
  count=$(git rev-list --count "$latest_tag..HEAD")
  echo ""
  echo "$count commit(s) since $latest_tag:"
  git log -n 15 --format='  %h %s' "$latest_tag..HEAD"
  ((count <= 15)) || echo "  ... and $((count - 15)) more"
  ((count > 0)) || echo "  (nothing new to release)"
fi

# patch / minor / major: bump that part of the newest version, as npm does.
# After a prerelease, that can be the release it leads to: patch after
# 1.2.0-beta.3 is 1.2.0, and so is minor; major is 1.0.0 only from 1.0.0-x.
bump() {
  [[ "$newest" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-.*)?$ ]]
  local major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]} pre=${BASH_REMATCH[4]:-}
  case "$1" in
    patch)
      if [[ -n "$pre" ]]; then echo "$major.$minor.$patch"; else echo "$major.$minor.$((patch + 1))"; fi ;;
    minor)
      if [[ -n "$pre" && "$patch" == 0 ]]; then echo "$major.$minor.0"; else echo "$major.$((minor + 1)).0"; fi ;;
    major)
      if [[ -n "$pre" && "$minor" == 0 && "$patch" == 0 ]]; then echo "$major.0.0"; else echo "$((major + 1)).0.0"; fi ;;
  esac
}

# 3. Pick and confirm the version.
if [[ $# -ge 1 ]]; then
  input=$1
else
  echo ""
  echo "Enter a version, or patch ($(bump patch)), minor ($(bump minor)) or major ($(bump major))."
  read -r -p "New version (default: $suggested): " input
  input=${input:-$suggested}
fi
case "$input" in
  patch | minor | major) input=$(bump "$input") ;;
esac
[[ "$input" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?)$ ]] ||
  die "'$input' isn't a version like 1.2.3 or 1.2.3-beta.1"
version=${BASH_REMATCH[1]}
tag="v$version"

if echo "$remote_refs" | awk '{ print $2 }' | grep -qxF "refs/tags/$tag"; then
  die "tag $tag already exists on origin"
fi
if git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null; then
  die "tag $tag exists locally but not on origin; delete it first (git tag -d $tag)"
fi
if [[ "$version" != "$current" ]] &&
  [[ "$(max_version "$current" "$version")" != "$version" ]]; then
  die "$version is lower than package.json's $current"
fi
if [[ -n "$latest_tag" ]] && [[ "$(max_version "${latest_tag#v}" "$version")" != "$version" ]]; then
  die "$version is lower than the newest release tag, $latest_tag"
fi

dist_tag=latest
[[ "$version" == *-* ]] && dist_tag=next

echo ""
echo "This will:"
if [[ "$version" != "$current" ]]; then
  echo "  - set the version to $version in package.json and package-lock.json, and commit it on main"
else
  echo "  - keep package.json's $version (commit package-lock.json if its version is out of step)"
fi
echo "  - tag that commit $tag"
echo "  - push main and $tag to origin, which publishes $version to npm (dist-tag $dist_tag)"
read -r -p "Continue? (y/n): " confirm
[[ "$confirm" == "y" || "$confirm" == "Y" ]] || {
  echo "Aborted."
  exit 0
}

# 4. Bump, commit, tag, push. --atomic: both refs land, or neither does.
# If anything fails from here on, put main and the tags back as they were.
undo() {
  echo "" >&2
  echo "Release failed; undoing the local commit and tag." >&2
  git tag -d "$tag" >/dev/null 2>&1 || true
  git reset --quiet --hard "$local_sha"
  exit 1
}
trap undo ERR INT TERM

npm version "$version" --no-git-tag-version --allow-same-version >/dev/null
git add package.json package-lock.json
git diff --cached --quiet || git commit --quiet -m "Release $tag"
git tag -a "$tag" -m "Release $tag"
git push --atomic origin main "$tag"
trap - ERR INT TERM

echo ""
echo "Pushed $tag."
url=$(git remote get-url origin)
if [[ "$url" =~ github\.com[:/]([^/]+/[^/]+)$ ]]; then
  repo=${BASH_REMATCH[1]%.git}
  echo "The release workflow publishes it: https://github.com/$repo/actions/workflows/release.yml"
fi
