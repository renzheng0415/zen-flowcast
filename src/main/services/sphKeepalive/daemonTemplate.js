import path from 'node:path';

const xml = (value) => value.replace(/[<>&"']/g, (character) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[character]));
const powerShell = (value) => `'${value.replace(/'/g, "''")}'`;

export function daemonTemplates(platform, executable) {
  if (!path.isAbsolute(executable) || /[\r\n\u0000]/.test(executable)) throw new Error('无效的应用路径');
  if (platform === 'darwin') {
    const args = [executable, 'cli', 'keepalive', 'check', '--json'];
    return { 'com.zenflowcast.keepalive.plist': `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.zenflowcast.keepalive</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>StartInterval</key><integer>1500</integer>
</dict></plist>\n` };
  }
  if (platform === 'win32') {
    return { 'register-zen-keepalive.ps1': `$action = New-ScheduledTaskAction -Execute ${powerShell(executable)} -Argument 'cli keepalive check --json'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 25) -RepetitionDuration (New-TimeSpan -Days 365)
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
Register-ScheduledTask -TaskName 'Zen FlowCast Session Check' -Action $action -Trigger $trigger -Principal $principal\n` };
  }
  const systemdPath = executable.replace(/[%$]/g, '$&$&');
  return {
    'zen-keepalive.service': `[Unit]\nDescription=Zen FlowCast session check\n\n[Service]\nType=oneshot\nExecStart=${JSON.stringify(systemdPath)} cli keepalive check --json\n`,
    'zen-keepalive.timer': '[Unit]\nDescription=Schedule Zen FlowCast session checks\n\n[Timer]\nOnBootSec=5min\nOnUnitActiveSec=25min\n\n[Install]\nWantedBy=timers.target\n',
  };
}
