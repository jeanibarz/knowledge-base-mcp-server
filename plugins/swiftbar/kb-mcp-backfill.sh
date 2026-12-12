#!/usr/bin/env bash
# kb-mcp-backfill.sh — run `kb reindex --with-context` (the contextual-
# preface backfill) in a Terminal window. Invoked from the SwiftBar
# "Context backfill" menu action; also usable directly from a shell.
#
# Resume semantics: files with complete sidecars are served from the
# preface cache, so re-running is cheap — only pending / failed chunks
# call the LLM.
#
# `--force` is deliberate: this is an explicit user action, so the
# 06:00-10:30 UTC cron-window and runtime-budget guards (which protect
# unattended invocations) do not apply.
ENV_FILE="${KB_MENUBAR_ENV:-$HOME/.config/kb/menubar.env}"
# shellcheck source=/dev/null
[[ -f $ENV_FILE ]] && source "$ENV_FILE"

REPO="${KB_MCP_REPO:-$HOME/workspace/knowledge-base-mcp-server}"
NODE="${KB_MCP_NODE:-node}"
PLIST="${KB_MCP_PLIST:-$HOME/Library/LaunchAgents/${KB_MCP_LABEL:-ai.knowledge-base.mcp}.plist}"

# The CLI resolves its index dir from env; mirror the launchd service's
# config (resolved into menubar.env by install.sh) so the run covers
# the same corpus the running server sees.
[[ -n ${KB_KB_ROOT:-} ]] && export KNOWLEDGE_BASES_ROOT_DIR="$KB_KB_ROOT"
[[ -n ${KB_FAISS_INDEX_PATH:-} ]] && export FAISS_INDEX_PATH="$KB_FAISS_INDEX_PATH"

# Embedding + contextual-preface config lives in the launchd plist — export
# the provider/model/credential vars set there so the CLI run uses the same
# provider, model, budget, and API keys as the server. Single source of truth.
# The launchd service gets them from the plist; a Terminal started by SwiftBar
# does not, so without this the run falls back to defaults and 401s.
#
# Keys are discovered from the plist and filtered by prefix, so a newly added
# KB_*/provider var needs no edit here. Server plumbing (MCP_*, PATH, HOME,
# FAISS_INDEX_PATH, ...) is deliberately not exported. Values go straight from
# PlistBuddy into the environment — never echoed, never traced.
if [[ -f $PLIST ]]; then
  PB=/usr/libexec/PlistBuddy
  plist_keys="$("$PB" -c "Print :EnvironmentVariables" "$PLIST" 2>/dev/null \
    | sed -n 's/^[[:space:]]*\([A-Za-z0-9_]*\) = .*/\1/p')"
  for key in $plist_keys; do
    case $key in
      EMBEDDING_*|OLLAMA_*|OPENAI_*|OPENROUTER_*|HUGGINGFACE_*|HF_*|KB_*) ;;
      *) continue ;;
    esac
    if v="$("$PB" -c "Print :EnvironmentVariables:${key}" "$PLIST" 2>/dev/null)"; then
      export "$key=$v"
    fi
  done
  unset plist_keys v
fi

# Same truthy set as the CLI's isContextualRetrievalEnabled
# (src/config/contextual-preface.ts): trim + lowercase, then
# on|true|1|yes — a plist written with =true must not read as disabled.
case "$(printf '%s' "${KB_CONTEXTUAL_RETRIEVAL:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" in
  on|true|1|yes) ;;
  *)
    echo "KB_CONTEXTUAL_RETRIEVAL is not enabled in $PLIST —"
    echo "contextual prefaces are disabled; there is nothing to backfill."
    echo "(Set it to on/true/1/yes in the plist, restart the service, then re-run.)"
    echo
    read -r -n 1 -p "press any key to close…" || true
    exit 1
    ;;
esac

"$NODE" "$REPO/build/cli.js" reindex --with-context --force
echo
read -r -n 1 -p "press any key to close…" || true
