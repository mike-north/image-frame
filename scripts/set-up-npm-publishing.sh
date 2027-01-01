#!/usr/bin/env bash
# For the maintainer, on their own computer. Lets .github/workflows/publish-npm.yml publish the npm
# package image-frame without a token. Safe to run again: it skips what is already done.
# npm drops a new trust that hasn't published within two days, so it offers the first publish too.
set -euo pipefail

PACKAGE=image-frame
REPO=mike-north/image-frame
WORKFLOW=publish-npm.yml
ENVIRONMENT=npm
REGISTRY=https://registry.npmjs.org/

say() { printf '\n==> %s\n' "$*"; }
stop() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }
ask() {
  local answer
  read -r -p "$1 (y/N) " answer
  [[ $answer == [yY] || $answer == [yY][eE][sS] ]]
}

# Away from any project, so that no local .npmrc or package.json has a say.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export npm_config_registry=$REGISTRY

say "Checking this computer"
for tool in node npm gh; do
  command -v "$tool" >/dev/null || stop "$tool is missing."
done
node -e 'const [a, b] = process.argv[1].split(".").map(Number); process.exit(a > 11 || (a === 11 && b >= 15) ? 0 : 1)' \
  "$(npm --version)" || stop "npm 11.15 or later is needed. Run: npm install -g npm@latest"
gh auth status --hostname github.com >/dev/null 2>&1 || stop "gh isn't signed in. Run: gh auth login"
[[ $(gh api "repos/$REPO" --jq .permissions.admin) == true ]] ||
  stop "the GitHub account that gh uses isn't an admin of $REPO."
gh api "repos/$REPO/contents/.github/workflows/$WORKFLOW?ref=main" --silent 2>/dev/null ||
  stop "$WORKFLOW isn't on main yet. Merge its pull request first."

say "Signing in to npm"
npm whoami 2>/dev/null || npm login
account=$(npm whoami)
owners=$(npm owner ls "$PACKAGE")
grep -q "^$account " <<<"$owners" || stop "the npm account $account doesn't own $PACKAGE."

say "GitHub: only main may use the environment \"$ENVIRONMENT\""
# GitHub makes an environment without any limits when a workflow names one that doesn't exist.
limited() {
  [[ $(gh api "repos/$REPO/environments/$ENVIRONMENT" \
    --jq .deployment_branch_policy.custom_branch_policies 2>/dev/null) == true ]]
}
if ! limited; then
  gh api -X PUT "repos/$REPO/environments/$ENVIRONMENT" --silent --input - <<'JSON'
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
fi
branches() {
  gh api "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" \
    --jq '[.branch_policies[] | "\(.type // "branch"):\(.name)"] | join(" ")' 2>/dev/null || true
}
[[ -n $(branches) ]] ||
  gh api -X POST "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" \
    -f name=main -f type=branch --silent
{ limited && [[ $(branches) == branch:main ]]; } ||
  stop "the environment allows something other than main. See https://github.com/$REPO/settings/environments"
echo "Done."

version=$(gh api "repos/$REPO/contents/npm/package.json?ref=main" \
  -H "Accept: application/vnd.github.raw+json" | node -p 'JSON.parse(require("node:fs").readFileSync(0)).version')
on_npm() { [[ -n $(npm view "$PACKAGE@$version" version --prefer-online 2>/dev/null) ]]; }

say "npm: trust $WORKFLOW in $REPO"
echo "If npm asks you to confirm in the browser, tick the box there that skips the question for 5 minutes."
echo "npm trusts this today:"
# First with the terminal attached, because npm can ask for two-factor only then.
npm trust list "$PACKAGE" || stop "npm refused. Run: npm login, and then this again."
npm trust list "$PACKAGE" --json > trusted.json ||
  stop "npm wants two-factor every time. Run this again, confirm in the browser, and tick the box for 5 minutes."
# npm prints one JSON object for each trust, or nothing. Answers "none", the id of ours if it is
# the only one, or "other" and all the ids.
# shellcheck disable=SC2016
find_trust() {
  node -e '
    const text = require("node:fs").readFileSync("trusted.json", "utf8").trim();
    const all = text ? JSON.parse("[" + text.replace(/\}\s*\{/g, "},{") + "]").flat() : [];
    const [repository, file, environment] = process.argv.slice(1);
    const ours = (t) => t.type === "github" && t.repository === repository && t.file === file &&
      t.environment === environment && t.permissions?.includes("createPackage");
    console.log(all.length === 0 ? "none" : all.length === 1 && ours(all[0]) ? all[0].id :
      ["other", ...all.map((t) => t.id)].join(" "));
  ' "$REPO" "$WORKFLOW" "$ENVIRONMENT"
}
trust=$(find_trust)
remove=
if [[ $trust == other* ]]; then
  ask "Remove what npm trusts today, listed above, and trust only $WORKFLOW?" ||
    stop "nothing was changed on npm."
  remove=${trust#other}
elif [[ $trust != none ]] && ! on_npm &&
  ask "Already there. Was it made over two days ago? Then npm has dropped it. Make a fresh one?"; then
  remove=$trust
fi
for id in $remove; do
  npm trust revoke "$PACKAGE" --id "$id"
done
if [[ $trust == none || -n $remove ]]; then
  npm trust github "$PACKAGE" --repository "$REPO" --file "$WORKFLOW" \
    --environment "$ENVIRONMENT" --allow-publish --yes
else
  echo "Already there."
fi

say "npm: refuse tokens, so that this workflow or you with two-factor are the only ways to publish"
npm access set mfa=publish "$PACKAGE"

if on_npm; then
  say "Finished. $PACKAGE $version is already on npm."
  exit 0
fi

say "Everything is set up. Version $version isn't on npm yet."
echo "npm forgets this setup unless the workflow publishes within two days."
if ! ask "Publish $PACKAGE $version now, for everyone to see?"; then
  echo "Nothing was published. To do it later: gh workflow run $WORKFLOW --repo $REPO --ref main"
  exit 0
fi
gh workflow run "$WORKFLOW" --repo "$REPO" --ref main
echo "Started. Follow it at https://github.com/$REPO/actions/workflows/$WORKFLOW"
for _ in $(seq 30); do
  sleep 10
  if on_npm; then
    say "Published: https://www.npmjs.com/package/$PACKAGE/v/$version"
    exit 0
  fi
done
stop "it isn't on npm after 5 minutes. Look at the run at the address above."
