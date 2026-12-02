# Browser container security files

`seccomp-profile.json` is derived from the Docker default seccomp profile maintained by Moby at commit `a0fa70805f742f7da15b367770d802ea2a86c68b` (`moby/profiles/seccomp/default.json`). It adds the `clone`, `setns`, and `unshare` syscall allowances that Playwright documents for Chromium's user-namespace sandbox. The complete upstream Apache-2.0 license is kept in `LICENSE-MOBY.txt`.

The additional syscall rule is limited to this Browser User container. It does not enable privileged mode, add Linux capabilities, change the DSH Runtime Cell profile, or replace the Docker default with an allow-all profile. Review this derived profile whenever the upstream Docker profile or Playwright/Chromium baseline changes.
