import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runOpenSsl(args: string[], cwd: string): void {
  try {
    execFileSync('openssl', args, { cwd, stdio: 'pipe' });
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Git for Windows includes OpenSSL even when only git.exe is on PATH.
    const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const openssl = path.resolve(gitExecPath, '../../bin/openssl.exe');
    execFileSync(openssl, args, { cwd, stdio: 'pipe' });
  }
}

export function createLoopbackCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-test-tls-'));
  try {
    fs.writeFileSync(path.join(dir, 'openssl.cnf'), [
      '[req]',
      'prompt = no',
      'distinguished_name = subject',
      'x509_extensions = extensions',
      '[subject]',
      'CN = localhost',
      '[extensions]',
      'subjectAltName = DNS:localhost,IP:127.0.0.1',
    ].join('\n') + '\n');
    runOpenSsl([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
      '-config', 'openssl.cnf', '-keyout', 'key.pem', '-out', 'cert.pem',
    ], dir);
    return {
      cert: fs.readFileSync(path.join(dir, 'cert.pem')),
      key: fs.readFileSync(path.join(dir, 'key.pem')),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
