; The adb server outlives the app and locks adb.exe, which the installer is about to replace.
; A server started from another adb.exe does not lock this file and is left alone.
!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\adb.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\adb.exe" a
    ${If} ${Errors}
      nsExec::Exec '"$INSTDIR\adb.exe" kill-server'
      Pop $0
      Sleep 500
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend
