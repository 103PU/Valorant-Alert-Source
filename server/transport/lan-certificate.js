'use strict';

const { execFileSync } = require('node:child_process');
const { createHash, randomUUID, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createSecureContext } = require('node:tls');

const dpapi = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$inputText = [Console]::In.ReadToEnd()
if ($inputText) {
    $record = [Security.Cryptography.ProtectedData]::Unprotect(
        [Convert]::FromBase64String($inputText), $null, 'CurrentUser')
    [Console]::Write([Text.Encoding]::UTF8.GetString($record))
    exit
}

$rsa = [Security.Cryptography.RSACng]::new(2048)
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=Valorant Alert LAN', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $usage = [Security.Cryptography.OidCollection]::new()
    [void]$usage.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $request.CertificateExtensions.Add(
        [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
    $now = [DateTimeOffset]::UtcNow
    $certificate = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddYears(5))
    try {
        $random = [byte[]]::new(32)
        $rng.GetBytes($random)
        $password = [Convert]::ToBase64String($random)
        $record = @{
            pfx = [Convert]::ToBase64String($certificate.Export('Pfx', $password))
            passphrase = $password
            certificate = [Convert]::ToBase64String($certificate.RawData)
        } | ConvertTo-Json -Compress
        $protected = [Security.Cryptography.ProtectedData]::Protect(
            [Text.Encoding]::UTF8.GetBytes($record), $null, 'CurrentUser')
        [Console]::Write([Convert]::ToBase64String($protected))
    } finally {
        $certificate.Dispose()
    }
} finally {
    $rng.Dispose()
    $rsa.Dispose()
}
`;

function runDpapi(input = '') {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
        'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
        return execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
            '-EncodedCommand', Buffer.from(dpapi, 'utf16le').toString('base64')], {
            input,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30_000,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    } catch {
        throw new Error('Windows could not generate or unlock the LAN certificate.');
    }
}

function decodeCertificate(record) {
    // Empty input is the creation path, never treat an empty file as a missing certificate.
    if (!record.trim()) throw new Error('The saved LAN certificate is empty.');
    const decrypted = runDpapi(record);
    try {
        const { pfx: encoded, passphrase, certificate } = JSON.parse(decrypted);
        const pfx = Buffer.from(encoded, 'base64');
        createSecureContext({ pfx, passphrase });
        const publicKey = new X509Certificate(Buffer.from(certificate, 'base64')).publicKey;
        const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
        return { pfx, passphrase, fingerprint };
    } catch {
        throw new Error('The saved LAN certificate is invalid.');
    }
}

function loadLanCertificate(dataDir) {
    if (process.platform !== 'win32') throw new Error('The LAN certificate requires Windows.');
    const target = path.join(dataDir, 'lan-certificate.dpapi');
    try {
        return decodeCertificate(fs.readFileSync(target, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const protectedRecord = runDpapi();
    const material = decodeCertificate(protectedRecord);
    const temporary = `${target}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, protectedRecord, { flag: 'wx', flush: true });
    try {
        // Publish a complete record without replacing a certificate created by another process.
        fs.linkSync(temporary, target);
        return material;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return decodeCertificate(fs.readFileSync(target, 'utf8'));
    } finally {
        fs.unlinkSync(temporary);
    }
}

module.exports = { loadLanCertificate };
