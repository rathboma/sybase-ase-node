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
# versionsort.suffix=-: a prerelease (1.0.0-beta.2) sorts before its release.
tags() { git -c versionsort.suffix=- tag --list 'v*' --sort=-v:refname; }
latest_tag=$(tags | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$' | sed -n 1p || true)

echo ""
echo "package.json version: $current"
echo "Latest release tags:"
tags | sed -n 1,5p | while read -r t; do
  echo "  $t  $(git log -1 --format=%cs "$t")"
done
[[ -n "$latest_tag" ]] || echo "  (none yet)"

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
suggested=$(next_version "$newest")

# What the release would ship: the commits since the newest tag.
if [[ -n "$latest_tag" ]]; then
  count=$(git rev-list --count "$latest_tag..HEAD")
  echo ""
  echo "$count commit(s) since $latest_tag:"
  git log -n 15 --format='  %h %s' "$latest_tag..HEAD"
  ((count <= 15)) || echo "  ... and $((count - 15)) more"
  ((count > 0)) || echo "  (nothing new to release)"
fi

# patch / minor / major: bump that part of the newest stable version.
bump() {
  [[ "$newest" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]]
  local major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
  case "$1" in
    patch) echo "$major.$minor.$((patch + 1))" ;;
    minor) echo "$major.$((minor + 1)).0" ;;
    major) echo "$((major + 1)).0.0" ;;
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

if git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null ||
  [[ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]]; then
  die "tag $tag already exists"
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
