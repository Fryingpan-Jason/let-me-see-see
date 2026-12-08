@echo off
rem AgentHub CLI shim: forwards to dist\cli\index.js (adding bin to PATH is approval item B5).
node "%~dp0..\dist\cli\index.js" %*
