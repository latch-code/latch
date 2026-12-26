# Security policy

[Report it privately on GitHub](https://github.com/latch-code/latch/security/advisories/new), or email [nirvanaxiaojie@gmail.com](mailto:nirvanaxiaojie@gmail.com). Please don't open a public issue or pull request for a security problem. English or Chinese is fine.

Include the Latch version, your system, the steps to reproduce, and what someone could do with it. Leave out real connection codes, keys and credentials.

Fixes go into the latest [release](https://github.com/latch-code/latch/releases). Older versions don't get separate fixes.

Latch isn't a sandbox: agents and plugins run as your own system user, so an agent reading your files isn't a vulnerability by itself. Getting past device pairing, a local confirmation, a device's permissions or the audit log is. See [Security boundary](https://github.com/latch-code/latch/blob/main/docs/USAGE.md#安全边界) (in Chinese).
