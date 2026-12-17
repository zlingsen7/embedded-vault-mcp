; Embedded Vault Lite Windows Installer (Inno Setup 6)
#ifndef AppVersion
  #define AppVersion "0.3.4"
#endif
#ifndef SourceDir
  #define SourceDir "..\release\Embedded-Vault-lite-win-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\release"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "Embedded-Vault-0.3.4-lite-win-x64-Setup"
#endif

[Setup]
AppId={{A7E4B9D1-8F3C-4B2A-9D6E-2C5F1A8E3B7D}
AppName=Embedded Vault
AppVersion={#AppVersion}
AppVerName=Embedded Vault {#AppVersion}
AppPublisher=Embedded Vault
AppPublisherURL=https://github.com/zlingsen7/embedded-vault-mcp
DefaultDirName={localappdata}\Programs\Embedded Vault
DefaultGroupName=Embedded Vault
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\Embedded Vault.exe
UninstallDisplayName=Embedded Vault
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UsedUserAreasWarning=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式 (Create a desktop shortcut)"; GroupDescription: "快捷方式 (Shortcuts):"

[Dirs]
Name: "{app}\inbox"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Embedded Vault"; Filename: "{app}\Embedded Vault.exe"
Name: "{group}\打开收件箱 (Inbox)"; Filename: "{app}\inbox"
Name: "{group}\卸载 Embedded Vault"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Embedded Vault"; Filename: "{app}\Embedded Vault.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Embedded Vault.exe"; Description: "立即启动 Embedded Vault (Launch Embedded Vault)"; Flags: nowait postinstall skipifsilent
Filename: "{app}\Embedded Vault.exe"; Flags: nowait skipifnotsilent; Check: ShouldRelaunchAfterSilentUpdate

[Code]
const
  AppRunningMutexName = 'Local\EmbeddedVaultAppRunning';

function ShouldRelaunchAfterSilentUpdate(): Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:relaunch|0}') = '1');
end;

function InitializeSetup(): Boolean;
var
  WaitedMs: Integer;
begin
  Result := True;
  if WizardSilent then
  begin
    WaitedMs := 0;
    while CheckForMutexes(AppRunningMutexName) and (WaitedMs < 10000) do
    begin
      Sleep(150);
      WaitedMs := WaitedMs + 150;
    end;
    if WaitedMs > 0 then
      Sleep(300);
  end;
end;
