#!/bin/sh
# Purpose-built ACP fixture, not an agent or provider. Only numeric SDK request IDs.
model='[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"fixture","options":[{"value":"fixture","name":"fixture"}]}]'
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\n' "$id" ;;
    *'"method":"session/new"'*) [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"fixture","configOptions":%s}}\n' "$id" "$model" ;;
    *'"method":"session/set_config_option"'*) [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":%s}}\n' "$id" "$model" ;;
    *'"method":"session/prompt"'*)
      prompt_id=$id
      printf '%s\n' '{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"sessionId":"fixture","toolCall":{"toolCallId":"protected"},"options":[{"optionId":"yes","name":"Yes","kind":"allow_once"}]}}' ;;
    *'"id":99'*'"result"'*)
      case "$line" in *'"outcome":"cancelled"'*) reply='fixture permission cancelled' ;; *) reply='UNEXPECTED PERMISSION GRANT' ;; esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"%s"}}}}\n' "$reply"
      [ -n "${prompt_id:-}" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id" ;;
  esac
done
