'use strict';

const { Plugin, PluginSettingTab, Setting, Modal, Notice, TFile, TFolder, requestUrl } = require('obsidian');

const DEFAULT_SETTINGS = {
  portalUrl: 'http://localhost:3456',
  username: '',
  password: '',
  sessionCookie: '',
  syncScope: 'all', // 'all' | 'personal' | 'public'
  autoLogin: true,
  autoSync: true,
  syncIntervalSec: 60,
  autoPushChanges: true,
  hideBackupHistory: true
};

const ACTION_LABELS = {
  create: '新建',
  edit: '编辑',
  sync: '同步',
  backup: '备份',
  restore: '恢复',
  delete: '删除',
  rename: '重命名',
  move: '移动'
};

const ROLE_LABELS = {
  admin: '管理员 (可读写)',
  editor: '可写成员 (可读写)',
  viewer: '只读成员 (仅查看)'
};

function getOriginHeader(base) {
  try {
    return new URL(base).origin;
  } catch {
    return String(base || '').replace(/\/+$/, '');
  }
}

function computeSimpleDiffLines(oldText, newText) {
  const a = String(oldText || '').split('\n');
  const b = String(newText || '').split('\n');
  const out = [];
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    if (i >= a.length) out.push({ type: 'add', text: '+ ' + b[i] });
    else if (i >= b.length) out.push({ type: 'del', text: '- ' + a[i] });
    else if (a[i] === b[i]) out.push({ type: 'eq', text: '  ' + a[i] });
    else {
      out.push({ type: 'del', text: '- ' + a[i] });
      out.push({ type: 'add', text: '+ ' + b[i] });
    }
  }
  return out;
}

class ConflictModal extends Modal {
  constructor(app, notePath, serverContent, onResolve) {
    super(app);
    this.notePath = notePath;
    this.serverContent = serverContent;
    this.onResolve = onResolve;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: '⚠️ 版本冲突检测' });
    contentEl.createEl('p', {
      text: `笔记「${this.notePath}」在服务器端已被其他人修改，请选择处理方式：`
    });

    const preview = contentEl.createEl('pre', { cls: 'cskb-pane-content' });
    preview.style.maxHeight = '220px';
    preview.style.border = '1px solid var(--background-modifier-border)';
    preview.style.marginBottom = '12px';
    preview.textContent = this.serverContent;

    const btnRow = contentEl.createDiv({ cls: 'cskb-controls' });
    const btnForce = btnRow.createEl('button', { text: '强制使用本地版本覆盖服务器', cls: 'mod-warning' });
    btnForce.onclick = async () => {
      this.close();
      await this.onResolve('force');
    };
    const btnServer = btnRow.createEl('button', { text: '放弃本地改动，使用服务器版本', cls: 'mod-cta' });
    btnServer.onclick = async () => {
      this.close();
      await this.onResolve('server');
    };
  }
}

class HistoryModal extends Modal {
  constructor(plugin, initialScope, notePath) {
    super(plugin.app);
    this.plugin = plugin;
    this.scope = initialScope === 'note' && notePath ? 'note' : 'all';
    this.notePath = notePath || '';
    this.activeItem = null;
    this.viewMode = 'raw'; // 'raw' | 'diff'
  }

