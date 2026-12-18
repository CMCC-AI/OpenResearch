; MobileSci-Setup.exe: a per-user install of the Windows desktop app
; (MobileSci.exe plus the orx.exe it starts) with a Start menu entry.
;
;   iscc /DAppVersion=<version> /DSourceDir=<dir with both exes> /DOutputDir=<dir> windows\MobileSci.iss
;
; See docs/windows.md.

#ifndef AppVersion
  #error Pass /DAppVersion=<version>
#endif
#ifndef SourceDir
  #error Pass /DSourceDir=<directory holding MobileSci.exe and orx.exe>
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
; Optional bundled payload & account URL defines:
;   /DMetabolomicsDir=<path> /DPythonDir=<path> /DOpenCodeDir=<path> /DDefaultAccountUrl=<url>

; Must match set_taskbar_identity in src/commands/app.rs.
#define AppUserModelID "MobileSci.Desktop"

[Setup]
; Never change: Windows tells installs of the same app apart by this id.
; Keeping this id lets MobileSci-Setup upgrade earlier preview installs in place
; without creating duplicate Apps & Features entries; UsePreviousAppDir=no
; migrates the install directory to {localappdata}\Programs\MobileSci.
AppId={{E9099BE3-5087-4A2A-9296-4DC836929049}
UsePreviousAppDir=no
AppName=MobileSci
AppVersion={#AppVersion}
AppPublisher=MobileSci
; Per-user and writable, so orx.exe can update itself in place without admin.
DefaultDirName={localappdata}\Programs\MobileSci
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=MobileSci-Setup
SetupIconFile=MobileSci.ico
UninstallDisplayIcon={app}\MobileSci.exe
UninstallDisplayName=MobileSci
; The app's single-instance mutex (src/commands/app.rs): replacing files under a
; running app would kill it without its quit path, which stops the agents.
AppMutex=Local\MobileSciApp,Local\OpenResearchApp
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: desktopicon; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceDir}\MobileSci.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\orx.exe"; DestDir: "{app}"; Flags: ignoreversion
#ifdef MetabolomicsDir
Source: "{#MetabolomicsDir}\*"; DestDir: "{app}\metabolomics"; Excludes: "__pycache__,.venv,*.pyc,database\msdial_lib\*.msp"; Flags: ignoreversion recursesubdirs createallsubdirs
#endif
#ifdef PythonDir
Source: "{#PythonDir}\*"; DestDir: "{app}\python"; Flags: ignoreversion recursesubdirs createallsubdirs
#endif
#ifdef OpenCodeDir
Source: "{#OpenCodeDir}\*"; DestDir: "{app}\runtime\opencode"; Flags: ignoreversion recursesubdirs createallsubdirs
#endif

[Registry]
; Register per-user mobilesci:// protocol for same-machine cloud-to-desktop deep links.
Root: HKCU; Subkey: "Software\Classes\mobilesci"; ValueType: string; ValueName: ""; ValueData: "URL:MobileSci Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\mobilesci"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\mobilesci\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\MobileSci.exe,0"
Root: HKCU; Subkey: "Software\Classes\mobilesci\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\MobileSci.exe"" ""%1"""

[Icons]
Name: "{autoprograms}\MobileSci"; Filename: "{app}\MobileSci.exe"; AppUserModelID: "{#AppUserModelID}"
Name: "{autodesktop}\MobileSci"; Filename: "{app}\MobileSci.exe"; AppUserModelID: "{#AppUserModelID}"; Tasks: desktopicon

[Run]
Filename: "{app}\MobileSci.exe"; Description: "{cm:LaunchProgram,MobileSci}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; WebView2's profile, and what orx.exe's self-update leaves beside itself.
Type: filesandordirs; Name: "{app}\orx.exe.WebView2"
Type: files; Name: "{app}\orx.exe.*.old"
Type: filesandordirs; Name: "{app}\.orx-update-*"
Type: files; Name: "{app}\.orx-backend.lock"
Type: files; Name: "{app}\account-url.txt"
#ifdef MetabolomicsDir
Type: filesandordirs; Name: "{app}\metabolomics"
#endif
#ifdef PythonDir
Type: filesandordirs; Name: "{app}\python"
#endif
#ifdef OpenCodeDir
Type: filesandordirs; Name: "{app}\runtime\opencode"
#endif

[Code]
const
  WebView2ClientKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  WebView2Bootstrapper = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703';

function HasWebView2Version(RootKey: Integer; SubKey: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(RootKey, SubKey, 'pv', Version)
    and (Version <> '') and (Version <> '0.0.0.0');
end;

// Microsoft's documented check: a machine-wide or a per-user runtime.
function WebView2Installed: Boolean;
begin
  Result := HasWebView2Version(HKLM, 'SOFTWARE\WOW6432Node\' + WebView2ClientKey)
    or HasWebView2Version(HKCU, 'Software\' + WebView2ClientKey);
end;

procedure ReportMissingWebView2;
begin
  SuppressibleMsgBox('MobileSci needs the Microsoft Edge WebView2 Runtime, which could not be ' +
    'installed. Install it from https://developer.microsoft.com/microsoft-edge/webview2/ ' +
    'and then start MobileSci.', mbError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssPostInstall then
  begin
#ifdef DefaultAccountUrl
    SaveStringToFile(ExpandConstant('{app}\account-url.txt'), '{#DefaultAccountUrl}', False);
#endif
  end;
  if (CurStep <> ssPostInstall) or WebView2Installed then
    Exit;
  // The bootstrapper runs hidden and can take minutes.
  WizardForm.StatusLabel.Caption := 'Installing the Microsoft Edge WebView2 Runtime...';
  try
    DownloadTemporaryFile(WebView2Bootstrapper, 'MicrosoftEdgeWebview2Setup.exe', '', nil);
    if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install', '',
      SW_HIDE, ewWaitUntilTerminated, ResultCode) or not WebView2Installed then
      ReportMissingWebView2;
  except
    ReportMissingWebView2;
  end;
end;

// Without the runtime the app can't open its window, so don't offer to start it.
procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and not WebView2Installed
    and (WizardForm.RunList.Items.Count > 0) then
  begin
    WizardForm.RunList.Checked[0] := False;
    WizardForm.RunList.Visible := False;
  end;
end;
