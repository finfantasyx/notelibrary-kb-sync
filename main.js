'use strict';

const { Plugin, PluginSettingTab, Setting, Modal, Notice, TFile, TFolder, requestUrl } = require('obsidian');

const DEFAULT_SETTINGS = {
  portalUrl: 'http://localhost:3456',
  boundPortalUrl: '',
  username: '',
  password: '',
  sessionCookie: '',
  syncScope: 'all', // 'all' | 'personal' | 'public'
  autoLogin: true,
  autoSync: true,
  syncIntervalSec: 60,
  autoPushChanges: true,
  hideBackupHistory: true,
  syncedMeta: {}
};

const SCOPE_LABELS = {
  all: '全部有权限目录',
  personal: '仅个人知识库',
  public: '仅公用知识库'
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

function normalizePortalUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString().replace(/\/+$/, '');
  } catch {
    return s;
  }
}

function getCookieFromHeaders(headers) {
  const h = headers || {};
  const sc = h['set-cookie'] || h['Set-Cookie'] || '';
  const rawCookie = Array.isArray(sc) ? sc[0] : sc;
  return String(rawCookie).split(';')[0].trim();
}

function getOriginHeader(base) {
  try {
    return new URL(base).origin;
  } catch {
    return String(base || '').replace(/\/+$/, '');
  }
}

function getParentDir(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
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

class ServerSwitchModal extends Modal {
  constructor(app, info, onAction) {
    super(app);
    this.info = info;
    this.onAction = onAction;
    this.handled = false;
  }

  onOpen() {
    this.modalEl.style.maxWidth = '92vw';
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: '⚠️ 检测到切换服务器地址' });
    contentEl.createEl('p', {
      text: '为防止多个知识库内容混杂合并，切换至新服务器前需要清空当前本地仓库的旧内容，再从新服务器完整拉取。'
    });

    const box = contentEl.createDiv({ cls: 'cskb-switch-warning' });
    const addRow = (label, value) => {
      const row = box.createDiv({ cls: 'cskb-switch-row' });
      row.createEl('strong', { text: label });
      row.createSpan({ text: value });
    };
    addRow('原绑定服务器：', this.info.oldUrl);
    addRow('新服务器地址：', this.info.newUrl);
    addRow('新服务器账号：', `${this.info.user.displayName} (${this.info.user.username}) · ${ROLE_LABELS[this.info.user.role] || this.info.user.role}`);
    addRow('当前同步范围：', SCOPE_LABELS[this.info.scope] || this.info.scope);
    addRow('将清空本地：', `${this.info.localFolders} 个文件夹、${this.info.localFiles} 个文件（保留 .obsidian 及隐藏目录/文件）`);
    addRow('新服务器内容：', `${this.info.remoteFolders} 个文件夹、${this.info.remoteFiles} 个文件`);

    if (this.info.remoteFiles === 0) {
      contentEl.createEl('p', {
        text: '⚠️ 注意：新服务器在当前同步范围下共有 0 个文件，确认后本地仓库将被清空。',
        cls: 'cskb-switch-danger-text'
      });
    }

    contentEl.createEl('p', {
      text: '提示：清空操作仅删除本机仓库中的非隐藏文件/文件夹（不会向原服务器发送删除请求，也不进入回收站）。若当前仓库同时也是某个服务端的数据目录，请先备份或使用独立仓库。',
      cls: 'cskb-muted'
    });

    const btnRow = contentEl.createDiv({ cls: 'cskb-controls', attr: { style: 'margin-top:14px;' } });
    const btnConfirm = btnRow.createEl('button', { text: '确认清空本地并同步新服务器', cls: 'mod-warning' });
    btnConfirm.onclick = async () => {
      this.handled = true;
      this.close();
      await this.onAction('confirm');
    };
    const btnRestore = btnRow.createEl('button', { text: '恢复原服务器地址' });
    btnRestore.onclick = async () => {
      this.handled = true;
      this.close();
      await this.onAction('restore');
    };
    const btnCancel = btnRow.createEl('button', { text: '取消' });
    btnCancel.onclick = async () => {
      this.handled = true;
      this.close();
      await this.onAction('cancel');
    };
  }

  onClose() {
    if (!this.handled) {
      this.onAction('cancel');
    }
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
    if (this.plugin.isServerSwitchPending()) {
      const line1 = statusBox.createDiv();
      line1.createEl('strong', { text: '当前状态：' });
      line1.createSpan({ text: '⚠️ 检测到服务器地址已变更（已暂停自动同步与自动推送，防止多库合并）。' });
      const line2 = statusBox.createDiv();
      line2.createEl('strong', { text: '原绑定服务器：' });
      line2.createEl('code', { text: this.plugin.settings.boundPortalUrl });
      const line3 = statusBox.createDiv();
      line3.createEl('strong', { text: '待切换至：' });
      line3.createEl('code', { text: this.plugin.settings.portalUrl });
    } else if (this.plugin.user) {
      const u = this.plugin.user;
      const pList = (u.personalFolders && u.personalFolders.length > 0) ? u.personalFolders.join(', ') : '未配置';
      const sList = (u.publicFolders && u.publicFolders.length > 0) ? u.publicFolders.join(', ') : '未配置';
      const line1 = statusBox.createDiv();
      line1.createEl('strong', { text: '当前状态：' });
      line1.createSpan({ text: '已登录 ' });
      line1.createEl('code', { text: `${u.displayName} (${u.username})` });
      line1.createSpan({ text: ' · 角色：' });
      line1.createEl('strong', { text: ROLE_LABELS[u.role] || u.role });
      if (this.plugin.settings.boundPortalUrl) {
        const lineBound = statusBox.createDiv();
        lineBound.createEl('strong', { text: '当前绑定服务器：' });
        lineBound.createEl('code', { text: this.plugin.settings.boundPortalUrl });
      }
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

    this.loginBtn = null;
    this.switchWarningEl = null;

    new Setting(containerEl)
      .setName('门户服务地址')
      .setDesc('切换新地址后，将先验证新服务器登录，再提示确认清空本地旧内容并重新拉取新库（防止多库合并）')
      .addText(t => t
        .setPlaceholder('http://localhost:3456')
        .setValue(this.plugin.settings.portalUrl)
        .onChange(async v => {
          this.plugin.settings.portalUrl = v.trim().replace(/\/+$/, '');
          await this.plugin.saveSettings();
          if (this.plugin.isServerSwitchPending()) {
            this.plugin.cancelPendingLocalEvents();
          }
          this.plugin.updateStatusBar();
          this.refreshSwitchWarning();
        }));

    this.switchWarningEl = containerEl.createDiv({ cls: 'cskb-switch-warning' });
    this.refreshSwitchWarning();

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
      .addButton(b => {
        this.loginBtn = b;
        b.setButtonText(this.plugin.isServerSwitchPending() ? '验证并切换服务器' : '登录并验证权限')
          .setCta()
          .onClick(async () => {
            if (this.plugin.isServerSwitchPending()) {
              await this.plugin.promptServerSwitch(this.plugin.settings.portalUrl, () => this.display());
            } else {
              const ok = await this.plugin.login();
              if (ok) this.display();
            }
          });
      })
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
      .setDesc('定时触发门户与 WebDAV 双向同步，并在本地与服务端之间双向同步笔记、文件夹和图片附件')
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
      .setName('本地编辑与拖入文件自动上传至门户与 WebDAV')
      .setDesc('在 Obsidian 中编辑保存、新建、重命名、删除，或从资源管理器拖入文件夹/笔记/图片时自动上传并生成历史记录（只读账号会自动拦截）')
      .addToggle(t => t
        .setValue(this.plugin.settings.autoPushChanges)
        .onChange(async v => {
          this.plugin.settings.autoPushChanges = v;
          await this.plugin.saveSettings();
        }));
  }

  refreshSwitchWarning() {
    if (!this.switchWarningEl) return;
    const pending = this.plugin.isServerSwitchPending();
    if (this.loginBtn) {
      this.loginBtn.setButtonText(pending ? '验证并切换服务器' : '登录并验证权限');
    }
    this.switchWarningEl.empty();
    if (!pending) {
      this.switchWarningEl.style.display = 'none';
      return;
    }
    this.switchWarningEl.style.display = '';
    this.switchWarningEl.createDiv({
      text: `⚠️ 服务器地址已变更：${this.plugin.settings.boundPortalUrl} → ${this.plugin.settings.portalUrl}`
    });
    this.switchWarningEl.createDiv({
      text: '自动同步与本地推送已暂停。请确认账号密码后点击下方「验证并切换服务器」，验证通过并确认后将清空本地旧内容并拉取新服务器。',
      cls: 'cskb-muted',
      attr: { style: 'margin-top:4px;' }
    });
    const row = this.switchWarningEl.createDiv({ cls: 'cskb-controls', attr: { style: 'margin-top:8px;' } });
    const btnRestore = row.createEl('button', { text: '恢复原服务器地址' });
    btnRestore.onclick = async () => {
      await this.plugin.restoreBoundPortalUrl();
      this.display();
    };
  }
}