  onOpen() {
    this.modalEl.style.width = '880px';
    this.modalEl.style.maxWidth = '92vw';
    const { contentEl } = this;
    contentEl.empty();

    const header = contentEl.createDiv({ cls: 'cskb-modal-header' });
    this.titleEl = header.createEl('h3', { text: '📜 历史记录与版本回溯', style: 'margin:0;' });

    const controls = header.createDiv({ cls: 'cskb-controls' });
    this.btnAll = controls.createEl('button', { text: '全库操作' });
    this.btnNote = controls.createEl('button', { text: '当前文档' });
    if (!this.notePath) this.btnNote.style.display = 'none';

    const hideLabel = controls.createEl('label', { cls: 'cskb-controls', attr: { style: 'font-size:12px;cursor:pointer;' } });
    this.chkHideBackup = hideLabel.createEl('input', { type: 'checkbox' });
    this.chkHideBackup.checked = !!this.plugin.settings.hideBackupHistory;
    hideLabel.createSpan({ text: '隐藏备份记录' });

    this.chkHideBackup.onchange = async () => {
      this.plugin.settings.hideBackupHistory = this.chkHideBackup.checked;
      await this.plugin.saveSettings();
      this.loadList();
    };
    this.btnAll.onclick = () => {
      this.scope = 'all';
      this.loadList();
    };
    this.btnNote.onclick = () => {
      if (!this.notePath) return;
      this.scope = 'note';
      this.loadList();
    };

    const layout = contentEl.createDiv({ cls: 'cskb-history-layout' });
    this.listEl = layout.createDiv({ cls: 'cskb-history-list' });

    const pane = layout.createDiv({ cls: 'cskb-history-pane' });
    const bar = pane.createDiv({ cls: 'cskb-pane-bar' });
    this.metaEl = bar.createSpan({ text: '请选择左侧一条历史记录', cls: 'cskb-muted' });

    const paneBtns = bar.createDiv({ cls: 'cskb-controls' });
    this.btnRaw = paneBtns.createEl('button', { text: '原文' });
    this.btnDiff = paneBtns.createEl('button', { text: '与当前对比' });
    this.btnRestore = paneBtns.createEl('button', { text: '恢复此版本', cls: 'mod-cta' });
    this.btnRaw.style.display = 'none';
    this.btnDiff.style.display = 'none';
    this.btnRestore.style.display = 'none';

    this.btnRaw.onclick = () => {
      this.viewMode = 'raw';
      this.renderPane();
    };
    this.btnDiff.onclick = () => {
      this.viewMode = 'diff';
      this.renderPane();
    };
    this.btnRestore.onclick = () => this.doRestore();

    this.contentPre = pane.createEl('pre', { cls: 'cskb-pane-content' });
    this.loadList();
  }

  getRestoreLabel(entry) {
    if (!entry) return '恢复此版本';
    if (entry.action === 'move' || entry.action === 'rename') return '回退到原路径';
    if (entry.action === 'delete') return entry.kind === 'folder' ? '恢复此文件夹' : '恢复此文件';
    if (entry.action === 'create') return entry.kind === 'folder' ? '回退新建文件夹' : '回退新建文件';
    return '恢复到此版本';
  }

  async loadList() {
    this.btnAll.toggleClass('mod-cta', this.scope === 'all');
    this.btnNote.toggleClass('mod-cta', this.scope === 'note');
    this.titleEl.textContent = this.scope === 'all'
      ? '📜 全库操作历史与回溯'
      : `📜 版本历史 — ${this.notePath}`;

    this.listEl.empty();
    this.listEl.createDiv({ text: '加载中...', cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
    this.contentPre.textContent = '';
    this.metaEl.textContent = '请选择左侧一条历史记录';
    this.btnRaw.style.display = 'none';
    this.btnDiff.style.display = 'none';
    this.btnRestore.style.display = 'none';
    this.activeItem = null;

    try {
      const hideBackup = this.chkHideBackup.checked ? '1' : '0';
      const url = this.scope === 'all'
        ? `/api/history/all?hideBackup=${hideBackup}&limit=200`
        : `/api/history?path=${encodeURIComponent(this.notePath)}&hideBackup=${hideBackup}`;
      const data = await this.plugin.api(url);
      this.listEl.empty();
      const versions = data.versions || [];
      if (versions.length === 0) {
        this.listEl.createDiv({ text: '暂无符合条件的历史记录。', cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
        return;
      }

      for (const v of versions) {
        const item = this.listEl.createDiv({ cls: 'cskb-history-item' });
        const actText = ACTION_LABELS[v.action] || v.action;
        const kindSuffix = v.kind === 'folder' ? '文件夹' : '';
        item.createDiv({ text: `${v.author} · ${actText}${kindSuffix}`, attr: { style: 'font-weight:600;' } });

        if (this.scope === 'all' || v.fromPath) {
          const icon = v.kind === 'folder' ? '📁' : '📄';
          const pathTxt = v.fromPath ? `${v.fromPath} → ${v.path}` : v.path;
          item.createDiv({ text: `${icon} ${pathTxt}`, attr: { style: 'font-size:11px;word-break:break-all;margin-top:2px;' } });
        }

        const timeStr = new Date(v.time).toLocaleString('zh-CN', { hour12: false });
        const extra = v.kind === 'folder' && v.fileCount != null ? ` · 含${v.fileCount}个文件` : '';
        item.createDiv({ text: `${timeStr} (${v.source === 'webdav' ? 'WebDAV' : 'Web'}${extra})`, cls: 'cskb-muted', attr: { style: 'margin-top:2px;' } });

        item.onclick = async () => {
          this.listEl.querySelectorAll('.cskb-history-item').forEach(el => el.removeClass('is-active'));
          item.addClass('is-active');
          try {
            const detail = await this.plugin.api(`/api/history/content?id=${encodeURIComponent(v.id)}`);
            this.activeItem = detail;
            this.metaEl.textContent = `${v.author} 于 ${timeStr}${v.size != null ? ` (${v.size} 字节)` : ''}`;
            this.renderPane();
          } catch (err) {
            new Notice('读取历史详情失败: ' + err.message);
          }
        };
      }
    } catch (err) {
      this.listEl.empty();
      this.listEl.createDiv({ text: '加载失败: ' + err.message, cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
    }
  }

  async renderPane() {
    if (!this.activeItem) return;
    const entry = this.activeItem.entry || {};
    const isMd = !this.activeItem.isStructural && !this.activeItem.isBinary && (entry.path || '').toLowerCase().endsWith('.md');

    this.btnRaw.style.display = '';
    this.btnDiff.style.display = isMd ? '' : 'none';
    if (!isMd && this.viewMode === 'diff') this.viewMode = 'raw';

    this.btnRaw.toggleClass('mod-cta', this.viewMode === 'raw');
    this.btnDiff.toggleClass('mod-cta', this.viewMode === 'diff');

    if (this.plugin.canWritePath(entry.path) && (!entry.fromPath || this.plugin.canWritePath(entry.fromPath))) {
      this.btnRestore.textContent = this.getRestoreLabel(entry);
      this.btnRestore.style.display = '';
    } else {
      this.btnRestore.style.display = 'none';
    }

    this.contentPre.empty();
    if (this.viewMode === 'raw') {
      this.contentPre.textContent = this.activeItem.content || '';
    } else {
      const f = this.app.vault.getAbstractFileByPath(entry.path);
      const localText = f instanceof TFile ? await this.app.vault.read(f) : '';
      const lines = computeSimpleDiffLines(this.activeItem.content || '', localText);
      for (const ln of lines) {
        const span = this.contentPre.createSpan({ text: ln.text + '\n' });
        if (ln.type === 'add') span.addClass('cskb-diff-add');
        if (ln.type === 'del') span.addClass('cskb-diff-del');
      }
    }
  }

  async doRestore() {
    if (!this.activeItem) return;
    const entry = this.activeItem.entry;
    try {
      const res = await this.plugin.api('/api/history/restore', {
        method: 'POST',
        body: JSON.stringify({ id: entry.id })
      });
      new Notice(`✅ 已执行「${this.getRestoreLabel(entry)}」`);
      this.close();
      await this.plugin.syncFromServerOnly();
      if (res.path && (res.restoredType === 'file' || res.restoredType === 'move')) {
        const tf = this.app.vault.getAbstractFileByPath(res.path);
        if (tf instanceof TFile) {
          await this.app.workspace.getLeaf(false).openFile(tf);
        }
      }
    } catch (err) {
      new Notice('❌ 回溯失败: ' + err.message);
    }
  }
}

class ChuanshiSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: '本地知识库插件设置' });

    const statusBox = containerEl.createDiv({ cls: 'cskb-status-box' });
    if (this.plugin.user) {
      const u = this.plugin.user;
      const pList = (u.personalFolders && u.personalFolders.length > 0) ? u.personalFolders.join(', ') : '未配置';
      const sList = (u.publicFolders && u.publicFolders.length > 0) ? u.publicFolders.join(', ') : '未配置';
      const line1 = statusBox.createDiv();
      line1.createEl('strong', { text: '当前状态：' });
      line1.createSpan({ text: '已登录 ' });
      line1.createEl('code', { text: `${u.displayName} (${u.username})` });
      line1.createSpan({ text: ' · 角色：' });
      line1.createEl('strong', { text: ROLE_LABELS[u.role] || u.role });
      const line2 = statusBox.createDiv();
      line2.createEl('strong', { text: '个人知识库路径：' });
      line2.createSpan({ text: pList });
      const line3 = statusBox.createDiv();
      line3.createEl('strong', { text: '公用知识库路径：' });
      line3.createSpan({ text: sList });
    } else {
      statusBox.createEl('strong', { text: '当前状态：' });
      statusBox.createSpan({ text: '未登录门户服务，请填写门户地址和账号密码后点击登录。' });
    }

    new Setting(containerEl)
      .setName('门户服务地址')
      .setDesc('例如 http://localhost:3456 或 https://xxx.ts.net:8443')
      .addText(t => t
        .setPlaceholder('http://localhost:3456')
        .setValue(this.plugin.settings.portalUrl)
        .onChange(async v => {
          this.plugin.settings.portalUrl = v.trim().replace(/\/+$/, '');
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('登录用户名')
      .addText(t => t
        .setPlaceholder('例如 admin 或个人账号')
        .setValue(this.plugin.settings.username)
        .onChange(async v => {
          this.plugin.settings.username = v.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('登录密码')
      .addText(t => {
        t.inputEl.type = 'password';
        t.setPlaceholder('输入密码')
          .setValue(this.plugin.settings.password)
          .onChange(async v => {
            this.plugin.settings.password = v;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('账号登录 / 退出')
      .setDesc('登录成功后自动获取该账号的读写权限及个人/公用目录范围')
      .addButton(b => b
        .setButtonText('登录并验证权限')
        .setCta()
        .onClick(async () => {
          const ok = await this.plugin.login();
          if (ok) this.display();
        }))
      .addButton(b => b
        .setButtonText('退出登录')
        .onClick(async () => {
          await this.plugin.logout();
          this.display();
        }));

    new Setting(containerEl)
      .setName('同步范围（个人 / 公用知识库）')
      .setDesc('选择在 Obsidian 中同步哪些空间的内容（需在启动器或 Web 端「用户管理」中为账号配置对应路径）')
      .addDropdown(d => d
        .addOption('all', '全部有权限目录')
        .addOption('personal', '仅个人知识库')
        .addOption('public', '仅公用知识库')
        .setValue(this.plugin.settings.syncScope)
        .onChange(async v => {
          this.plugin.settings.syncScope = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('开启定时自动双向同步')
      .setDesc('定时触发门户与 WebDAV 双向同步，并更新本地仓库')
      .addToggle(t => t
        .setValue(this.plugin.settings.autoSync)
        .onChange(async v => {
          this.plugin.settings.autoSync = v;
          await this.plugin.saveSettings();
          this.plugin.restartSyncTimer();
        }));

    new Setting(containerEl)
      .setName('自动同步间隔（秒）')
      .addText(t => t
        .setValue(String(this.plugin.settings.syncIntervalSec || 60))
        .onChange(async v => {
          const sec = Math.max(15, parseInt(v, 10) || 60);
          this.plugin.settings.syncIntervalSec = sec;
          await this.plugin.saveSettings();
          this.plugin.restartSyncTimer();
        }));

    new Setting(containerEl)
      .setName('本地编辑自动推送至门户与 WebDAV')
      .setDesc('在 Obsidian 中保存、新建、重命名、删除文件/文件夹时自动同步到门户并生成版本历史（只读账号会自动拦截）')
      .addToggle(t => t
        .setValue(this.plugin.settings.autoPushChanges)
        .onChange(async v => {
          this.plugin.settings.autoPushChanges = v;
          await this.plugin.saveSettings();
        }));
  }
}

module.exports = class ChuanshiKbPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.user = null;
    this.isApplyingRemote = false;
    this.syncing = false;
    this.knownHashes = new Map();
    this.modifyTimers = new Map();

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatusBar();

    this.addRibbonIcon('refresh-cw', '本地知识库：立即双向同步 (门户 + WebDAV)', () => this.syncNow());
    this.addRibbonIcon('history', '本地知识库：操作历史与版本回溯', () => {
      const f = this.app.workspace.getActiveFile();
      new HistoryModal(this, f ? 'note' : 'all', f ? f.path : '').open();
    });

    this.addCommand({
      id: 'cskb-sync-now',
      name: '立即双向同步 (门户 + WebDAV)',
      callback: () => this.syncNow()
    });
    this.addCommand({
      id: 'cskb-open-note-history',
      name: '查看当前笔记历史版本与回溯',
      checkCallback: checking => {
        const f = this.app.workspace.getActiveFile();
        if (!f) return false;
        if (!checking) new HistoryModal(this, 'note', f.path).open();
        return true;
      }
    });
    this.addCommand({
      id: 'cskb-open-all-history',
      name: '查看全库操作历史与回溯（含文件夹/文件增删改移）',
      callback: () => new HistoryModal(this, 'all', '').open()
    });

    this.registerEvent(this.app.workspace.on('file-open', () => this.updateStatusBar()));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && file.extension === 'md') {
        menu.addItem(item => item
          .setTitle('📜 查看版本历史与回溯')
          .setIcon('history')
          .onClick(() => new HistoryModal(this, 'note', file.path).open()));
      }
    }));

    this.registerEvent(this.app.vault.on('modify', file => this.onLocalModify(file)));
    this.registerEvent(this.app.vault.on('create', file => this.onLocalCreate(file)));
    this.registerEvent(this.app.vault.on('delete', file => this.onLocalDelete(file)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.onLocalRename(file, oldPath)));

    this.addSettingTab(new ChuanshiSettingTab(this.app, this));

    if (this.settings.sessionCookie || (this.settings.autoLogin && this.settings.username && this.settings.password)) {
      this.refreshSession();
    }
    this.restartSyncTimer();
  }

  onunload() {
    if (this.syncTimer) clearInterval(this.syncTimer);
    for (const t of this.modifyTimers.values()) clearTimeout(t);
    this.modifyTimers.clear();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  restartSyncTimer() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.settings.autoSync) {
      const ms = Math.max(15, Number(this.settings.syncIntervalSec) || 60) * 1000;
      this.syncTimer = setInterval(() => {
        if (this.user) this.syncNow(true);
      }, ms);
    }
  }

  isIgnoredPath(relPath) {
    if (!relPath) return true;
    return relPath.split('/').some(seg => seg.startsWith('.'));
  }

  isPathAllowed(relPath, isDir = false) {
    if (!this.user) return false;
    if (this.user.role === 'admin') return true;
    const allowed = this.user.allowedFolders || [];
    if (allowed.length === 0) return true;
    return allowed.some(f => (isDir ? (relPath === f || relPath.startsWith(f + '/')) : relPath.startsWith(f + '/')));
  }

  canWritePath(relPath, isDir = false) {
    if (!this.user) return false;
    if (this.user.role !== 'admin' && this.user.role !== 'editor') return false;
    return this.isPathAllowed(relPath, isDir);
  }

  updateStatusBar() {
    if (!this.statusBarEl) return;
    if (!this.user) {
      this.statusBarEl.setText('本地KB: 未登录');
      return;
    }
    const f = this.app.workspace.getActiveFile();
    let lockTag = '';
    if (f && !this.canWritePath(f.path)) {
      lockTag = ' 🔒只读/受限';
    }
    const roleTag = this.user.role === 'admin' ? '管理员' : this.user.role === 'editor' ? '可写' : '只读';
    this.statusBarEl.setText(`本地KB: ${this.user.displayName}[${roleTag}]${lockTag}`);
  }

  async refreshSession() {
    try {
      const me = await this.api('/api/me');
      this.user = me.user || null;
      this.updateStatusBar();
    } catch {
      if (this.settings.autoLogin && this.settings.username && this.settings.password) {
        await this.login(true);
      }
    }
  }

  async login(silent = false) {
    const base = (this.settings.portalUrl || '').replace(/\/+$/, '');
    if (!base || !this.settings.username || !this.settings.password) {
      if (!silent) new Notice('请先填写门户地址、用户名和密码');
      return false;
    }
    try {
      const origin = getOriginHeader(base);
      const res = await requestUrl({
        url: `${base}/api/login`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': origin,
          'Referer': `${origin}/`
        },
        body: JSON.stringify({ username: this.settings.username, password: this.settings.password }),
        throw: false
      });
      if (res.status < 200 || res.status >= 300) {
        const errMsg = (res.json && res.json.error) || `HTTP ${res.status}`;
        if (!silent) new Notice('登录失败: ' + errMsg);
        return false;
      }
      const sc = res.headers['set-cookie'] || res.headers['Set-Cookie'] || '';
      const rawCookie = Array.isArray(sc) ? sc[0] : sc;
      const cookiePart = String(rawCookie).split(';')[0].trim();
      if (cookiePart) {
        this.settings.sessionCookie = cookiePart;
        await this.saveSettings();
      }
      const me = await this.api('/api/me');
      this.user = me.user || null;
      this.updateStatusBar();
      if (!silent && this.user) {
        new Notice(`✅ 已登录「${this.user.displayName}」(${ROLE_LABELS[this.user.role] || this.user.role})`);
      }
      return true;
    } catch (err) {
      if (!silent) new Notice('连接门户失败: ' + err.message);
      return false;
    }
  }

  async logout() {
    this.settings.sessionCookie = '';
    this.user = null;
    await this.saveSettings();
    this.updateStatusBar();
    new Notice('已退出门户账号');
  }

  async api(pathname, opts = {}, retried = false) {
    const base = (this.settings.portalUrl || '').replace(/\/+$/, '');
    const origin = getOriginHeader(base);
    const headers = {
      'Content-Type': 'application/json',
      'Origin': origin,
      'Referer': `${origin}/`,
      ...(opts.headers || {})
    };
    if (this.settings.sessionCookie) headers.Cookie = this.settings.sessionCookie;
    const res = await requestUrl({
      url: `${base}${pathname}`,
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      throw: false
    });
    if (res.status === 401 && !retried && this.settings.username && this.settings.password) {
      const ok = await this.login(true);
      if (ok) return this.api(pathname, opts, true);
    }
    const data = res.json || {};
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async fetchAssetBuffer(relPath) {
    const base = (this.settings.portalUrl || '').replace(/\/+$/, '');
    const origin = getOriginHeader(base);
    const headers = {
      'Origin': origin,
      'Referer': `${origin}/`
    };
    if (this.settings.sessionCookie) headers.Cookie = this.settings.sessionCookie;
    const res = await requestUrl({
      url: `${base}/api/asset?path=${encodeURIComponent(relPath)}`,
      method: 'GET',
      headers,
      throw: false
    });
    if (res.status < 200 || res.status >= 300) return null;
    return res.arrayBuffer;
  }

  async ensureFolder(folderPath) {
    if (!folderPath) return;
    const parts = folderPath.split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(cur);
      if (!existing) {
        await this.app.vault.createFolder(cur).catch(() => {});
      }
    }
  }

  async syncNow(silent = false) {
    if (this.syncing) return;
    if (!this.user) {
      const ok = await this.login(silent);
      if (!ok) return;
    }
    this.syncing = true;
    try {
      if (this.user.role === 'admin' || this.user.role === 'editor') {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      const count = await this.syncFromServerOnly();
      if (!silent) new Notice(`🔄 同步完成（更新/拉取 ${count} 项）`);
    } catch (err) {
      if (!silent) new Notice('❌ 同步失败: ' + err.message);
    } finally {
      this.syncing = false;
    }
  }

  async syncFromServerOnly() {
    const scope = this.settings.syncScope || 'all';
    const data = await this.api(`/api/tree?scope=${encodeURIComponent(scope)}`);
    const remoteFiles = [];
    const remoteFolders = [];
    const walk = nodes => {
      for (const n of (nodes || [])) {
        if (n.type === 'folder') {
          remoteFolders.push(n.path);
          walk(n.children);
        } else if (n.type === 'file') {
          remoteFiles.push(n);
        }
      }
    };
    walk(data.tree);

    let updatedCount = 0;
    this.isApplyingRemote = true;
    try {
      for (const dir of remoteFolders) {
        if (!this.app.vault.getAbstractFileByPath(dir)) {
          await this.ensureFolder(dir);
        }
      }
      for (const rf of remoteFiles) {
        const local = this.app.vault.getAbstractFileByPath(rf.path);
        const isMd = rf.path.toLowerCase().endsWith('.md');
        if (isMd) {
          const needsFetch = !(local instanceof TFile) || Math.abs(local.stat.mtime - rf.mtimeMs) > 2000;
          if (needsFetch) {
            const noteData = await this.api(`/api/note?path=${encodeURIComponent(rf.path)}`);
            if (local instanceof TFile) {
              const curText = await this.app.vault.read(local);
              if (curText !== noteData.content) {
                await this.app.vault.modify(local, noteData.content);
                updatedCount++;
              }
            } else {
              const parentDir = rf.path.includes('/') ? rf.path.slice(0, rf.path.lastIndexOf('/')) : '';
              await this.ensureFolder(parentDir);
              await this.app.vault.create(rf.path, noteData.content);
              updatedCount++;
            }
            if (noteData.hash) this.knownHashes.set(rf.path, noteData.hash);
          }
        } else if (!(local instanceof TFile)) {
          const buf = await this.fetchAssetBuffer(rf.path);
          if (buf) {
            const parentDir = rf.path.includes('/') ? rf.path.slice(0, rf.path.lastIndexOf('/')) : '';
            await this.ensureFolder(parentDir);
            await this.app.vault.createBinary(rf.path, buf);
            updatedCount++;
          }
        }
      }
    } finally {
      this.isApplyingRemote = false;
    }
    return updatedCount;
  }

  onLocalModify(file) {
    if (this.isApplyingRemote || !this.settings.autoPushChanges || !this.user) return;
    if (!(file instanceof TFile) || file.extension !== 'md' || this.isIgnoredPath(file.path)) return;
    if (!this.canWritePath(file.path)) {
      new Notice(`🔒 当前账号无权修改「${file.path}」，改动未上传到门户`);
      return;
    }
    if (this.modifyTimers.has(file.path)) clearTimeout(this.modifyTimers.get(file.path));
    this.modifyTimers.set(file.path, setTimeout(() => {
      this.modifyTimers.delete(file.path);
      this.pushNote(file);
    }, 1200));
  }

  async pushNote(file, force = false) {
    try {
      const content = await this.app.vault.read(file);
      const baseHash = force ? undefined : this.knownHashes.get(file.path);
      const res = await this.api('/api/note', {
        method: 'PUT',
        body: JSON.stringify({ path: file.path, content, baseHash, force })
      });
      if (res.hash) this.knownHashes.set(file.path, res.hash);
    } catch (err) {
      if (err.status === 409 && err.data && err.data.serverContent != null) {
        new ConflictModal(this.app, file.path, err.data.serverContent, async choice => {
          if (choice === 'force') {
            await this.pushNote(file, true);
            new Notice('✅ 已强制覆盖服务器版本');
          } else {
            this.isApplyingRemote = true;
            try {
              await this.app.vault.modify(file, err.data.serverContent);
              if (err.data.serverHash) this.knownHashes.set(file.path, err.data.serverHash);
              new Notice('✅ 已恢复为服务器最新版本');
            } finally {
              this.isApplyingRemote = false;
            }
          }
        }).open();
      } else {
        new Notice('上传笔记失败: ' + err.message);
      }
    }
  }

  async onLocalCreate(file) {
    if (this.isApplyingRemote || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(file.path, isDir)) return;
    try {
      if (isDir) {
        await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: file.path }) });
      } else if (file instanceof TFile && file.extension === 'md') {
        await this.pushNote(file, true);
      }
    } catch {}
  }

  async onLocalDelete(file) {
    if (this.isApplyingRemote || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(file.path, isDir)) {
      new Notice(`🔒 当前账号无权删除「${file.path}」，服务器保留原文件`);
      return;
    }
    try {
      await this.api(`/api/note?path=${encodeURIComponent(file.path)}`, { method: 'DELETE' });
      this.knownHashes.delete(file.path);
    } catch {}
  }

  async onLocalRename(file, oldPath) {
    if (this.isApplyingRemote || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path) || this.isIgnoredPath(oldPath)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(oldPath, isDir) || !this.canWritePath(file.path, isDir)) {
      new Notice('🔒 当前账号无权移动或重命名受限目录内容');
      return;
    }
    try {
      await this.api('/api/move', {
        method: 'POST',
        body: JSON.stringify({ fromPath: oldPath, toPath: file.path })
      });
      if (this.knownHashes.has(oldPath)) {
        this.knownHashes.set(file.path, this.knownHashes.get(oldPath));
        this.knownHashes.delete(oldPath);
      }
    } catch {}
  }
};
