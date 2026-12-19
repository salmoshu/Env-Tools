; Env-Tools Windows 安装器（NSIS，静默安装兼容：/S）
; 用法：makensis /DAPP_DIR=<打包输出目录> /DSETUP_OUT=<输出exe> /DVERSION=<版本> installer.nsi
; 用户级安装（LOCALAPPDATA，无需管理员），带开始菜单/桌面快捷方式与卸载器。

Unicode true
ManifestDPIAware true

!define APPNAME "Env-Tools"
!define BACKEND_EXE "env-tools-api.exe"
!define BACKEND_REL "resources\app\backend-rs\target\release\env-tools-api.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPNAME}"
!define REGKEY "Software\${APPNAME}"

Name "${APPNAME}"
OutFile "${SETUP_OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APPNAME}"
InstallDirRegKey HKCU "${REGKEY}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails nevershow
ShowUnInstDetails nevershow

Icon "${ICON}"
UninstallIcon "${ICON}"

; 进程守卫：探测 $INSTDIR 下 Env-Tools.exe 与 env-tools-api.exe 的文件锁。
; 返回 $R9 = 1 表示仍被锁定，0 表示可写。安装器与卸载器各插入一份（un. 前缀）。
!macro PROBE_LOCKS un
Function ${un}ProbeLocks
  StrCpy $R9 0
  IfFileExists "$INSTDIR\${APPNAME}.exe" 0 ${un}probe_backend
  ClearErrors
  FileOpen $R1 "$INSTDIR\${APPNAME}.exe" a
  IfErrors ${un}probe_locked
  FileClose $R1
${un}probe_backend:
  IfFileExists "$INSTDIR\${BACKEND_REL}" 0 ${un}probe_done
  ClearErrors
  FileOpen $R1 "$INSTDIR\${BACKEND_REL}" a
  IfErrors ${un}probe_locked
  FileClose $R1
  Goto ${un}probe_done
${un}probe_locked:
  StrCpy $R9 1
${un}probe_done:
FunctionEnd
!macroend

!insertmacro PROBE_LOCKS ""
!insertmacro PROBE_LOCKS "un."
Var Previous
Var ClearHistory

; 等待自动更新发起者主动退出。超时不按镜像名强制结束另一套安装。
!macro WAIT_FOR_EXIT prefix
Function ${prefix}WaitForExit
  StrCpy $R0 0
wait_again:
  Call ${prefix}ProbeLocks
  IntCmp $R9 0 unlocked
  Sleep 1000
  IntOp $R0 $R0 + 1
  IntCmp $R0 25 timed_out wait_again timed_out
timed_out:
  IfSilent cancel
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先退出当前目录的 Env-Tools 和后台数据引擎，再重试。" IDRETRY wait_again
cancel:
  SetErrorLevel 2
  Abort
unlocked:
FunctionEnd
!macroend
!insertmacro WAIT_FOR_EXIT ""
!insertmacro WAIT_FOR_EXIT "un."

Function .onInit
  ReadRegStr $Previous HKCU "${REGKEY}" "InstallDir"
  StrCmp $INSTDIR "$LOCALAPPDATA\${APPNAME}" 0 +2
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APPNAME}"
  StrCmp $Previous "$LOCALAPPDATA\${APPNAME}" 0 check_new
  Push $INSTDIR
  StrCpy $INSTDIR $Previous
  Call WaitForExit
  Pop $INSTDIR
check_new:
  Call WaitForExit
FunctionEnd

Function un.onInit
  Call un.WaitForExit
  StrCpy $ClearHistory ""
  IfSilent keep_data
  MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "同时清除本机磁盘用量历史和清理记录？$\r$\n默认保留这些记录。账号、会话、额度和其他设置会保留。" IDNO keep_data
  StrCpy $ClearHistory "-ClearHistory"
keep_data:
FunctionEnd

!macro CHECK_RESULT
  Pop $0
  Pop $1
  StrCmp $0 "0" +5
  DetailPrint "Env-Tools ($0) $1"
  MessageBox MB_OK|MB_ICONSTOP "Env-Tools ($0)$\r$\n$1" /SD IDOK
  SetErrorLevel 1
  Abort
!macroend

Section "Install"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=install-files.ps1 "${__FILEDIR__}\install-files.ps1"
  SetOutPath "$PLUGINSDIR\payload"
  File /r "${APP_DIR}\*.*"
  WriteUninstaller "$PLUGINSDIR\payload\Uninstall.exe"
  SetOutPath "$PLUGINSDIR"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-files.ps1" -Action Install -Source "$PLUGINSDIR\payload" -Destination "$INSTDIR" -Previous "$Previous"'
  !insertmacro CHECK_RESULT
  SetOutPath "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Env-Tools"

  CreateDirectory "$SMPROGRAMS\${APPNAME}"
  CreateShortcut "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk" "$INSTDIR\${APPNAME}.exe"
  CreateShortcut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${APPNAME}.exe"
  Exec '"$INSTDIR\${APPNAME}.exe"'
SectionEnd

Section "Uninstall"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=install-files.ps1 "${__FILEDIR__}\install-files.ps1"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-files.ps1" -Action Uninstall -Destination "$INSTDIR" $ClearHistory'
  !insertmacro CHECK_RESULT
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk"
  RMDir "$SMPROGRAMS\${APPNAME}"
  Delete "$DESKTOP\${APPNAME}.lnk"
  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "${REGKEY}"
SectionEnd
