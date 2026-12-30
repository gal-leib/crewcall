#!/bin/sh
# Claude's headersHelper for the Board app's MCP endpoint (packages/agents' programs/claude.ts): the pane's token, read on
# every connect from the file its settings name.
IFS= read -r token <"${BOARD_MCP_TOKEN_FILE:?no BOARD_MCP_TOKEN_FILE: this pane was not launched with a token}" ||
  [ -n "$token" ] || exit 1
printf '{"Authorization":"Bearer %s"}\n' "$token"
