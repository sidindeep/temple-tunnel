!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ; Only installation and SCM management require elevation; GUI is asInvoker.
    RequestExecutionLevel admin
  !endif
!macroend

!macro customCheckAppRunning
  Push $R0
  Push $R1
  ; Stop the SYSTEM runtime before looking for the GUI image: its Node runtime
  ; uses the same Electron executable and is not a child of the GUI.
  IfFileExists "$INSTDIR\resources\bin\temple-service.exe" 0 temple_service_stopped
  nsExec::ExecToStack /TIMEOUT=40000 '"$INSTDIR\resources\bin\temple-service.exe" --stop'
  Pop $R0
  Pop $R1
  ${If} $R0 != 0
    MessageBox MB_OK|MB_ICONSTOP "Cannot stop Temple Tunnel Service. Installation has stopped before replacing files." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  temple_service_stopped:
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    DetailPrint "Closing ${PRODUCT_NAME}..."
    InitPluginsDir
    ; File otherwise extracts to $OUTDIR, not to the plugin directory.
    File "/oname=$PLUGINSDIR\temple-close-app.ps1" "${BUILD_RESOURCES_DIR}\close-app.ps1"
    ; nsProcess CloseProcess itself forces exit after 3s. Use a helper instead
    ; to give Electron 10s and retain identities of its cores if the parent exits.
    nsExec::ExecToStack /TIMEOUT=20000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\temple-close-app.ps1" -ProcessName "${APP_EXECUTABLE_FILENAME}"'
    Pop $R0
    Pop $R1
    ${If} $R0 == 0
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${Else}
      StrCpy $R0 1
    ${EndIf}
  ${EndIf}

  ; nsProcess returns 603 only when the image is no longer running.
  ${If} $R0 != 603
    ${nsProcess::Unload}
    Pop $R1
    Pop $R0
    MessageBox MB_OK|MB_ICONSTOP "Temple Tunnel could not be closed automatically. Installation has stopped; no application files have been replaced." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${nsProcess::Unload}
  Pop $R1
  Pop $R0
!macroend

!macro customInstall
  nsExec::ExecToStack /TIMEOUT=60000 '"$INSTDIR\resources\bin\temple-service.exe" --install "$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    FileOpen $2 "$INSTDIR\service-install-error.txt" w
    FileWrite $2 "Temple Tunnel service installation failed. Helper exit: $0$\r$\n$1$\r$\n"
    FileClose $2
    DetailPrint "Service helper exit: $0. $1"
    MessageBox MB_OK|MB_ICONSTOP "Temple Tunnel Service installation failed.$\r$\nHelper exit: $0$\r$\n$1$\r$\n$\r$\nDetails: $INSTDIR\service-install-error.txt" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

!macro customUnInstall
  IfFileExists "$INSTDIR\resources\bin\temple-service.exe" 0 temple_service_uninstall_done
  nsExec::ExecToStack /TIMEOUT=40000 '"$INSTDIR\resources\bin\temple-service.exe" --stop'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "Cannot stop Temple Tunnel Service. No application files have been removed."
    Abort
  ${EndIf}
  ${ifNot} ${isUpdated}
    nsExec::ExecToStack '"$INSTDIR\resources\bin\temple-service.exe" --uninstall'
    Pop $0
    Pop $1
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "Cannot unregister Temple Tunnel Service. No application files have been removed."
      Abort
    ${EndIf}
  ${endif}
  temple_service_uninstall_done:
  ${ifNot} ${isUpdated}
    IfFileExists "$INSTDIR\resources\bin\network-guard.exe" 0 temple_guard_done
    nsExec::ExecToStack '"$INSTDIR\resources\bin\network-guard.exe" clear'
    Pop $0
    Pop $1
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "Cannot remove Temple Tunnel network protection. Run this uninstaller as administrator. No application files have been removed."
      Abort
    ${EndIf}
    temple_guard_done:
  ${endif}
!macroend
