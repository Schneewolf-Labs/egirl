@echo off
rem Windows cannot run the .ts fixture directly; the antigravity backend starts this instead.
bun "%~dp0antigravity-fake-agent.ts" %*
