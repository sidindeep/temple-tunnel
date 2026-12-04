!define TEMPLE_SERVICE_PREVIEW
!include "${BUILD_RESOURCES_DIR}\installer.nsh"

!macro TempleService action
  StrCpy $2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$2"
    StrCpy $2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  nsExec::ExecToStack /TIMEOUT=70000 '"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\bin\manage-service.ps1" -Action "${action}" -InstallDirectory "$INSTDIR"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "$1"
    MessageBox MB_OK|MB_ICONSTOP "Temple Tunnel Service Preview could not complete service setup or removal. $1" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

!macro customInstall
  !insertmacro TempleService "Install"
!macroend

!macro customUnInstall
  !insertmacro TempleService "Remove"
!macroend
