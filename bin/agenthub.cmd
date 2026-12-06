@echo off
rem AgentHub 命令行薄包装：转调编译后的 dist\cli\index.js（不改系统 PATH；加入 PATH 属批准项 B5）。
node "%~dp0..\dist\cli\index.js" %*
