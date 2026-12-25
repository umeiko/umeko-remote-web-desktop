#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

arch=$(node -p process.arch)
case "$arch" in
  arm64) asset_arch=arm64 ;;
  x64) asset_arch=amd64 ;;
  *) printf 'Unsupported release architecture: %s\n' "$arch" >&2; exit 1 ;;
esac
if [[ $(node -p process.platform) != linux ]]; then
  printf 'The release binary must be built on Linux\n' >&2
  exit 1
fi

output="$PWD/dist"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir -p "$output" "$build/package/licenses"
npx --yes esbuild@0.25.12 remote/connector.js --bundle --platform=node --format=cjs \
  --target=node22 --define:import.meta.url='""' --outfile="$build/connector.cjs"
cat > "$build/sea.json" <<'JSON'
{"main":"connector.cjs","output":"connector.blob","disableExperimentalSEAWarning":true}
JSON
(cd "$build" && node --experimental-sea-config sea.json)
node_bin=$(node -p process.execPath)
agent="$build/package/umeko-remote-agent"
cp "$node_bin" "$agent"
chmod 755 "$agent"
npx --yes postject@1.0.0-alpha.6 "$agent" NODE_SEA_BLOB "$build/connector.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
"$agent" --version | grep -Fx "Umeko Remote Agent $arch"
UMEKO_AGENT_TEST_BINARY="$agent" node --test --test-name-pattern='connector executable' remote/test/remote.test.js

install -m 644 remote/deploy/umeko-remote-agent.service "$build/package/"
install -m 644 remote/deploy/umeko-remote-agent.user.service "$build/package/"
install -m 644 "$(dirname "$node_bin")/../LICENSE" "$build/package/licenses/Node.js.txt"
install -m 644 node_modules/ws/LICENSE "$build/package/licenses/ws.txt"
tar -czf "$output/umeko-remote-agent-linux-$asset_arch.tar.gz" -C "$build/package" .
