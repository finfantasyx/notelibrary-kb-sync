# 本地知识库 (notelibrary-kb-sync)

An Obsidian plugin for multi-user portal authentication, role-based folder permissions, personal/public knowledge base isolation, WebDAV bidirectional sync, and full operation history & version rollback. Works on both Desktop and Mobile (`isDesktopOnly: false`).

## Features

- **Multi-User Login & Role Permissions**: Supports `admin`, `editor`, and `viewer` (read-only) roles. Automatically enforces folder access limits and protects read-only notes from accidental pushes.
- **Personal & Public KB Isolation**: Filter sync scope by `all`, `personal` (`personalFolders`), or `public` (`publicFolders`).
- **Bidirectional Sync (Portal + WebDAV)**: Syncs notes, folders, and attachments with conflict detection (`409` conflict resolution modal).
- **Full Operation History & Rollback**:
  - View **Current Note** version history or **Vault-wide** operation history (create, edit, rename, move, delete for both files and folders).
  - Toggle **Hide Backup Records** (`action === 'backup'`) to keep the timeline clean.
  - Diff comparison and one-click restore/rollback for edited notes, deleted folders/files, and moved/renamed items.

## Installation

### From Obsidian Community Plugins (once approved)
1. Open **Settings → Community plugins**.
2. Disable Restricted Mode if needed and click **Browse**.
3. Search for **本地知识库** (`notelibrary-kb-sync`) and click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them in `<YourVault>/.obsidian/plugins/notelibrary-kb-sync/`.
3. Reload Obsidian and enable **本地知识库** in **Settings → Community plugins**.

## Configuration

1. Open **Settings → 本地知识库**.
2. Enter your Knowledge Base Portal URL (e.g. `http://192.168.x.x:3456` or `http://localhost:3456`), username, and password.
3. Click **登录并验证权限** to verify your role and allowed personal/public folders.
4. Choose your preferred sync scope (`all` / `personal` / `public`) and auto-sync interval.

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see the [LICENSE](LICENSE) file for details.
