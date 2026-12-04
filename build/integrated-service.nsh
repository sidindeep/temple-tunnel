!define TEMPLE_INTEGRATED_SERVICE
!include "${BUILD_RESOURCES_DIR}\installer.nsh"

!define TEMPLE_RUNTIME "$PROGRAMFILES64\Temple Tunnel Service Runtime"
!define TEMPLE_PAYLOAD "${TEMPLE_RUNTIME}\resources\service"
!define TEMPLE_SOURCE "${BUILD_RESOURCES_DIR}\.."

!macro TempleRunIntegratedService action helper
  StrCpy $2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$2"
    StrCpy $2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  nsExec::ExecToStack /TIMEOUT=70000 '"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${helper}" -Action "${action}" -Integrated -InstallDirectory "${TEMPLE_RUNTIME}"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "$1"
  ${EndIf}
!macroend

!macro customInstall
  IfSilent temple_integrated_silent
  ${If} ${FileExists} "${TEMPLE_RUNTIME}\service-enabled"
    MessageBox MB_YESNO|MB_ICONQUESTION "Keep the Windows Service beta enabled for Temple Tunnel? Choose No to use the standard VPN mode." IDYES temple_integrated_enable IDNO temple_integrated_disable
  ${Else}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Enable the Windows Service beta? You can close the app window while the VPN stays connected. Disconnect Temple Tunnel and turn off its Kill Switch before enabling the service." IDYES temple_integrated_enable IDNO temple_integrated_done
  ${EndIf}

  temple_integrated_silent:
    IfFileExists "${TEMPLE_RUNTIME}\service-enabled" temple_integrated_enable temple_integrated_done

  temple_integrated_disable:
    !insertmacro TempleRunIntegratedService "Remove" "${TEMPLE_RUNTIME}\manage-service.ps1"
    Goto temple_integrated_result

  temple_integrated_enable:
    InitPluginsDir
    File "/oname=$PLUGINSDIR\manage-service.ps1" "${BUILD_RESOURCES_DIR}\manage-service.ps1"
    File "/oname=$PLUGINSDIR\integrated-service-install.json" "${BUILD_RESOURCES_DIR}\integrated-service-install.json"
    !insertmacro TempleRunIntegratedService "Prepare" "$PLUGINSDIR\manage-service.ps1"
    ${If} $0 != 0
      Goto temple_integrated_result
    ${EndIf}
    SetOutPath "${TEMPLE_RUNTIME}"
    File "${BUILD_RESOURCES_DIR}\manage-service.ps1"
    File "${BUILD_RESOURCES_DIR}\integrated-service-install.json"
    SetOutPath "${TEMPLE_PAYLOAD}"
    File "${TEMPLE_SOURCE}\artifacts\windows-service\TempleTunnelService.exe"
    File "${TEMPLE_SOURCE}\artifacts\windows-service\node.exe"
    File "${TEMPLE_SOURCE}\artifacts\windows-service\worker\package.json"
    File /r /x renderer "${TEMPLE_SOURCE}\artifacts\windows-service\worker\src"
    SetOutPath "${TEMPLE_PAYLOAD}\bin"
    File "${TEMPLE_SOURCE}\artifacts\windows-service\network-guard.exe"
    File "${TEMPLE_SOURCE}\vendor\core-host\core-host.exe"
    File /r "${TEMPLE_SOURCE}\vendor\sing-box\*"
    SetOutPath "${TEMPLE_PAYLOAD}\bin\xray"
    File "${TEMPLE_SOURCE}\vendor\xray\xray.exe"
    SetOutPath "$INSTDIR"
    !insertmacro TempleRunIntegratedService "Install" "${TEMPLE_RUNTIME}\manage-service.ps1"

  temple_integrated_result:
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Temple Tunnel was updated, but the Windows Service mode could not be changed. $1" /SD IDOK
    ${EndIf}
  temple_integrated_done:
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ${If} ${FileExists} "${TEMPLE_RUNTIME}\service-enabled"
      !insertmacro TempleRunIntegratedService "Remove" "${TEMPLE_RUNTIME}\manage-service.ps1"
      ${If} $0 != 0
        MessageBox MB_OK|MB_ICONSTOP "Temple Tunnel could not remove its Windows Service. $1" /SD IDOK
        SetErrorLevel 1
        Abort
      ${EndIf}
    ${Else}
      !insertmacro TempleClearOrdinaryProtection
    ${EndIf}
  ${EndIf}
!macroend
