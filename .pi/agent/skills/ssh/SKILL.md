---
name: ssh
description: Diagnose and fix SSH authentication, passwordless login, and Windows OpenSSH key setup. Use when ssh-copy-id fails, pubkey auth is rejected, setting up passwordless SSH to Windows/Linux/macOS hosts, or fixing authorized_keys and ACL permissions.
---

# SSH

## Diagnose passwordless auth failure

1. Check offered local key and fingerprint:
   ```bash
   ssh -v -o BatchMode=yes -o ConnectTimeout=5 user@host true
   ssh-keygen -lf ~/.ssh/id_rsa.pub
   ```
2. Compare local fingerprint against remote `authorized_keys`. Key missing from remote file is most common cause.
3. Check remote OS. If remote rejects POSIX commands (`'true' is not recognized`), host is Windows OpenSSH.

## Windows OpenSSH

### Why `ssh-copy-id` fails

- `ssh-copy-id` runs POSIX `sh` commands (`umask`, `mkdir -p`, `chmod`). Windows OpenSSH defaults to `cmd.exe`, so those fail.
- `ssh-copy-id` writes only `~/.ssh/authorized_keys` and never sets Windows ACLs.

### Administrators group rule

Default `C:\ProgramData\ssh\sshd_config` has:

```text
Match Group administrators
    AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
```

Any user in `BUILTIN\Administrators` ignores `C:\Users\<user>\.ssh\authorized_keys`. `sshd` reads only `C:\ProgramData\ssh\administrators_authorized_keys`.

Check group membership on Windows:

```powershell
whoami /groups | findstr /i Administrators
```

### Install key on Windows (Admin user)

Copy or append public key to `C:/ProgramData/ssh/administrators_authorized_keys` and restrict ACLs to `Administrators` and `SYSTEM` only:

```powershell
Add-Content -Path C:/ProgramData/ssh/administrators_authorized_keys -Value '<pubkey>'
icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant Administrators:F /grant SYSTEM:F
```

Notes:
- Use forward slashes (`C:/...`) when passing paths through `ssh`/`expect` from macOS/Linux so `\a` in `\agent` or `\authorized_keys` is not eaten as bell escape.
- Verify with `ssh -o BatchMode=yes user@host whoami`.
