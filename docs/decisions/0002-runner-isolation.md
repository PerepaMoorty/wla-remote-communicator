# 0002: Isolating code in the runner

**Date:** 25 December 2026
**Answers:** M0 question 4
**Status:** Accepted, 26 December 2026

## Answer

Yes, on Windows 11 Home, but a separate account and a firewall rule are not enough. Each job should also run inside an app container, the sandbox built into Windows, with no capabilities granted.

Tested with Python 3.14.11 installed for all users.

## What each barrier stopped

| Attempt by the code | Account and firewall rule | With an app container added |
| --- | --- | --- |
| Read or write my user folder | Blocked | Blocked |
| Read or write `C:\dev`, or create folders in `C:\` | **Allowed** | Blocked |
| Connect to a website or server | Blocked | Blocked |
| Look up a website name | **Allowed** | Blocked |
| Ping a server | **Allowed** | Blocked |
| Start a program through WMI, outside the job's limits | **Allowed** | Blocked |
| Create a scheduled task | **Allowed** | Blocked |
| Read and write its own job folder | Works | Works |

The container also blocked connections when run from an account with no firewall rule. The reverse is not true: the firewall rule used in this test did **not** stop a container that was given internet access. What keeps a job offline is that its container is not given that access.

## Limits

A Windows job object, applied while the program is still paused, handled these correctly:

- running forever: stopped at the time limit
- using too much memory: refused at the limit
- starting endless processes: refused at the limit
- leaving a background process: ended with the job
- asking to leave the job: refused

## Consequences

- The runner starts each job in an app container **and** a job object, under its own account.
- `C:\` and folders created in it, such as `C:\dev`, are open to every account by default. The agent account does not run in a container, so M2 must close these to it.
- A new account has no stored web certificates, so HTTPS from Python needs its own certificate list.

## Tested later, with the finished runner

`tests/security/runner-isolation.test.ts` and `runner-limits.test.ts` run real jobs. These work:

- The container and the job object together
- The base packages inside the container
- Stopping a job that fills the disk (ST-12). Job objects do not limit disk use, so the launcher measures it
- Approved internet access. Such a job could also reach the router at home, so `setup-accounts.ps1` now blocks home network addresses for `wla-run-net`

## Not tested yet

- Whether the two firewall rules in `setup-accounts.ps1`, which now name app containers too, really reach programs in a container. Microsoft does not describe this case, and testing needs administrator rights
