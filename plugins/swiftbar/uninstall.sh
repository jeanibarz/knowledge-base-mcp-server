#!/usr/bin/env bash
# Remove the SwiftBar menu-bar plugin. Deliberately does NOT touch the
# launchd service, the auth token, mcp_config.json, or kb.config.yaml —
# uninstall only removes the menubar UI.
set -euo pipefail

ENV_FILE="${KB_MENUBAR_ENV:-$HOME/.config/kb/menubar.env}"

_HAS_PLUGIN_DST="${KB_PLUGIN_DST+x}"
_CALLER_PLUGIN_DST="${KB_PLUGIN_DST-}"
# shellcheck source=/dev/null
[[ -f $ENV_FILE ]] && source "$ENV_FILE"
if [[ -n $_HAS_PLUGIN_DST ]]; then
  PLUGIN_DST="$_CALLER_PLUGIN_DST"
else
  PLUGIN_DST="${KB_PLUGIN_DST:-$HOME/Library/Application Support/SwiftBar/Plugins}"
fi
LABEL="${KB_MCP_LABEL:-ai.knowledge-base.mcp}"
PLIST="${KB_MCP_PLIST:-$HOME/Library/LaunchAgents/${LABEL}.plist}"

# Safety: reject empty, root, relative, '.', '..', or $HOME paths (after
# stripping trailing slashes) and any path inside a repo checkout — an earlier
# version derived PLUGIN_DST from $0 and deleted the repo's own script files.
_NORMALIZED_DST="$PLUGIN_DST"
while [[ "$_NORMALIZED_DST" == */ && "$_NORMALIZED_DST" != "/" ]]; do
  _NORMALIZED_DST="${_NORMALIZED_DST%/}"
done
_NORMALIZED_HOME="${HOME-}"
while [[ "$_NORMALIZED_HOME" == */ && "$_NORMALIZED_HOME" != "/" ]]; do
  _NORMALIZED_HOME="${_NORMALIZED_HOME%/}"
done
if [[ -z "$_NORMALIZED_DST" || "$_NORMALIZED_DST" == "/" || "$_NORMALIZED_DST" != /* ]]; then
  echo "uninstall: refusing — PLUGIN_DST must be a non-root absolute path: $PLUGIN_DST" >&2
  exit 1
fi
case "$_NORMALIZED_DST" in
  */.|*/..|*/./*|*/../*)
    echo "uninstall: refusing — PLUGIN_DST must not contain '.' or '..' segments: $PLUGIN_DST" >&2
    exit 1
    ;;
esac
if [[ -n "$_NORMALIZED_HOME" && "$_NORMALIZED_DST" == "$_NORMALIZED_HOME" ]]; then
  echo "uninstall: refusing — PLUGIN_DST must not be HOME: $PLUGIN_DST" >&2
  exit 1
fi
PLUGIN_DST="$_NORMALIZED_DST"
case "$PLUGIN_DST" in
  */plugins/swiftbar|*/plugins/swiftbar/*|*/.git|*/.git/*|*/workspace|*/workspace/*) echo "uninstall: refusing — PLUGIN_DST looks like a repo path: $PLUGIN_DST" >&2; exit 1 ;;
esac

removed=0
# -L catches the symlink installed by install.sh even if its target moved.
for f in "$PLUGIN_DST/kb-mcp.10s.sh" "$ENV_FILE"; do
  [[ -e $f || -L $f ]] && { rm -f "$f"; removed=1; }
done
# Legacy layouts: helpers copied next to the plugin or under helpers/ —
# anything executable under the plugin dir gets run by SwiftBar.
rm -rf "$PLUGIN_DST/helpers" "$PLUGIN_DST/kb-mcp-rebuild.sh" "$PLUGIN_DST/kb-mcp-uninstall.sh"

if [[ $removed -eq 1 ]]; then
  echo "uninstall: removed kb-mcp plugin files and $(basename "$ENV_FILE")"
else
  echo "uninstall: nothing to remove — plugin files and $(basename "$ENV_FILE") already absent"
fi
echo "uninstall: SwiftBar drops the menu item on its next refresh (~10s)"
echo "uninstall: server untouched — $PLIST is still loaded"
