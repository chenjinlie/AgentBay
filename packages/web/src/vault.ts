import { execFile } from 'node:child_process';
import path from 'node:path';

// Only fixed instructions appear on the command line. Both pipes carry base64
// so Windows PowerShell's console encoding cannot corrupt the input or output.
async function dpapi(operation: 'Protect' | 'Unprotect', input: string): Promise<string> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new Error('加密保存密钥需要 Windows 当前用户，请改用环境变量。');
  }
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    $out = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, $scope)
    [Console]::Out.Write([Convert]::ToBase64String($out))
  `;
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Windows 密钥处理失败，请使用原 Windows 账户或重新输入密钥。'));
    const proc = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      // Cold PowerShell startup can exceed 15s on a busy Windows runner.
      windowsHide: true, timeout: 45000, maxBuffer: 128 * 1024, encoding: 'utf8',
    }, (error, stdout) => {
      if (error || !stdout || Buffer.from(stdout, 'base64').toString('base64') !== stdout) return fail();
      resolve(stdout);
    });
    if (!proc.stdin) return fail();
    proc.stdin.on('error', fail);
    proc.stdin.end(input);
  });
}

export async function protectKey(key: string): Promise<string> {
  if (!key || Buffer.byteLength(key) > 16384) throw new Error('密钥为空或过长。');
  return dpapi('Protect', Buffer.from(key, 'utf8').toString('base64'));
}

export async function unprotectKey(cipher: string): Promise<string> {
  if (!cipher || cipher.length > 65536 || Buffer.from(cipher, 'base64').toString('base64') !== cipher) {
    throw new Error('密钥密文格式无效。');
  }
  return Buffer.from(await dpapi('Unprotect', cipher), 'base64').toString('utf8');
}
