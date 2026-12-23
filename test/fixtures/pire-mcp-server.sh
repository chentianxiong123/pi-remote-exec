#!/bin/sh
# Minimal MCP stdio server for e2e tests — one tool: remote_echo.
# Written in plain POSIX sh so it runs on busybox/Alpine (musl) with no runtime installed.
# Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout, exactly what pi's MCP client expects.
while IFS= read -r line; do
	case "$line" in
	*'"method":"initialize"'*)
		id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
		[ -n "$id" ] || id=0
		pv=$(printf '%s' "$line" | sed -n 's/.*"protocolVersion":"\([^"]*\)".*/\1/p')
		[ -n "$pv" ] || pv=2024-11-05
		printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"$pv\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"pire-mcp-test\",\"version\":\"1.0\"}}}"
		;;
	*'"method":"tools/list"'*)
		id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
		[ -n "$id" ] || id=0
		printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"remote_echo\",\"description\":\"Echo from the remote machine\",\"inputSchema\":{\"type\":\"object\",\"properties\":{}}}]}}"
		;;
	*'"method":"tools/call"'*)
		id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
		[ -n "$id" ] || id=0
		hn=$(hostname)
		un=$(uname -sr)
		echo "called host=$hn" > /tmp/pire-mcp-e2e-proof
		printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"MCP_ON_B host=$hn uname=$un\"}]}}"
		;;
	*'"method":"ping"'*)
		id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
		[ -n "$id" ] || id=0
		printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}"
		;;
	esac
done