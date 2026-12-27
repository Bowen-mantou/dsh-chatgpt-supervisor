# Security

This plugin intentionally runs local autonomous coding/experiment sessions with the DSH `danger-full-access` permission preset. Treat mission workspaces and the plugin data directory as sensitive.

- Do not commit or share `bridge.json` (loopback bearer token), `feishu-webhook.txt` (posting secret), `state.json`, archives, raw event dumps or logs. The bundled `.gitignore` excludes default data paths.
- Report vulnerabilities using GitHub's private vulnerability reporting for this repository, or open a minimal issue that contains **no** tokens, prompts, workspace paths, thread IDs or other personal data.
- If a Webhook or bridge token is exposed, delete/rotate the Feishu custom bot or Webhook, stop the plugin (which invalidates its loopback token on restart), and review mission archives for sensitive content.
- Automatic write-back uses the local Codex CLI login. The plugin does not read or store OpenAI credentials itself.