module.exports = class ChuanshiKbPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.syncedMeta || typeof this.settings.syncedMeta !== 'object') {
      this.settings.syncedMeta = {};
    }
    if (!this.settings.boundPortalUrl) {
      const curUrl = normalizePortalUrl(this.settings.portalUrl);
      if (curUrl && (this.settings.sessionCookie || Object.keys(this.settings.syncedMeta).length > 0)) {
        this.settings.boundPortalUrl = curUrl;
        await this.saveSettings();
      }
    }
    this.user = null;
    this.isApplyingRemote = false;
    this.suppressEventsUntil = 0;
    this.switchModalOpen = false;
    this.syncing = false;
    this.flushingCreates = false;
    this.knownHashes = new Map();
    for (const [k, v] of Object.entries(this.settings.syncedMeta)) {
      if (v && v.h) this.knownHashes.set(k, v.h);
    }
    this.modifyTimers = new Map();
    this.pendingCreates = new Set();
    this.createFlushTimer = null;
    this.createFirstQueuedAt = 0;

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
      id: 'cskb-sync-active-file',
      name: '双向同步当前打开的笔记',
      checkCallback: checking => {
        const f = this.app.workspace.getActiveFile();
        if (!f) return false;
        if (!checking) this.syncFileBidirectional(f);
        return true;
      }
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

    // Right-click menu on folders and files in File Explorer / tabs
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (this.isIgnoredPath(file.path)) return;
      if (file instanceof TFolder) {
        menu.addItem(item => item
          .setTitle('🔄 双向同步此文件夹')
          .setIcon('refresh-cw')
          .onClick(() => this.syncFolderBidirectional(file)));
        menu.addItem(item => item
          .setTitle('🔄 双向同步整个知识库')
          .setIcon('refresh-cw')
          .onClick(() => this.syncNow(false)));
        menu.addItem(item => item
          .setTitle('📜 查看全库操作历史与回溯')
          .setIcon('history')
          .onClick(() => new HistoryModal(this, 'all', '').open()));
      } else if (file instanceof TFile) {
        menu.addItem(item => item
          .setTitle(file.extension === 'md' ? '🔄 双向同步此笔记' : '🔄 双向同步此文件')
          .setIcon('refresh-cw')
          .onClick(() => this.syncFileBidirectional(file)));
        menu.addItem(item => item
          .setTitle('🔄 双向同步整个知识库')
          .setIcon('refresh-cw')
          .onClick(() => this.syncNow(false)));
        if (file.extension === 'md') {
          menu.addItem(item => item
            .setTitle('📜 查看版本历史与回溯')
            .setIcon('history')
            .onClick(() => new HistoryModal(this, 'note', file.path).open()));
        }
      }
    }));

    // Right-click menu inside the note editor
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, _editor, view) => {
      const f = view && view.file;
      if (f instanceof TFile && !this.isIgnoredPath(f.path)) {
        menu.addSeparator();
        menu.addItem(item => item
          .setTitle('🔄 双向同步当前笔记')
          .setIcon('refresh-cw')
          .onClick(() => this.syncFileBidirectional(f)));
        menu.addItem(item => item
          .setTitle('🔄 双向同步整个知识库')
          .setIcon('refresh-cw')
          .onClick(() => this.syncNow(false)));
        menu.addItem(item => item
          .setTitle('📜 查看当前笔记历史与回溯')
          .setIcon('history')
          .onClick(() => new HistoryModal(this, 'note', f.path).open()));
      }
    }));

    this.registerEvent(this.app.vault.on('modify', file => this.onLocalModify(file)));
    this.registerEvent(this.app.vault.on('create', file => this.onLocalCreate(file)));
    this.registerEvent(this.app.vault.on('delete', file => this.onLocalDelete(file)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.onLocalRename(file, oldPath)));

    this.addSettingTab(new ChuanshiSettingTab(this.app, this));

    if (!this.isServerSwitchPending() && (this.settings.sessionCookie || (this.settings.autoLogin && this.settings.username && this.settings.password))) {
      this.refreshSession();
    }
    this.restartSyncTimer();
  }

  onunload() {
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (this.createFlushTimer) clearTimeout(this.createFlushTimer);
    for (const t of this.modifyTimers.values()) clearTimeout(t);
    this.modifyTimers.clear();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  setMeta(relPath, localMtime, remoteMtime, size, hash = null) {
    const prev = this.settings.syncedMeta[relPath] || {};
    const next = {
      lm: localMtime != null ? localMtime : (prev.lm || 0),
      rm: remoteMtime != null ? remoteMtime : (prev.rm || 0),
      sz: size != null ? size : (prev.sz || 0)
    };
    if (hash) {
      next.h = hash;
      this.knownHashes.set(relPath, hash);
    } else if (prev.h) {
      next.h = prev.h;
    }
    this.settings.syncedMeta[relPath] = next;
  }

  deleteMetaByPrefix(relPath) {
    for (const key of Object.keys(this.settings.syncedMeta)) {
      if (key === relPath || key.startsWith(relPath + '/')) {
        delete this.settings.syncedMeta[key];
      }
    }
    for (const key of Array.from(this.knownHashes.keys())) {
      if (key === relPath || key.startsWith(relPath + '/')) {
        this.knownHashes.delete(key);
      }
    }
  }

  renameMetaByPrefix(oldPath, newPath) {
    const updates = [];
    for (const key of Object.keys(this.settings.syncedMeta)) {
      if (key === oldPath || key.startsWith(oldPath + '/')) {
        const nextKey = newPath + key.slice(oldPath.length);
        updates.push([key, nextKey, this.settings.syncedMeta[key]]);
      }
    }
    for (const [oldK, newK, val] of updates) {
      delete this.settings.syncedMeta[oldK];
      this.settings.syncedMeta[newK] = val;
      if (this.knownHashes.has(oldK)) {
        this.knownHashes.set(newK, this.knownHashes.get(oldK));
        this.knownHashes.delete(oldK);
      }
    }
  }

  isServerSwitchPending() {
    const bound = normalizePortalUrl(this.settings.boundPortalUrl);
    const target = normalizePortalUrl(this.settings.portalUrl);
    return Boolean(bound && target && bound !== target);
  }

  isLocalEventSuppressed() {
    return this.isApplyingRemote
      || Date.now() < (this.suppressEventsUntil || 0)
      || this.isServerSwitchPending()
      || !normalizePortalUrl(this.settings.portalUrl);
  }

  cancelPendingLocalEvents() {
    for (const t of this.modifyTimers.values()) clearTimeout(t);
    this.modifyTimers.clear();
    if (this.createFlushTimer) {
      clearTimeout(this.createFlushTimer);
      this.createFlushTimer = null;
    }
    this.pendingCreates.clear();
    this.createFirstQueuedAt = 0;
  }

  async restoreBoundPortalUrl() {
    const bound = normalizePortalUrl(this.settings.boundPortalUrl);
    if (!bound) return;
    this.settings.portalUrl = bound;
    await this.saveSettings();
    this.updateStatusBar();
    if (!this.user && (this.settings.sessionCookie || (this.settings.autoLogin && this.settings.username && this.settings.password))) {
      await this.refreshSession();
    }
    new Notice(`已恢复原服务器地址：${bound}`);
  }

  restartSyncTimer() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.settings.autoSync) {
      const ms = Math.max(15, Number(this.settings.syncIntervalSec) || 60) * 1000;
      this.syncTimer = setInterval(() => {
        if (this.user && !this.isServerSwitchPending() && normalizePortalUrl(this.settings.portalUrl)) {
          this.syncNow(true);
        }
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

  isInSyncScope(relPath, isDir = false) {
    if (!this.user) return false;
    const scope = this.settings.syncScope || 'all';
    if (scope === 'all') return this.isPathAllowed(relPath, isDir);
    const list = scope === 'personal' ? (this.user.personalFolders || []) : (this.user.publicFolders || []);
    if (list.length === 0) return false;
    return list.some(f => (isDir ? (relPath === f || relPath.startsWith(f + '/')) : relPath.startsWith(f + '/')));
  }

  canWritePath(relPath, isDir = false) {
    if (!this.user) return false;
    if (this.user.role !== 'admin' && this.user.role !== 'editor') return false;
    return this.isPathAllowed(relPath, isDir);
  }

  updateStatusBar() {
    if (!this.statusBarEl) return;
    if (this.isServerSwitchPending()) {
      this.statusBarEl.setText('本地KB: 待切换服务器');
      return;
    }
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
    if (this.isServerSwitchPending() || !normalizePortalUrl(this.settings.portalUrl)) {
      this.updateStatusBar();
      return;
    }
    try {
      const me = await this.api('/api/me');
      this.user = me.user || null;
      if (this.user && !this.settings.boundPortalUrl) {
        this.settings.boundPortalUrl = normalizePortalUrl(this.settings.portalUrl);
        await this.saveSettings();
      }
      this.updateStatusBar();
    } catch {
      if (this.settings.autoLogin && this.settings.username && this.settings.password && !this.isServerSwitchPending()) {
        await this.login(true);
      }
    }
  }

  async ensureLoggedIn(silent = false) {
    if (this.isServerSwitchPending()) {
      if (!silent) await this.promptServerSwitch(this.settings.portalUrl);
      return false;
    }
    if (this.user) return true;
    return await this.login(silent);
  }

  async login(silent = false) {
    if (this.isServerSwitchPending()) {
      if (!silent) await this.promptServerSwitch(this.settings.portalUrl);
      return false;
    }
    const base = normalizePortalUrl(this.settings.portalUrl);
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
      const cookiePart = getCookieFromHeaders(res.headers);
      if (cookiePart) {
        this.settings.sessionCookie = cookiePart;
      }
      if (!this.settings.boundPortalUrl) {
        this.settings.boundPortalUrl = base;
      }
      await this.saveSettings();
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

  async probeServerConnection(rawTargetUrl) {
    const targetUrl = normalizePortalUrl(rawTargetUrl);
    if (!targetUrl) throw new Error('请先填写新的门户服务地址');
    if (!this.settings.username || !this.settings.password) {
      throw new Error('请先填写新服务器的用户名和密码');
    }
    const origin = getOriginHeader(targetUrl);
    const loginRes = await requestUrl({
      url: `${targetUrl}/api/login`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': origin,
        'Referer': `${origin}/`
      },
      body: JSON.stringify({ username: this.settings.username, password: this.settings.password }),
      throw: false
    });
    if (loginRes.status < 200 || loginRes.status >= 300) {
      const msg = (loginRes.json && loginRes.json.error) || `HTTP ${loginRes.status}`;
      throw new Error(`新服务器登录失败 (${msg})`);
    }
    const cookie = getCookieFromHeaders(loginRes.headers);
    const headers = {
      'Origin': origin,
      'Referer': `${origin}/`
    };
    if (cookie) headers.Cookie = cookie;

    const meRes = await requestUrl({
      url: `${targetUrl}/api/me`,
      method: 'GET',
      headers,
      throw: false
    });
    if (meRes.status < 200 || meRes.status >= 300 || !(meRes.json && meRes.json.user)) {
      const msg = (meRes.json && meRes.json.error) || `HTTP ${meRes.status}`;
      throw new Error(`无法读取新服务器账号信息 (${msg})`);
    }

    const scope = this.settings.syncScope || 'all';
    const treeRes = await requestUrl({
      url: `${targetUrl}/api/tree?scope=${encodeURIComponent(scope)}`,
      method: 'GET',
      headers,
      throw: false
    });
    if (treeRes.status < 200 || treeRes.status >= 300) {
      const msg = (treeRes.json && treeRes.json.error) || `HTTP ${treeRes.status}`;
      throw new Error(`无法读取新服务器目录树 (${msg})`);
    }
    const { folders: remoteFolders, files: remoteFiles } = this.flattenRemoteTree((treeRes.json && treeRes.json.tree) || []);
    return {
      targetUrl,
      cookie,
      user: meRes.json.user,
      scope,
      remoteFolders,
      remoteFiles
    };
  }

  async promptServerSwitch(rawTargetUrl, onDone) {
    if (this.switchModalOpen) return false;
    if (this.syncing) {
      new Notice('当前正在同步中，请稍后再试');
      return false;
    }
    const oldUrl = normalizePortalUrl(this.settings.boundPortalUrl);
    const newUrl = normalizePortalUrl(rawTargetUrl);
    if (!oldUrl || !newUrl || oldUrl === newUrl) {
      return await this.login(false);
    }

    new Notice('正在验证新服务器地址与账号权限...');
    let probe;
    try {
      probe = await this.probeServerConnection(newUrl);
    } catch (err) {
      new Notice(`❌ 切换失败：${err.message}（本地文件未改动）`);
      return false;
    }

    const { folders: localFolders, files: localFiles } = this.collectAllLocalVaultItems();
    this.switchModalOpen = true;
    new ServerSwitchModal(this.app, {
      oldUrl,
      newUrl: probe.targetUrl,
      user: probe.user,
      scope: probe.scope,
      localFolders: localFolders.length,
      localFiles: localFiles.length,
      remoteFolders: probe.remoteFolders.size,
      remoteFiles: probe.remoteFiles.size
    }, async action => {
      this.switchModalOpen = false;
      if (action === 'confirm') {
        await this.executeServerSwitch(probe);
        if (typeof onDone === 'function') onDone();
      } else if (action === 'restore') {
        await this.restoreBoundPortalUrl();
        if (typeof onDone === 'function') onDone();
      } else {
        new Notice('已取消切换服务器，本地内容未改动');
      }
    }).open();
    return true;
  }

  async executeServerSwitch(probe) {
    if (this.syncing) {
      new Notice('当前正在同步中，请稍后再试');
      return false;
    }
    this.syncing = true;
    this.isApplyingRemote = true;
    this.cancelPendingLocalEvents();

    let removedFiles = 0;
    let removedFolders = 0;
    let removeFailed = 0;
    let pulled = 0;
    let pullFailed = 0;

    new Notice(`🔄 正在清空旧库并从新服务器拉取内容：${probe.targetUrl}`);
    try {
      // 1. Commit new server binding and clear old sync state before touching local files
      this.settings.portalUrl = probe.targetUrl;
      this.settings.boundPortalUrl = probe.targetUrl;
      this.settings.sessionCookie = probe.cookie;
      this.settings.syncedMeta = {};
      this.knownHashes.clear();
      this.user = probe.user;
      await this.saveSettings();
      this.updateStatusBar();

      // 2. Remove old non-hidden local files and folders (keep .obsidian and dot-prefixed entries)
      const cleared = await this.clearLocalVaultContent();
      removedFiles = cleared.removedFiles;
      removedFolders = cleared.removedFolders;
      removeFailed = cleared.removeFailed;

      // 3. Refresh WebDAV on the new server when writable, then fetch latest tree
      const canWrite = this.user.role === 'admin' || this.user.role === 'editor';
      if (canWrite) {
        await this.api('/api/sync', { method: 'POST', skipSwitchGuard: true }).catch(() => {});
      }
      const scope = this.settings.syncScope || 'all';
      const data = await this.api(`/api/tree?scope=${encodeURIComponent(scope)}`, { skipSwitchGuard: true });
      const { folders: remoteFolders, files: remoteFiles } = this.flattenRemoteTree(data.tree);

      // 4. Pull entire new server vault
      const res = await this.pullAllRemoteForSwitch(remoteFolders, remoteFiles);
      pulled = res.pulled;
      pullFailed = res.pullFailed;
      await this.saveSettings();

      const extra = [];
      if (removeFailed > 0) extra.push(`本地清理失败 ${removeFailed} 项`);
      if (pullFailed > 0) extra.push(`拉取失败 ${pullFailed} 项`);
      new Notice(`✅ 已切换至「${probe.targetUrl}」：清理旧内容 ${removedFiles} 个文件 / ${removedFolders} 个文件夹，拉取新库 ${pulled} 项${extra.length ? '（' + extra.join('，') + '）' : ''}`);
      return true;
    } catch (err) {
      new Notice(`❌ 切换服务器过程出错: ${err.message}（可点击「立即双向同步」继续拉取新服务器内容）`);
      return false;
    } finally {
      this.suppressEventsUntil = Date.now() + 2000;
      this.isApplyingRemote = false;
      this.syncing = false;
      this.updateStatusBar();
    }
  }

  async pullAllRemoteForSwitch(remoteFolders, remoteFiles) {
    let pulled = 0;
    let pullFailed = 0;
    const sortedDirs = Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length);
    for (const dir of sortedDirs) {
      if (!this.app.vault.getAbstractFileByPath(dir)) {
        await this.ensureFolder(dir);
      }
    }
    for (const [rfPath, rf] of remoteFiles.entries()) {
      try {
        await this.ensureFolder(getParentDir(rfPath));
        const local = this.app.vault.getAbstractFileByPath(rfPath);
        const isMd = rfPath.toLowerCase().endsWith('.md');
        if (isMd) {
          const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`, { skipSwitchGuard: true });
          if (local instanceof TFile) {
            await this.app.vault.modify(local, noteData.content);
            this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
          } else {
            const created = await this.app.vault.create(rfPath, noteData.content);
            this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
          }
          pulled++;
        } else {
          const buf = await this.fetchAssetBuffer(rfPath, true);
          if (!buf) {
            pullFailed++;
            continue;
          }
          if (local instanceof TFile) {
            await this.app.vault.modifyBinary(local, buf);
            this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size);
          } else {
            const created = await this.app.vault.createBinary(rfPath, buf);
            this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size);
          }
          pulled++;
        }
      } catch {
        pullFailed++;
      }
    }
    return { pulled, pullFailed };
  }

  async logout() {
    this.settings.sessionCookie = '';
    this.user = null;
    await this.saveSettings();
    this.updateStatusBar();
    new Notice('已退出门户账号');
  }

  async api(pathname, opts = {}, retried = false) {
    if (!opts.skipSwitchGuard && this.isServerSwitchPending()) {
      throw new Error(`服务器地址已变更（${this.settings.boundPortalUrl} → ${this.settings.portalUrl}），请先在设置中完成切换确认`);
    }
    const base = normalizePortalUrl(this.settings.portalUrl);
    if (!base) throw new Error('门户服务地址为空');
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
    if (res.status === 401 && !retried && !this.isServerSwitchPending() && this.settings.username && this.settings.password) {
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

  async uploadBinaryFile(file, skipSync = false, retried = false) {
    if (this.isServerSwitchPending()) {
      throw new Error('服务器地址已变更，请先完成切换确认后再上传');
    }
    const base = normalizePortalUrl(this.settings.portalUrl);
    if (!base) throw new Error('门户服务地址为空');
    const origin = getOriginHeader(base);
    const buf = await this.app.vault.readBinary(file);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Origin': origin,
      'Referer': `${origin}/`
    };
    if (this.settings.sessionCookie) headers.Cookie = this.settings.sessionCookie;
    const qs = `path=${encodeURIComponent(file.path)}${skipSync ? '&skipSync=1' : ''}`;
    const res = await requestUrl({
      url: `${base}/api/file?${qs}`,
      method: 'PUT',
      headers,
      body: buf,
      throw: false
    });
    if (res.status === 401 && !retried && !this.isServerSwitchPending() && this.settings.username && this.settings.password) {
      const ok = await this.login(true);
      if (ok) return this.uploadBinaryFile(file, skipSync, true);
    }
    const data = res.json || {};
    if (res.status < 200 || res.status >= 300) {
      const msg = res.status === 404
        ? '服务端版本较旧，不支持原路径上传图片/附件，请更新并重启知识库服务端'
        : (data.error || `HTTP ${res.status}`);
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    this.setMeta(file.path, file.stat.mtime, data.mtimeMs || Date.now(), data.size != null ? data.size : file.stat.size, data.hash || null);
    return data;
  }

  async fetchAssetBuffer(relPath, skipSwitchGuard = false) {
    if (!skipSwitchGuard && this.isServerSwitchPending()) return null;
    const base = normalizePortalUrl(this.settings.portalUrl);
    if (!base) return null;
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

  collectAllLocalVaultItems() {
    const folders = [];
    const files = [];
    const walk = node => {
      if (!node || this.isIgnoredPath(node.path)) return;
      if (node instanceof TFolder) {
        folders.push(node);
        for (const child of (node.children || [])) walk(child);
      } else if (node instanceof TFile) {
        files.push(node);
      }
    };
    const root = this.app.vault.getRoot();
    for (const child of (root.children || [])) {
      walk(child);
    }
    return { folders, files };
  }

  async clearLocalVaultContent() {
    const { folders, files } = this.collectAllLocalVaultItems();
    let removedFiles = 0;
    let removedFolders = 0;
    let removeFailed = 0;

    for (const f of files) {
      try {
        await this.app.vault.delete(f, true);
        removedFiles++;
      } catch {
        removeFailed++;
      }
    }

    folders.sort((a, b) => b.path.split('/').length - a.path.split('/').length);
    for (const d of folders) {
      try {
        await this.app.vault.delete(d, true);
        removedFolders++;
      } catch {
        removeFailed++;
      }
    }
    return { removedFiles, removedFolders, removeFailed };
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

  collectLocalItemsUnder(rootFolder) {
    const folders = [];
    const files = [];
    const walk = node => {
      if (!node || this.isIgnoredPath(node.path)) return;
      if (node instanceof TFolder) {
        if (node.path) folders.push(node);
        for (const child of (node.children || [])) {
          walk(child);
        }
      } else if (node instanceof TFile) {
        files.push(node);
      }
    };
    if (rootFolder instanceof TFolder) {
      walk(rootFolder);
    } else if (rootFolder instanceof TFile && !this.isIgnoredPath(rootFolder.path)) {
      files.push(rootFolder);
    }
    return { folders, files };
  }

  flattenRemoteTree(nodes) {
    const folders = new Set();
    const files = new Map();
    const walk = list => {
      for (const n of (list || [])) {
        if (n.type === 'folder') {
          folders.add(n.path);
          walk(n.children);
        } else if (n.type === 'file') {
          files.set(n.path, n);
        }
      }
    };
    walk(nodes);
    return { folders, files };
  }

  async syncNow(silent = false) {
    if (this.syncing) return;
    if (!(await this.ensureLoggedIn(silent))) return;
    this.syncing = true;
    let pulled = 0;
    let pushedFiles = 0;
    let pushedFolders = 0;
    let failed = 0;
    try {
      const canWrite = this.user.role === 'admin' || this.user.role === 'editor';
      if (canWrite) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      const scope = this.settings.syncScope || 'all';
      const data = await this.api(`/api/tree?scope=${encodeURIComponent(scope)}`);
      const { folders: remoteFolders, files: remoteFiles } = this.flattenRemoteTree(data.tree);

      // 1. Pull missing remote folders & missing/newer remote files
      this.isApplyingRemote = true;
      try {
        const sortedRemoteDirs = Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length);
        for (const dir of sortedRemoteDirs) {
          if (!this.app.vault.getAbstractFileByPath(dir)) {
            await this.ensureFolder(dir);
          }
        }
        for (const [rfPath, rf] of remoteFiles.entries()) {
          const local = this.app.vault.getAbstractFileByPath(rfPath);
          const meta = this.settings.syncedMeta[rfPath];
          const isMd = rfPath.toLowerCase().endsWith('.md');
          const remoteChanged = !meta || Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz;

          if (!(local instanceof TFile)) {
            const parentDir = getParentDir(rfPath);
            await this.ensureFolder(parentDir);
            if (isMd) {
              const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
              pulled++;
            } else {
              const buf = await this.fetchAssetBuffer(rfPath);
              if (buf) {
                const created = await this.app.vault.createBinary(rfPath, buf);
                this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size);
                pulled++;
              }
            }
          } else {
            const localChanged = !meta || Math.abs(local.stat.mtime - meta.lm) > 2000 || local.stat.size !== meta.sz;
            if (!localChanged && !remoteChanged) continue;
            if (remoteChanged && !localChanged) {
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText !== noteData.content) {
                  await this.app.vault.modify(local, noteData.content);
                  pulled++;
                }
                this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
              } else {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size);
                  pulled++;
                }
              }
            } else if (!meta && Math.abs(local.stat.mtime - rf.mtimeMs) > 2000) {
              // Never synced before: pull if remote is newer
              if (rf.mtimeMs > local.stat.mtime) {
                if (isMd) {
                  const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                  const curText = await this.app.vault.read(local);
                  if (curText !== noteData.content) {
                    await this.app.vault.modify(local, noteData.content);
                    pulled++;
                  }
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
                } else if (local.stat.size !== rf.size) {
                  const buf = await this.fetchAssetBuffer(rfPath);
                  if (buf) {
                    await this.app.vault.modifyBinary(local, buf);
                    this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size);
                    pulled++;
                  }
                }
              }
            }
          }
        }
      } finally {
        this.isApplyingRemote = false;
      }

      // 2. Push local-only folders/files & locally modified files (when writable)
      if (canWrite && this.settings.autoPushChanges) {
        const localFoldersToPush = [];
        const localFilesToPush = [];
        const walkLocal = node => {
          if (!node || this.isIgnoredPath(node.path)) return;
          if (node instanceof TFolder) {
            if (node.path && this.isInSyncScope(node.path, true) && this.canWritePath(node.path, true) && !remoteFolders.has(node.path)) {
              localFoldersToPush.push(node.path);
            }
            for (const c of (node.children || [])) walkLocal(c);
          } else if (node instanceof TFile) {
            if (!this.isInSyncScope(node.path, false) || !this.canWritePath(node.path, false)) return;
            const rf = remoteFiles.get(node.path);
            const meta = this.settings.syncedMeta[node.path];
            if (!rf) {
              // Skip untouched files that were previously synced and later deleted on server
              const untouchedSinceSync = meta && Math.abs(node.stat.mtime - meta.lm) <= 2000 && node.stat.size === meta.sz;
              if (!untouchedSinceSync) {
                localFilesToPush.push({ file: node, isNew: true, remote: null });
              }
            } else {
              const localChanged = meta
                ? (Math.abs(node.stat.mtime - meta.lm) > 2000 || node.stat.size !== meta.sz)
                : (node.stat.mtime > rf.mtimeMs + 2000);
              if (localChanged) {
                localFilesToPush.push({ file: node, isNew: false, remote: rf });
              }
            }
          }
        };
        walkLocal(this.app.vault.getRoot());

        localFoldersToPush.sort((a, b) => a.split('/').length - b.split('/').length);
        for (const dirPath of localFoldersToPush) {
          try {
            await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: dirPath, skipSync: true }) });
            pushedFolders++;
          } catch {
            failed++;
          }
        }
        for (const item of localFilesToPush) {
          try {
            if (item.file.extension === 'md') {
              const ok = await this.pushNote(item.file, item.isNew, true);
              if (ok) pushedFiles++;
            } else {
              await this.uploadBinaryFile(item.file, true);
              pushedFiles++;
            }
          } catch (err) {
            failed++;
            if (!silent) new Notice(`上传失败「${item.file.path}」: ${err.message}`);
          }
        }
        if (pushedFolders > 0 || pushedFiles > 0) {
          await this.api('/api/sync', { method: 'POST' }).catch(() => {});
        }
      }

      await this.saveSettings();
      if (!silent) {
        const failTxt = failed > 0 ? `，失败 ${failed} 项` : '';
        new Notice(`🔄 双向同步完成（拉取 ${pulled} 项，上传 ${pushedFiles} 项，新建目录 ${pushedFolders} 个${failTxt}）`);
      }
    } catch (err) {
      if (!silent) new Notice('❌ 同步失败: ' + err.message);
    } finally {
      this.syncing = false;
    }
  }

  async syncFromServerOnly() {
    const scope = this.settings.syncScope || 'all';
    const data = await this.api(`/api/tree?scope=${encodeURIComponent(scope)}`);
    const { folders: remoteFolders, files: remoteFiles } = this.flattenRemoteTree(data.tree);

    let updatedCount = 0;
    this.isApplyingRemote = true;
    try {
      for (const dir of Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length)) {
        if (!this.app.vault.getAbstractFileByPath(dir)) {
          await this.ensureFolder(dir);
        }
      }
      for (const [rfPath, rf] of remoteFiles.entries()) {
        const local = this.app.vault.getAbstractFileByPath(rfPath);
        const isMd = rfPath.toLowerCase().endsWith('.md');
        if (isMd) {
          const needsFetch = !(local instanceof TFile) || Math.abs(local.stat.mtime - rf.mtimeMs) > 2000;
          if (needsFetch) {
            const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
            if (local instanceof TFile) {
              const curText = await this.app.vault.read(local);
              if (curText !== noteData.content) {
                await this.app.vault.modify(local, noteData.content);
                updatedCount++;
              }
              this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
            } else {
              await this.ensureFolder(getParentDir(rfPath));
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
              updatedCount++;
            }
          }
        } else if (!(local instanceof TFile)) {
          const buf = await this.fetchAssetBuffer(rfPath);
          if (buf) {
            await this.ensureFolder(getParentDir(rfPath));
            const created = await this.app.vault.createBinary(rfPath, buf);
            this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size);
            updatedCount++;
          }
        }
      }
    } finally {
      this.isApplyingRemote = false;
    }
    await this.saveSettings();
    return updatedCount;
  }

  async syncFileBidirectional(file) {
    if (!(file instanceof TFile) || this.isIgnoredPath(file.path)) return;
    if (!(await this.ensureLoggedIn(false))) return;
    const canWrite = this.canWritePath(file.path, false);
    const isMd = file.extension === 'md';
    try {
      if (canWrite) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      if (isMd) {
        let remoteNote = null;
        try {
          remoteNote = await this.api(`/api/note?path=${encodeURIComponent(file.path)}`);
        } catch (err) {
          if (err.status !== 404) throw err;
        }
        const localText = await this.app.vault.read(file);
        if (!remoteNote) {
          if (!canWrite) {
            new Notice(`🔒 服务端无「${file.name}」，且当前账号无写入权限`);
            return;
          }
          const ok = await this.pushNote(file, true, false);
          if (ok) new Notice(`⬆️ 已上传新笔记「${file.name}」并触发 WebDAV 同步`);
          return;
        }
        if (localText === remoteNote.content) {
          this.setMeta(file.path, file.stat.mtime, remoteNote.mtimeMs, file.stat.size, remoteNote.hash || null);
          await this.saveSettings();
          new Notice(`✅ 「${file.name}」已是最新，无需同步`);
          return;
        }
        const meta = this.settings.syncedMeta[file.path];
        const localChanged = meta ? (Math.abs(file.stat.mtime - meta.lm) > 2000 || file.stat.size !== meta.sz) : false;
        const remoteChanged = meta ? (Math.abs(remoteNote.mtimeMs - meta.rm) > 2000) : false;

        if (!canWrite || (remoteChanged && !localChanged) || (!meta && remoteNote.mtimeMs > file.stat.mtime + 2000)) {
          this.isApplyingRemote = true;
          try {
            await this.app.vault.modify(file, remoteNote.content);
            this.setMeta(file.path, file.stat.mtime, remoteNote.mtimeMs, file.stat.size, remoteNote.hash || null);
            await this.saveSettings();
            new Notice(`⬇️ 已从服务端拉取更新「${file.name}」`);
          } finally {
            this.isApplyingRemote = false;
          }
        } else {
          const ok = await this.pushNote(file, false, false);
          if (ok) new Notice(`⬆️ 已推送「${file.name}」至服务端与 WebDAV`);
        }
      } else {
        const treeData = await this.api('/api/tree?scope=all');
        const { files: remoteFiles } = this.flattenRemoteTree(treeData.tree);
        const rf = remoteFiles.get(file.path);
        if (!rf) {
          if (!canWrite) {
            new Notice(`🔒 服务端无「${file.name}」，且当前账号无写入权限`);
            return;
          }
          await this.uploadBinaryFile(file, false);
          await this.saveSettings();
          new Notice(`⬆️ 已上传文件「${file.name}」并触发 WebDAV 同步`);
          return;
        }
        const meta = this.settings.syncedMeta[file.path];
        const localChanged = meta ? (Math.abs(file.stat.mtime - meta.lm) > 2000 || file.stat.size !== meta.sz) : (file.stat.size !== rf.size && file.stat.mtime > rf.mtimeMs);
        const remoteChanged = meta ? (Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz) : (file.stat.size !== rf.size && rf.mtimeMs >= file.stat.mtime);
        if (!localChanged && !remoteChanged) {
          new Notice(`✅ 「${file.name}」已是最新，无需同步`);
        } else if (canWrite && localChanged && !remoteChanged) {
          await this.uploadBinaryFile(file, false);
          await this.saveSettings();
          new Notice(`⬆️ 已上传更新「${file.name}」至服务端与 WebDAV`);
        } else {
          const buf = await this.fetchAssetBuffer(file.path);
          if (buf) {
            this.isApplyingRemote = true;
            try {
              await this.app.vault.modifyBinary(file, buf);
              this.setMeta(file.path, file.stat.mtime, rf.mtimeMs, rf.size);
              await this.saveSettings();
              new Notice(`⬇️ 已从服务端拉取更新「${file.name}」`);
            } finally {
              this.isApplyingRemote = false;
            }
          }
        }
      }
    } catch (err) {
      new Notice(`❌ 同步「${file.name}」失败: ${err.message}`);
    }
  }

  async syncFolderBidirectional(folder) {
    if (!(folder instanceof TFolder)) return;
    if (folder.path === '/' || folder.path === '') return this.syncNow(false);
    if (this.isIgnoredPath(folder.path)) return;
    if (!(await this.ensureLoggedIn(false))) return;
    const prefix = folder.path;
    const canWriteFolder = this.canWritePath(prefix, true);
    let createdDirs = 0;
    let uploaded = 0;
    let pulled = 0;
    let skippedNoPerm = 0;
    let failed = 0;

    new Notice(`🔄 正在双向同步文件夹「${folder.name}」...`);
    try {
      if (this.user.role === 'admin' || this.user.role === 'editor') {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      const treeData = await this.api('/api/tree?scope=all');
      const { folders: allRemoteFolders, files: allRemoteFiles } = this.flattenRemoteTree(treeData.tree);
      const remoteFolders = new Set(Array.from(allRemoteFolders).filter(d => d === prefix || d.startsWith(prefix + '/')));
      const remoteFiles = new Map();
      for (const [k, v] of allRemoteFiles.entries()) {
        if (k.startsWith(prefix + '/')) remoteFiles.set(k, v);
      }

      const { folders: localFolders, files: localFiles } = this.collectLocalItemsUnder(folder);

      // 1. Push local folders missing on server
      localFolders.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      for (const d of localFolders) {
        if (remoteFolders.has(d.path)) continue;
        if (!this.canWritePath(d.path, true)) { skippedNoPerm++; continue; }
        try {
          await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: d.path, skipSync: true }) });
          createdDirs++;
        } catch {
          failed++;
        }
      }

      // 2. Push missing or locally changed files (both .md and binary/images)
      for (const f of localFiles) {
        const rf = remoteFiles.get(f.path);
        const canWriteF = this.canWritePath(f.path, false);
        const meta = this.settings.syncedMeta[f.path];
        if (!rf) {
          if (!canWriteF) { skippedNoPerm++; continue; }
          try {
            if (f.extension === 'md') {
              const ok = await this.pushNote(f, true, true);
              if (ok) uploaded++;
            } else {
              await this.uploadBinaryFile(f, true);
              uploaded++;
            }
          } catch (err) {
            failed++;
            new Notice(`上传失败「${f.name}」: ${err.message}`);
          }
        } else {
          const localChanged = meta ? (Math.abs(f.stat.mtime - meta.lm) > 2000 || f.stat.size !== meta.sz) : (f.stat.mtime > rf.mtimeMs + 2000);
          const remoteChanged = meta ? (Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz) : (rf.mtimeMs > f.stat.mtime + 2000);
          if (canWriteF && localChanged && !remoteChanged) {
            try {
              if (f.extension === 'md') {
                const ok = await this.pushNote(f, false, true);
                if (ok) uploaded++;
              } else {
                await this.uploadBinaryFile(f, true);
                uploaded++;
              }
            } catch {
              failed++;
            }
          }
        }
      }

      // 3. Pull missing or remotely changed folders & files under this folder
      this.isApplyingRemote = true;
      try {
        for (const dir of Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length)) {
          if (!this.app.vault.getAbstractFileByPath(dir)) {
            await this.ensureFolder(dir);
          }
        }
        for (const [rfPath, rf] of remoteFiles.entries()) {
          const local = this.app.vault.getAbstractFileByPath(rfPath);
          const meta = this.settings.syncedMeta[rfPath];
          const isMd = rfPath.toLowerCase().endsWith('.md');
          const remoteChanged = !meta || Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz;
          if (!(local instanceof TFile)) {
            await this.ensureFolder(getParentDir(rfPath));
            if (isMd) {
              const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
              pulled++;
            } else {
              const buf = await this.fetchAssetBuffer(rfPath);
              if (buf) {
                const created = await this.app.vault.createBinary(rfPath, buf);
                this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size);
                pulled++;
              }
            }
          } else {
            const localChanged = !meta || Math.abs(local.stat.mtime - meta.lm) > 2000 || local.stat.size !== meta.sz;
            if (remoteChanged && !localChanged) {
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText !== noteData.content) {
                  await this.app.vault.modify(local, noteData.content);
                  pulled++;
                }
                this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null);
              } else {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size);
                  pulled++;
                }
              }
            }
          }
        }
      } finally {
        this.isApplyingRemote = false;
      }

      if (canWriteFolder && (createdDirs > 0 || uploaded > 0)) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      await this.saveSettings();
      const extra = [];
      if (skippedNoPerm > 0) extra.push(`无权限跳过 ${skippedNoPerm} 项`);
      if (failed > 0) extra.push(`失败 ${failed} 项`);
      new Notice(`✅ 文件夹「${folder.name}」同步完成（新建目录 ${createdDirs}，上传 ${uploaded}，拉取 ${pulled}${extra.length ? '，' + extra.join('，') : ''}）`);
    } catch (err) {
      new Notice(`❌ 同步文件夹「${folder.name}」失败: ${err.message}`);
    }
  }

  onLocalModify(file) {
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
    if (!(file instanceof TFile) || this.isIgnoredPath(file.path)) return;
    if (!this.canWritePath(file.path)) {
      if (file.extension === 'md') {
        new Notice(`🔒 当前账号无权修改「${file.path}」，改动未上传到门户`);
      }
      return;
    }
    if (this.modifyTimers.has(file.path)) clearTimeout(this.modifyTimers.get(file.path));
    this.modifyTimers.set(file.path, setTimeout(async () => {
      this.modifyTimers.delete(file.path);
      if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
      if (file.extension === 'md') {
        await this.pushNote(file, false, false);
        await this.saveSettings();
      } else {
        try {
          await this.uploadBinaryFile(file, false);
          await this.saveSettings();
        } catch (err) {
          new Notice(`上传文件「${file.name}」失败: ${err.message}`);
        }
      }
    }, 1200));
  }

  async pushNote(file, force = false, skipSync = false) {
    if (this.isServerSwitchPending()) return false;
    try {
      const content = await this.app.vault.read(file);
      const baseHash = force ? undefined : this.knownHashes.get(file.path);
      const res = await this.api('/api/note', {
        method: 'PUT',
        body: JSON.stringify({ path: file.path, content, baseHash, force, skipSync })
      });
      this.setMeta(file.path, file.stat.mtime, res.mtimeMs || Date.now(), res.size != null ? res.size : file.stat.size, res.hash || null);
      return true;
    } catch (err) {
      if (err.status === 409 && err.data && err.data.serverContent != null) {
        new ConflictModal(this.app, file.path, err.data.serverContent, async choice => {
          if (choice === 'force') {
            const ok = await this.pushNote(file, true, false);
            if (ok) {
              await this.saveSettings();
              new Notice('✅ 已强制覆盖服务器版本');
            }
          } else {
            this.isApplyingRemote = true;
            try {
              await this.app.vault.modify(file, err.data.serverContent);
              this.setMeta(file.path, file.stat.mtime, err.data.serverMtimeMs || Date.now(), file.stat.size, err.data.serverHash || null);
              await this.saveSettings();
              new Notice('✅ 已恢复为服务器最新版本');
            } finally {
              this.isApplyingRemote = false;
            }
          }
        }).open();
        return false;
      } else {
        new Notice('上传笔记失败: ' + err.message);
        return false;
      }
    }
  }

  onLocalCreate(file) {
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path)) return;
    this.pendingCreates.add(file.path);
    if (!this.createFirstQueuedAt) this.createFirstQueuedAt = Date.now();
    if (this.createFlushTimer) clearTimeout(this.createFlushTimer);
    const elapsed = Date.now() - this.createFirstQueuedAt;
    const wait = elapsed >= 2500 ? 100 : 800;
    this.createFlushTimer = setTimeout(() => {
      this.createFlushTimer = null;
      this.createFirstQueuedAt = 0;
      this.flushPendingCreates();
    }, wait);
  }

  async flushPendingCreates() {
    if (this.flushingCreates || this.pendingCreates.size === 0) return;
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) {
      this.pendingCreates.clear();
      return;
    }
    this.flushingCreates = true;
    const batchPaths = Array.from(this.pendingCreates);
    this.pendingCreates.clear();

    const folderMap = new Map();
    const fileMap = new Map();
    for (const p of batchPaths) {
      const af = this.app.vault.getAbstractFileByPath(p);
      if (!af) continue;
      const { folders, files } = this.collectLocalItemsUnder(af);
      for (const d of folders) folderMap.set(d.path, d);
      for (const f of files) fileMap.set(f.path, f);
    }

    let okFolders = 0;
    let okMd = 0;
    let okBin = 0;
    let skipped = 0;
    let failed = 0;
    let lastError = '';

    try {
      const sortedFolders = Array.from(folderMap.values()).sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      for (const d of sortedFolders) {
        if (!this.canWritePath(d.path, true)) { skipped++; continue; }
        try {
          await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: d.path, skipSync: true }) });
          okFolders++;
        } catch (err) {
          failed++;
          lastError = err.message;
        }
      }

      const allFiles = Array.from(fileMap.values());
      for (const f of allFiles) {
        if (!this.canWritePath(f.path, false)) { skipped++; continue; }
        try {
          if (f.extension === 'md') {
            const ok = await this.pushNote(f, true, true);
            if (ok) okMd++;
          } else {
            await this.uploadBinaryFile(f, true);
            okBin++;
          }
        } catch (err) {
          failed++;
          lastError = err.message;
        }
      }

      if (okFolders > 0 || okMd > 0 || okBin > 0) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
        await this.saveSettings();
      }

      const total = okFolders + okMd + okBin;
      if (total > 1 || okBin > 0 || failed > 0 || skipped > 0) {
        const parts = [];
        if (okFolders > 0) parts.push(`文件夹 ${okFolders} 个`);
        if (okMd > 0) parts.push(`笔记 ${okMd} 篇`);
        if (okBin > 0) parts.push(`图片/附件 ${okBin} 个`);
        if (skipped > 0) parts.push(`无权限跳过 ${skipped} 项`);
        if (failed > 0) parts.push(`失败 ${failed} 项${lastError ? `(${lastError})` : ''}`);
        new Notice(`📤 自动同步新建/拖入内容：${parts.join('、')}`);
      }
    } finally {
      this.flushingCreates = false;
      if (this.pendingCreates.size > 0) {
        this.createFlushTimer = setTimeout(() => this.flushPendingCreates(), 300);
      }
    }
  }

  async onLocalDelete(file) {
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(file.path, isDir)) {
      new Notice(`🔒 当前账号无权删除「${file.path}」，服务器保留原文件`);
      return;
    }
    try {
      await this.api(`/api/note?path=${encodeURIComponent(file.path)}`, { method: 'DELETE' });
      this.deleteMetaByPrefix(file.path);
      await this.saveSettings();
    } catch (err) {
      new Notice(`删除同步失败「${file.path}」: ${err.message}`);
    }
  }

  async onLocalRename(file, oldPath) {
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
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
      this.renameMetaByPrefix(oldPath, file.path);
      await this.saveSettings();
    } catch (err) {
      new Notice(`移动/重命名同步失败: ${err.message}`);
    }
  }
};
