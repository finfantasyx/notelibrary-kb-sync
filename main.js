'use strict';

const { Plugin, PluginSettingTab, Setting, Modal, Notice, TFile, TFolder, Platform, requestUrl } = require('obsidian');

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
  lastSyncRev: null,
  pendingConflicts: {},
  pendingFailures: {},
  syncedMeta: {}
};

const SOURCE_LABELS = {
  web: 'Web',
  webdav: 'WebDAV',
  obsidian: 'Obsidian',
  'obsidian-mobile': 'Obsidian 手机端',
  'obsidian-desktop': 'Obsidian 桌面端'
};

function getClientSource() {
  try {
    if (typeof Platform !== 'undefined' && Platform && Platform.isMobile) return 'obsidian-mobile';
  } catch {}
  return 'obsidian-desktop';
}

function formatSourceLabel(src) {
  return SOURCE_LABELS[src] || (String(src || '').startsWith('obsidian') ? 'Obsidian' : 'Web');
}

function formatHistorySummary(entry) {
  if (!entry) return '无匹配历史记录';
  const revTxt = Number.isInteger(entry.rev) ? `#${entry.rev} ` : '';
  const actTxt = ACTION_LABELS[entry.action] || entry.action;
  const kindTxt = entry.kind === 'folder' ? '文件夹' : '';
  const timeTxt = entry.time ? new Date(entry.time).toLocaleString('zh-CN', { hour12: false }) : '';
  const pathTxt = entry.fromPath ? `${entry.fromPath} → ${entry.path}` : entry.path;
  return `${revTxt}${entry.author || 'system'} · ${actTxt}${kindTxt}「${pathTxt}」· ${timeTxt} (${formatSourceLabel(entry.source)})`;
}

function normalizeVaultPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function getAncestorPaths(relPath) {
  const clean = normalizeVaultPath(relPath);
  if (!clean) return [];
  const parts = clean.split('/').filter(Boolean);
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join('/'));
  }
  return out;
}

class SyncProgressBar {
  constructor(plugin, title, silent = false) {
    this.plugin = plugin;
    this.title = title || '双向同步中';
    this.silent = Boolean(silent);
    this.pct = 0;
    this.lastDetail = '准备中...';
    this.rootEl = null;
    this.titleEl = null;
    this.pctEl = null;
    this.fillEl = null;
    this.detailEl = null;
    this.notice = null;
    this.hideTimer = null;
    this.fadeTimer = null;
    this.closed = false;

    if (this.plugin) {
      if (this.plugin.activeProgressBar && this.plugin.activeProgressBar !== this) {
        this.plugin.activeProgressBar.dispose();
      }
      this.plugin.activeProgressBar = this;
    }

    if (!this.silent) {
      this.mount();
    }
    this.update(0, '准备中...', 0, 0);
  }

  mount() {
    if (this.rootEl) {
      if (this.rootEl.classList) this.rootEl.classList.remove('is-hiding');
      return;
    }
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
        const make = (tag, cls, text) => {
          const el = document.createElement(tag);
          if (cls) el.className = cls;
          if (text !== undefined && text !== null) el.textContent = text;
          return el;
        };
        const root = make('div', 'cskb-floating-progress');
        const head = make('div', 'cskb-progress-head');
        this.titleEl = make('span', 'cskb-progress-title', this.title);
        const right = make('span', 'cskb-progress-right');
        this.pctEl = make('span', 'cskb-progress-pct', `${this.pct}%`);
        right.appendChild(this.pctEl);
        head.appendChild(this.titleEl);
        head.appendChild(right);

        const track = make('div', 'cskb-progress-track');
        this.fillEl = make('div', 'cskb-progress-fill');
        this.fillEl.style.width = `${this.pct}%`;
        track.appendChild(this.fillEl);

        this.detailEl = make('div', 'cskb-progress-detail', this.lastDetail);

        root.appendChild(head);
        root.appendChild(track);
        root.appendChild(this.detailEl);
        document.body.appendChild(root);
        this.rootEl = root;
        return;
      }
    } catch {
      this.rootEl = null;
    }
    // Fallback for environments without document.body
    try {
      this.notice = new Notice('', 600000);
      const host = this.notice && (this.notice.messageEl || this.notice.noticeEl);
      if (host && typeof host.empty === 'function' && typeof host.createDiv === 'function') {
        host.empty();
        const wrap = host.createDiv({ cls: 'cskb-progress-wrap' });
        const head = wrap.createDiv({ cls: 'cskb-progress-head' });
        this.titleEl = head.createSpan({ text: this.title, cls: 'cskb-progress-title' });
        this.pctEl = head.createSpan({ text: `${this.pct}%`, cls: 'cskb-progress-pct' });
        const track = wrap.createDiv({ cls: 'cskb-progress-track' });
        this.fillEl = track.createDiv({ cls: 'cskb-progress-fill' });
        this.detailEl = wrap.createDiv({ text: this.lastDetail, cls: 'cskb-progress-detail' });
      }
    } catch {
      this.notice = null;
    }
  }

  show() {
    this.silent = false;
    this.mount();
    if (this.pctEl) this.pctEl.textContent = `${this.pct}%`;
    if (this.fillEl && this.fillEl.style) this.fillEl.style.width = `${this.pct}%`;
    if (this.detailEl && this.lastDetail) this.detailEl.textContent = this.lastDetail;
  }

  update(percent, detail = '', done = 0, total = 0) {
    if (this.closed) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    this.pct = Math.max(this.pct, clamped);
    if (detail) this.lastDetail = detail;
    if (this.pctEl) this.pctEl.textContent = `${this.pct}%`;
    if (this.fillEl && this.fillEl.style) this.fillEl.style.width = `${this.pct}%`;
    if (this.detailEl && detail) this.detailEl.textContent = detail;
    if (this.plugin && typeof this.plugin.setSyncStatusProgress === 'function') {
      const countTxt = total > 0 ? ` (${done}/${total})` : '';
      this.plugin.setSyncStatusProgress(`同步中 ${this.pct}%${countTxt}`);
    }
  }

  finish(summary, level = 'done') {
    if (this.closed) return;
    this.closed = true;
    this.pct = 100;
    if (summary) this.lastDetail = summary;
    if (this.plugin && typeof this.plugin.setSyncStatusProgress === 'function') {
      this.plugin.setSyncStatusProgress(null);
    }
    if (this.pctEl) this.pctEl.textContent = '100%';
    if (this.fillEl) {
      if (this.fillEl.style) this.fillEl.style.width = '100%';
      if (this.fillEl.classList) {
        this.fillEl.classList.remove('is-done', 'is-warn', 'is-error');
        this.fillEl.classList.add(level === 'error' ? 'is-error' : (level === 'warn' ? 'is-warn' : 'is-done'));
      }
    }
    if (this.titleEl) {
      this.titleEl.textContent = level === 'error' ? '❌ 同步失败' : (level === 'warn' ? '⚠️ 同步完成（有待处理项）' : '✅ 同步完成');
    }
    if (this.detailEl && summary) this.detailEl.textContent = summary;

    // Keep completion visible for 10 seconds before fading out & removing
    if (this.rootEl) {
      if (this.hideTimer) clearTimeout(this.hideTimer);
      if (this.fadeTimer) clearTimeout(this.fadeTimer);
      this.hideTimer = setTimeout(() => {
        this.hideTimer = null;
        if (this.rootEl && this.rootEl.classList) this.rootEl.classList.add('is-hiding');
        this.fadeTimer = setTimeout(() => this.dispose(), 300);
      }, 10000);
    } else if (this.notice) {
      if (this.hideTimer) clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => this.dispose(), 10000);
    } else if (!this.silent && summary) {
      new Notice(summary, 10000);
    }
  }

  dispose() {
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    if (this.fadeTimer) { clearTimeout(this.fadeTimer); this.fadeTimer = null; }
    if (this.rootEl && this.rootEl.parentNode) {
      try { this.rootEl.parentNode.removeChild(this.rootEl); } catch {}
    }
    this.rootEl = null;
    if (this.notice && typeof this.notice.hide === 'function') {
      try { this.notice.hide(); } catch {}
    }
    this.notice = null;
    if (this.plugin && this.plugin.activeProgressBar === this) {
      this.plugin.activeProgressBar = null;
    }
  }
}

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

const HISTORY_ACTION_META = {
  create: { label: '新建', icon: '✚', cls: 'is-create' },
  edit: { label: '编辑', icon: '✎', cls: 'is-edit' },
  sync: { label: '同步', icon: '⇄', cls: 'is-sync' },
  backup: { label: '备份', icon: '▣', cls: 'is-backup' },
  restore: { label: '恢复', icon: '↺', cls: 'is-restore' },
  delete: { label: '删除', icon: '✖', cls: 'is-delete' },
  rename: { label: '重命名', icon: '➜', cls: 'is-move' },
  move: { label: '移动', icon: '➜', cls: 'is-move' }
};

function formatHistoryDate(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function compareHistoryChrono(a, b) {
  const ar = Number.isInteger(a.rev) ? a.rev : null;
  const br = Number.isInteger(b.rev) ? b.rev : null;
  if (ar !== null && br !== null && ar !== br) return ar - br;
  return new Date(a.time).getTime() - new Date(b.time).getTime();
}

function isTextDiffableEntry(entry) {
  if (!entry || entry.kind === 'folder') return false;
  if (entry.action === 'delete' || entry.action === 'move' || entry.action === 'rename') return false;
  return true;
}

function computeInlineDiffSegments(oldLine, newLine) {
  let pre = 0;
  const minLen = Math.min(oldLine.length, newLine.length);
  while (pre < minLen && oldLine[pre] === newLine[pre]) pre++;
  let oldEnd = oldLine.length;
  let newEnd = newLine.length;
  while (oldEnd > pre && newEnd > pre && oldLine[oldEnd - 1] === newLine[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return {
    oldParts: [
      { text: oldLine.slice(0, pre), hl: false },
      { text: oldLine.slice(pre, oldEnd), hl: oldEnd > pre },
      { text: oldLine.slice(oldEnd), hl: false }
    ],
    newParts: [
      { text: newLine.slice(0, pre), hl: false },
      { text: newLine.slice(pre, newEnd), hl: newEnd > pre },
      { text: newLine.slice(newEnd), hl: false }
    ]
  };
}

function computeSvnDiff(oldText, newText) {
  const a = String(oldText || '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText || '').replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops = [];

  for (let i = 0; i < prefix; i++) ops.push({ type: 'eq', oldNo: i + 1, newNo: i + 1, text: a[i] });

  const m = midA.length;
  const n = midB.length;
  if (m === 0) {
    for (let j = 0; j < n; j++) ops.push({ type: 'add', oldNo: null, newNo: prefix + j + 1, text: midB[j] });
  } else if (n === 0) {
    for (let i = 0; i < m; i++) ops.push({ type: 'del', oldNo: prefix + i + 1, newNo: null, text: midA[i] });
  } else if (m * n <= 400000) {
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'eq', oldNo: prefix + i + 1, newNo: prefix + j + 1, text: midA[i] });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', oldNo: prefix + i + 1, newNo: null, text: midA[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldNo: null, newNo: prefix + j + 1, text: midB[j] });
        j++;
      }
    }
    while (i < m) { ops.push({ type: 'del', oldNo: prefix + i + 1, newNo: null, text: midA[i] }); i++; }
    while (j < n) { ops.push({ type: 'add', oldNo: null, newNo: prefix + j + 1, text: midB[j] }); j++; }
  } else {
    for (let i = 0; i < m; i++) ops.push({ type: 'del', oldNo: prefix + i + 1, newNo: null, text: midA[i] });
    for (let j = 0; j < n; j++) ops.push({ type: 'add', oldNo: null, newNo: prefix + j + 1, text: midB[j] });
  }

  for (let k = 0; k < suffix; k++) {
    ops.push({ type: 'eq', oldNo: a.length - suffix + k + 1, newNo: b.length - suffix + k + 1, text: a[a.length - suffix + k] });
  }

  let added = 0;
  let deleted = 0;
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === 'del') {
      const delStart = idx;
      while (idx < ops.length && ops[idx].type === 'del') { deleted++; idx++; }
      const addStart = idx;
      while (idx < ops.length && ops[idx].type === 'add') { added++; idx++; }
      const pairs = Math.min(addStart - delStart, idx - addStart);
      for (let p = 0; p < pairs; p++) {
        const seg = computeInlineDiffSegments(ops[delStart + p].text, ops[addStart + p].text);
        ops[delStart + p].parts = seg.oldParts;
        ops[addStart + p].parts = seg.newParts;
      }
    } else {
      if (ops[idx].type === 'add') added++;
      idx++;
    }
  }
  return { ops, added, deleted };
}

class ConflictModal extends Modal {
  constructor(plugin, conflict, onDone) {
    super(plugin.app);
    this.plugin = plugin;
    this.conflict = conflict;
    this.onDone = onDone;
  }

  onOpen() {
    this.modalEl.style.maxWidth = '92vw';
    this.modalEl.style.width = '680px';
    const { contentEl } = this;
    contentEl.empty();

    const c = this.conflict || {};
    const cType = c.conflictType || 'target_modified';
    const targetPath = c.targetPath || c.conflictPath || '';
    const conflictPath = c.conflictPath || targetPath;
    const isFolderConflict = cType === 'parent_deleted' || cType === 'parent_moved' || cType === 'folder_modified' || (c.serverEntry && c.serverEntry.kind === 'folder');
    const localPaths = Array.isArray(c.localPaths) && c.localPaths.length > 0 ? c.localPaths : [targetPath];

    contentEl.createEl('h3', { text: '⚠️ 检测到版本冲突' });
    contentEl.createEl('p', {
      text: c.message || `路径「${conflictPath}」在服务器日志中有更新，请结合版本历史决定处理方式：`
    });

    const metaBox = contentEl.createDiv({ cls: 'cskb-switch-warning' });
    metaBox.createDiv({ text: `服务器最新历史：${formatHistorySummary(c.serverEntry)}` });
    metaBox.createDiv({
      text: `受影响的本地项 (${localPaths.length})：${localPaths.slice(0, 8).join('、')}${localPaths.length > 8 ? ` 等共 ${localPaths.length} 项` : ''}`,
      cls: 'cskb-muted',
      attr: { style: 'margin-top:4px;word-break:break-all;' }
    });

    if (c.serverContent != null) {
      contentEl.createDiv({ text: '服务器最新版内容预览：', cls: 'cskb-muted', attr: { style: 'margin-bottom:4px;' } });
      const preview = contentEl.createEl('pre', { cls: 'cskb-pane-content' });
      preview.style.maxHeight = '200px';
      preview.style.border = '1px solid var(--background-modifier-border)';
      preview.style.marginBottom = '12px';
      preview.textContent = c.serverContent;
    }

    const btnRow = contentEl.createDiv({ cls: 'cskb-controls', attr: { style: 'margin-top:10px;' } });
    const btnHistory = btnRow.createEl('button', { text: '📜 打开版本管理 / 历史记录', cls: 'mod-cta' });
    btnHistory.onclick = () => {
      this.close();
      new HistoryModal(this.plugin, 'target', conflictPath, {
        includeDescendants: isFolderConflict,
        conflict: c,
        onConflictResolved: () => { if (typeof this.onDone === 'function') this.onDone(); }
      }).open();
    };

    const serverLabel = cType === 'parent_deleted' || cType === 'target_deleted'
      ? '采用服务器最新操作（清理本地冲突项）'
      : cType === 'parent_moved' || cType === 'target_moved'
        ? '采用服务器最新操作（跟随移动/重命名）'
        : cType === 'folder_modified'
          ? '保留并拉取服务器最新文件夹'
          : '采用服务器最新版';
    const btnServer = btnRow.createEl('button', { text: serverLabel });
    btnServer.onclick = async () => {
      this.close();
      await this.plugin.resolveConflictUseServer(c);
      if (typeof this.onDone === 'function') this.onDone();
    };

    const localLabel = cType === 'folder_modified'
      ? '强制按本地删除服务器文件夹'
      : cType === 'parent_deleted' || cType === 'parent_moved'
        ? '以本地为准强行重建并上传为新版本'
        : '强制以本地版本上传为新版本';
    const btnForce = btnRow.createEl('button', { text: localLabel, cls: 'mod-warning' });
    btnForce.onclick = async () => {
      this.close();
      await this.plugin.resolveConflictForceLocal(c);
      if (typeof this.onDone === 'function') this.onDone();
    };

    if ((cType === 'target_modified' || cType === 'target_exists') && !isFolderConflict && localPaths.length === 1) {
      const btnCopy = btnRow.createEl('button', { text: '另存为本地冲突副本' });
      btnCopy.onclick = async () => {
        this.close();
        await this.plugin.resolveConflictSaveCopy(c);
        if (typeof this.onDone === 'function') this.onDone();
      };
    }

    const btnLater = btnRow.createEl('button', { text: '暂不处理' });
    btnLater.onclick = () => this.close();
  }
}

class SyncIssuesModal extends Modal {
  constructor(plugin, opts = {}) {
    super(plugin.app);
    this.plugin = plugin;
    this.initialFocusKeys = Array.isArray(opts.focusKeys) && opts.focusKeys.length > 0 ? new Set(opts.focusKeys) : null;
    this.onDone = opts.onDone || null;
    this.selectedKeys = new Set();
    this.busy = false;
  }

  getIssues() {
    return this.plugin.getAllSyncIssues();
  }

  onOpen() {
    try {
      if (this.modalEl && this.modalEl.style) {
        this.modalEl.style.maxWidth = '94vw';
        this.modalEl.style.width = '760px';
      }
      const { contentEl } = this;
      contentEl.empty();

      const issues = this.getIssues();
      if (this.selectedKeys.size === 0) {
        for (const it of issues) {
          if (!this.initialFocusKeys || this.initialFocusKeys.has(it.issueKey)) {
            this.selectedKeys.add(it.issueKey);
          }
        }
      } else {
        const valid = new Set(issues.map(i => i.issueKey));
        for (const k of Array.from(this.selectedKeys)) {
          if (!valid.has(k)) this.selectedKeys.delete(k);
        }
      }

      contentEl.createEl('h3', { text: '⚠️ 同步失败与版本冲突处理' });
      if (issues.length === 0) {
        contentEl.createEl('p', { text: '✅ 当前没有待处理的同步失败或版本冲突。', cls: 'cskb-muted' });
        const btnClose = contentEl.createEl('button', { text: '关闭', cls: 'mod-cta' });
        btnClose.onclick = () => this.close();
        return;
      }

      contentEl.createEl('p', {
        text: `共 ${issues.length} 项需要处理。请勾选要处理的条目，然后选择「还原到服务器版本」或「强制更新替换服务器版本为新版本」。`,
        cls: 'cskb-muted'
      });

      const toolRow = contentEl.createDiv({ cls: 'cskb-issue-toolbar' });
      const selectAllLabel = toolRow.createEl('label', { cls: 'cskb-controls', attr: { style: 'cursor:pointer;font-size:12.5px;' } });
      const chkAll = selectAllLabel.createEl('input', { type: 'checkbox' });
      const countSpan = toolRow.createSpan({ cls: 'cskb-muted' });

      const listEl = contentEl.createDiv({ cls: 'cskb-issue-list' });
      const rowCheckboxes = [];
      const syncSelectState = () => {
        chkAll.checked = issues.length > 0 && this.selectedKeys.size === issues.length;
        chkAll.indeterminate = this.selectedKeys.size > 0 && this.selectedKeys.size < issues.length;
        countSpan.textContent = `已选 ${this.selectedKeys.size} / ${issues.length} 项`;
      };

      chkAll.onchange = () => {
        this.selectedKeys.clear();
        if (chkAll.checked) {
          for (const it of issues) this.selectedKeys.add(it.issueKey);
        }
        for (const cb of rowCheckboxes) cb.checked = chkAll.checked;
        syncSelectState();
      };

      const opLabels = { push: '上传', pull: '拉取', mkdir: '建目录', delete: '删除', move: '移动' };
      for (const it of issues) {
        const row = listEl.createDiv({ cls: 'cskb-issue-row' });
        const head = row.createDiv({ cls: 'cskb-issue-head' });
        const cb = head.createEl('input', { type: 'checkbox' });
        cb.checked = this.selectedKeys.has(it.issueKey);
        cb.onchange = () => {
          if (cb.checked) this.selectedKeys.add(it.issueKey);
          else this.selectedKeys.delete(it.issueKey);
          syncSelectState();
        };
        rowCheckboxes.push(cb);

        const badge = head.createSpan({
          text: it.kind === 'conflict' ? '冲突' : '失败',
          cls: it.kind === 'conflict' ? 'cskb-issue-badge is-conflict' : 'cskb-issue-badge is-failure'
        });
        badge.setAttr('title', it.kind === 'conflict' ? '版本冲突 (409)' : '同步失败');

        const opTag = opLabels[it.action] || it.action || '同步';
        head.createSpan({ text: `[${opTag}]`, cls: 'cskb-muted' });
        head.createSpan({ text: it.conflictPath || it.targetPath, cls: 'cskb-issue-path' });

        const btnHist = head.createEl('button', { text: '📜 历史', cls: 'cskb-issue-mini-btn' });
        btnHist.onclick = () => {
          const isDir = it.conflictType === 'parent_deleted' || it.conflictType === 'parent_moved' || it.conflictType === 'folder_modified' || (it.serverEntry && it.serverEntry.kind === 'folder');
          const cObj = it.kind === 'conflict' ? it.raw : null;
          this.close();
          new HistoryModal(this.plugin, 'target', it.conflictPath || it.targetPath, {
            includeDescendants: isDir,
            conflict: cObj,
            onConflictResolved: () => {
              if (this.plugin.getAllSyncIssues().length > 0) new SyncIssuesModal(this.plugin).open();
            }
          }).open();
        };

        row.createDiv({ text: `原因：${it.reason || '未知错误'}`, cls: 'cskb-issue-reason' });
        if (it.serverEntry) {
          row.createDiv({ text: `服务器历史：${formatHistorySummary(it.serverEntry)}`, cls: 'cskb-muted', attr: { style: 'margin-left:24px;margin-top:2px;' } });
        }
        if (Array.isArray(it.localPaths) && (it.localPaths.length > 1 || (it.localPaths[0] && it.localPaths[0] !== (it.conflictPath || it.targetPath)))) {
          row.createDiv({
            text: `影响文件 (${it.localPaths.length})：${it.localPaths.slice(0, 6).join('、')}${it.localPaths.length > 6 ? ` 等 ${it.localPaths.length} 项` : ''}`,
            cls: 'cskb-muted',
            attr: { style: 'margin-left:24px;margin-top:2px;word-break:break-all;' }
          });
        }
      }
      syncSelectState();

      const btnRow = contentEl.createDiv({ cls: 'cskb-controls', attr: { style: 'margin-top:12px;' } });
      const runBatch = async mode => {
        if (this.busy) return;
        const chosen = issues.filter(it => this.selectedKeys.has(it.issueKey));
        if (chosen.length === 0) {
          new Notice('请先勾选至少一个文件或目录');
          return;
        }
        this.busy = true;
        try {
          await this.plugin.resolveSyncIssuesBatch(chosen, mode);
        } finally {
          this.busy = false;
        }
        if (this.plugin.getAllSyncIssues().length > 0) {
          this.initialFocusKeys = null;
          this.selectedKeys.clear();
          this.onOpen();
        } else {
          this.close();
          if (typeof this.onDone === 'function') this.onDone();
        }
      };

      const btnServer = btnRow.createEl('button', { text: '还原到服务器版本', cls: 'mod-cta' });
      btnServer.onclick = () => runBatch('server');

      const btnForce = btnRow.createEl('button', { text: '强制更新替换服务器版本为新版本', cls: 'mod-warning' });
      btnForce.onclick = () => runBatch('force');

      const btnAllHist = btnRow.createEl('button', { text: '📜 全库版本管理' });
      btnAllHist.onclick = () => {
        this.close();
        new HistoryModal(this.plugin, 'all', '').open();
      };

      const btnLater = btnRow.createEl('button', { text: '暂不处理' });
      btnLater.onclick = () => this.close();
    } catch (err) {
      console.error('SyncIssuesModal open error:', err);
      new Notice('打开同步异常界面失败: ' + err.message);
    }
  }
}

class ConflictListModal extends SyncIssuesModal {}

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
  constructor(plugin, initialScope, notePath, opts = {}) {
    super(plugin.app);
    this.plugin = plugin;
    this.historyScope = initialScope === 'target' && notePath ? 'target' : (initialScope === 'note' && notePath ? 'note' : 'all');
    this.notePath = notePath || '';
    this.includeDescendants = Boolean(opts.includeDescendants);
    this.conflict = opts.conflict || null;
    this.onConflictResolved = opts.onConflictResolved || null;
    this.activeItem = null;
    this.viewMode = 'raw'; // 'raw' | 'prev' | 'pick' | 'diff'
    this.allVersions = [];
    this.compareVersions = [];
    this.selectedCompareId = '';
    this.fileVersionsCache = new Map();
    this.contentCache = new Map();
    this.isMaximized = false;
    this.isListCollapsed = false;
    this.cleanupResize = null;
  }

  onOpen() {
    try {
      if (this.modalEl && this.modalEl.classList) {
        this.modalEl.classList.add('cskb-history-modal');
      }
      const { contentEl } = this;
      contentEl.empty();
      if (contentEl.classList) {
        contentEl.classList.add('cskb-history-content');
      }

      const header = contentEl.createDiv({ cls: 'cskb-modal-header' });
      this.headingEl = header.createEl('h3', { text: '📜 历史记录与版本回溯', attr: { style: 'margin:0;' } });

      const controls = header.createDiv({ cls: 'cskb-controls' });
      this.btnAll = controls.createEl('button', { text: '全库操作' });
      this.btnNote = controls.createEl('button', { text: this.includeDescendants ? '当前冲突目录' : '当前文档' });
      if (!this.notePath) this.btnNote.style.display = 'none';

      const hideLabel = controls.createEl('label', { cls: 'cskb-controls', attr: { style: 'font-size:12px;cursor:pointer;' } });
      this.chkHideBackup = hideLabel.createEl('input', { type: 'checkbox' });
      this.chkHideBackup.checked = !!this.plugin.settings.hideBackupHistory;
      hideLabel.createSpan({ text: '隐藏备份记录' });

      this.btnToggleList = controls.createEl('button', {
        text: '◀ 收起列表',
        attr: { title: '收起或展开左侧版本列表，扩大对比区域' }
      });
      this.btnMaximize = controls.createEl('button', {
        text: '⛶ 最大化',
        attr: { title: '最大化 / 还原历史回溯窗口' }
      });

      this.btnToggleList.onclick = () => {
        this.isListCollapsed = !this.isListCollapsed;
        if (this.leftPane && this.leftPane.classList) {
          this.leftPane.classList.toggle('is-collapsed', this.isListCollapsed);
        }
        if (this.resizerEl) {
          this.resizerEl.style.display = this.isListCollapsed ? 'none' : '';
        }
        this.btnToggleList.textContent = this.isListCollapsed ? '▶ 展开列表' : '◀ 收起列表';
      };

      this.btnMaximize.onclick = () => {
        this.isMaximized = !this.isMaximized;
        if (this.modalEl) {
          if (this.isMaximized) {
            this.savedSize = {
              width: this.modalEl.style.width || '',
              height: this.modalEl.style.height || ''
            };
            this.modalEl.style.width = '';
            this.modalEl.style.height = '';
          } else if (this.savedSize) {
            this.modalEl.style.width = this.savedSize.width;
            this.modalEl.style.height = this.savedSize.height;
          }
          if (this.modalEl.classList) {
            this.modalEl.classList.toggle('is-maximized', this.isMaximized);
          }
        }
        this.btnMaximize.textContent = this.isMaximized ? '🗗 还原' : '⛶ 最大化';
      };

      this.chkHideBackup.onchange = async () => {
        this.plugin.settings.hideBackupHistory = this.chkHideBackup.checked;
        await this.plugin.saveSettings();
        this.fileVersionsCache.clear();
        this.loadList();
      };
      this.btnAll.onclick = () => {
        this.historyScope = 'all';
        this.loadList();
      };
      this.btnNote.onclick = () => {
        if (!this.notePath) return;
        this.historyScope = this.includeDescendants ? 'target' : 'note';
        this.loadList();
      };

      if (this.conflict) {
        const cBar = contentEl.createDiv({ cls: 'cskb-switch-warning' });
        cBar.createDiv({ text: `⚠️ 关联冲突：${this.conflict.message || this.conflict.conflictPath}`, attr: { style: 'font-weight:600;' } });
        const cBtns = cBar.createDiv({ cls: 'cskb-controls', attr: { style: 'margin-top:6px;' } });
        const btnUseServer = cBtns.createEl('button', { text: '还原到服务器最新操作' });
        btnUseServer.onclick = async () => {
          await this.plugin.resolveConflictUseServer(this.conflict);
          this.close();
          if (typeof this.onConflictResolved === 'function') this.onConflictResolved();
        };
        const btnForceLocal = cBtns.createEl('button', { text: '强制更新替换服务器版本为新版本', cls: 'mod-warning' });
        btnForceLocal.onclick = async () => {
          await this.plugin.resolveConflictForceLocal(this.conflict);
          this.close();
          if (typeof this.onConflictResolved === 'function') this.onConflictResolved();
        };
      }

      const layout = contentEl.createDiv({ cls: 'cskb-history-layout' });
      const leftPane = layout.createDiv({ cls: 'cskb-history-left' });
      this.leftPane = leftPane;

      const filterBar = leftPane.createDiv({ cls: 'cskb-history-filter' });
      this.filterInput = filterBar.createEl('input', {
        type: 'search',
        attr: { placeholder: '筛选：版本号 / 作者 / 操作 / 路径' }
      });
      const dateRow = filterBar.createDiv({ cls: 'cskb-history-daterow' });
      const fromLbl = dateRow.createEl('label', { text: '起始 ' });
      this.dateFromInput = fromLbl.createEl('input', { type: 'date' });
      const toLbl = dateRow.createEl('label', { text: '结束 ' });
      this.dateToInput = toLbl.createEl('input', { type: 'date' });
      const btnReset = dateRow.createEl('button', { text: '重置', cls: 'cskb-issue-mini-btn' });

      const rerender = () => this.renderTable();
      this.filterInput.oninput = rerender;
      this.dateFromInput.onchange = rerender;
      this.dateToInput.onchange = rerender;
      btnReset.onclick = () => {
        this.filterInput.value = '';
        this.dateFromInput.value = '';
        this.dateToInput.value = '';
        this.renderTable();
      };

      this.listEl = leftPane.createDiv({ cls: 'cskb-history-list' });
      this.countBar = leftPane.createDiv({ text: '共 0 条', cls: 'cskb-history-count' });

      const resizerEl = layout.createDiv({ cls: 'cskb-history-resizer', attr: { title: '拖动调整左侧列表与右侧对比区宽度' } });
      this.resizerEl = resizerEl;
      if (typeof resizerEl.addEventListener === 'function' && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        let dragging = false;
        let startX = 0;
        let startW = 370;
        const onMove = ev => {
          if (!dragging) return;
          const totalW = layout.getBoundingClientRect ? layout.getBoundingClientRect().width : 1000;
          const minW = 220;
          const maxW = Math.max(minW, Math.floor(totalW * 0.68));
          const nextW = Math.min(maxW, Math.max(minW, startW + (ev.clientX - startX)));
          leftPane.style.width = `${nextW}px`;
        };
        const onUp = () => {
          if (!dragging) return;
          dragging = false;
          if (resizerEl.classList) resizerEl.classList.remove('is-dragging');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        const onDown = ev => {
          dragging = true;
          startX = ev.clientX;
          startW = leftPane.getBoundingClientRect ? leftPane.getBoundingClientRect().width : 370;
          if (resizerEl.classList) resizerEl.classList.add('is-dragging');
          if (ev.preventDefault) ev.preventDefault();
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        };
        resizerEl.addEventListener('pointerdown', onDown);
        this.cleanupResize = () => {
          resizerEl.removeEventListener('pointerdown', onDown);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
      }

      const pane = layout.createDiv({ cls: 'cskb-history-pane' });
      const bar = pane.createDiv({ cls: 'cskb-pane-bar' });
      this.metaEl = bar.createSpan({ text: '请选择左侧一条历史记录', cls: 'cskb-muted' });

      const paneBtns = bar.createDiv({ cls: 'cskb-controls' });
      this.btnRaw = paneBtns.createEl('button', { text: '原文' });
      this.btnPrev = paneBtns.createEl('button', { text: '对比上一版' });
      this.btnPick = paneBtns.createEl('button', { text: '对比选定版' });
      this.compareSelect = paneBtns.createEl('select', { cls: 'cskb-compare-select' });
      this.btnDiff = paneBtns.createEl('button', { text: '对比当前版' });
      const wrapLabel = paneBtns.createEl('label', { cls: 'cskb-controls', attr: { style: 'font-size:12px;cursor:pointer;' } });
      this.chkWrap = wrapLabel.createEl('input', { type: 'checkbox' });
      this.chkWrap.checked = false;
      wrapLabel.createSpan({ text: '自动换行' });
      this.chkWrap.onchange = () => {
        const on = !!this.chkWrap.checked;
        if (this.diffViewEl && this.diffViewEl.classList) this.diffViewEl.classList.toggle('is-wrap', on);
        if (this.contentPre && this.contentPre.classList) this.contentPre.classList.toggle('is-wrap', on);
      };
      this.btnRestore = paneBtns.createEl('button', { text: '恢复此版本', cls: 'mod-cta' });
      this.btnRaw.style.display = 'none';
      this.btnPrev.style.display = 'none';
      this.btnPick.style.display = 'none';
      this.compareSelect.style.display = 'none';
      this.btnDiff.style.display = 'none';
      this.btnRestore.style.display = 'none';

      this.btnRaw.onclick = () => { this.viewMode = 'raw'; this.renderPane(); };
      this.btnPrev.onclick = () => { this.viewMode = 'prev'; this.renderPane(); };
      this.btnPick.onclick = () => { this.viewMode = 'pick'; this.renderPane(); };
      this.btnDiff.onclick = () => { this.viewMode = 'diff'; this.renderPane(); };
      this.compareSelect.onchange = () => {
        this.selectedCompareId = this.compareSelect.value;
        this.viewMode = 'pick';
        this.renderPane();
      };
      this.btnRestore.onclick = () => this.doRestore();

      this.diffSummaryEl = pane.createDiv({ cls: 'cskb-diff-summary' });
      this.diffSummaryEl.style.display = 'none';
      this.contentPre = pane.createEl('pre', { cls: 'cskb-pane-content' });
      this.diffViewEl = pane.createDiv({ cls: 'cskb-svn-diff' });
      this.diffViewEl.style.display = 'none';
      this.loadList();
    } catch (err) {
      console.error('HistoryModal open error:', err);
      new Notice('打开历史记录窗口失败: ' + err.message);
    }
  }

  onClose() {
    if (typeof this.cleanupResize === 'function') {
      try { this.cleanupResize(); } catch {}
      this.cleanupResize = null;
    }
    if (this.modalEl && this.modalEl.classList) {
      this.modalEl.classList.remove('cskb-history-modal', 'is-maximized');
    }
  }

  getRestoreLabel(entry) {
    if (!entry) return '恢复此版本';
    if (entry.action === 'move' || entry.action === 'rename') return '回退到原路径';
    if (entry.action === 'delete') return entry.kind === 'folder' ? '恢复此文件夹' : '恢复此文件';
    if (entry.action === 'create') return entry.kind === 'folder' ? '回退新建文件夹' : '回退新建文件';
    return '恢复到此版本';
  }

  async fetchDetailCached(id) {
    if (this.contentCache.has(id)) return this.contentCache.get(id);
    const detail = await this.plugin.api(`/api/history/content?id=${encodeURIComponent(id)}`);
    this.contentCache.set(id, detail);
    return detail;
  }

  async fetchComparableVersions(filePath) {
    if (!filePath) return [];
    const hideBackup = this.chkHideBackup && this.chkHideBackup.checked ? '1' : '0';
    const key = `${hideBackup}:${filePath}`;
    if (this.fileVersionsCache.has(key)) return this.fileVersionsCache.get(key);
    let list = [];
    if (this.historyScope === 'note' && filePath === this.notePath) {
      list = this.allVersions.slice();
    } else {
      const data = await this.plugin.api(`/api/history?path=${encodeURIComponent(filePath)}&hideBackup=${hideBackup}`);
      list = data.versions || [];
    }
    const filtered = list.filter(v => v.path === filePath && isTextDiffableEntry(v));
    this.fileVersionsCache.set(key, filtered);
    return filtered;
  }

  getPreviousVersion(entry, versions) {
    if (!entry || !Array.isArray(versions)) return null;
    const sorted = versions.filter(v => v.id !== entry.id).sort((a, b) => compareHistoryChrono(b, a));
    for (const v of sorted) {
      if (compareHistoryChrono(v, entry) < 0) return v;
    }
    return null;
  }

  updateCompareSelect(entry) {
    this.compareSelect.empty();
    const candidates = this.compareVersions.filter(v => v.id !== entry.id);
    if (candidates.length === 0) {
      this.compareSelect.createEl('option', { value: '', text: '（无其他可对比版本）' });
      this.selectedCompareId = '';
      return;
    }
    for (const v of candidates) {
      const revTxt = Number.isInteger(v.rev) ? `#${v.rev}` : '无版本';
      const op = HISTORY_ACTION_META[v.action] || { label: v.action || '操作' };
      this.compareSelect.createEl('option', {
        value: v.id,
        text: `${revTxt} · ${formatHistoryDate(v.time)} · ${v.author || 'system'} (${op.label})`
      });
    }
    if (!candidates.some(v => v.id === this.selectedCompareId)) {
      const prev = this.getPreviousVersion(entry, this.compareVersions);
      this.selectedCompareId = prev ? prev.id : candidates[0].id;
    }
    this.compareSelect.value = this.selectedCompareId;
  }

  getFilteredVersions() {
    const kw = String((this.filterInput && this.filterInput.value) || '').trim().toLowerCase();
    const revExactMatch = kw.match(/^#(\d+)$/);
    const dFrom = this.dateFromInput && this.dateFromInput.value;
    const dTo = this.dateToInput && this.dateToInput.value;
    const fromMs = dFrom ? new Date(`${dFrom}T00:00:00`).getTime() : null;
    const toMs = dTo ? new Date(`${dTo}T23:59:59.999`).getTime() : null;

    return this.allVersions.filter(v => {
      const t = new Date(v.time).getTime();
      if (fromMs !== null && !Number.isNaN(fromMs) && t < fromMs) return false;
      if (toMs !== null && !Number.isNaN(toMs) && t > toMs) return false;
      if (!kw) return true;
      if (revExactMatch) {
        return Number.isInteger(v.rev) && String(v.rev) === revExactMatch[1];
      }
      const op = (HISTORY_ACTION_META[v.action] && HISTORY_ACTION_META[v.action].label) || v.action || '';
      const revStr = Number.isInteger(v.rev) ? `#${v.rev} ${v.rev}` : '';
      const hay = `${revStr} ${v.author || ''} ${op} ${v.path || ''} ${v.fromPath || ''} ${formatHistoryDate(v.time)} ${formatSourceLabel(v.source)}`.toLowerCase();
      return hay.includes(kw);
    });
  }

  renderTable() {
    const filtered = this.getFilteredVersions();
    if (this.countBar) this.countBar.textContent = `显示 ${filtered.length} / ${this.allVersions.length} 条`;
    this.listEl.empty();
    if (filtered.length === 0) {
      this.listEl.createDiv({ text: '暂无符合筛选条件的历史记录。', cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
      return;
    }

    const showPath = this.historyScope === 'all' || this.historyScope === 'target' || filtered.some(v => v.fromPath);
    const table = this.listEl.createEl('table', { cls: 'cskb-history-table' });
    const thead = table.createEl('thead');
    const hRow = thead.createEl('tr');
    hRow.createEl('th', { text: '版本', cls: 'col-rev' });
    hRow.createEl('th', { text: '操作', cls: 'col-op' });
    hRow.createEl('th', { text: '作者', cls: 'col-author' });
    hRow.createEl('th', { text: '日期', cls: 'col-date' });
    if (showPath) hRow.createEl('th', { text: '路径', cls: 'col-path' });

    const tbody = table.createEl('tbody');
    const activeId = this.activeItem && this.activeItem.entry ? this.activeItem.entry.id : null;

    for (const v of filtered) {
      const tr = tbody.createEl('tr');
      if (v.id === activeId) tr.classList.add('is-active');
      const op = HISTORY_ACTION_META[v.action] || { label: v.action || '操作', icon: '•', cls: 'is-backup' };
      const revTxt = Number.isInteger(v.rev) ? String(v.rev) : '-';
      const dateTxt = formatHistoryDate(v.time);
      const conflictMark = v.conflictResolved === 'local' ? ' ⚡' : '';

      tr.createEl('td', {
        text: revTxt,
        cls: 'col-rev',
        attr: { title: Number.isInteger(v.rev) ? `#${v.rev}` : '无版本号' }
      });
      const tdOp = tr.createEl('td', {
        cls: 'col-op',
        attr: { title: `${op.label}${v.kind === 'folder' ? '文件夹' : ''}${conflictMark ? '（冲突强制）' : ''}` }
      });
      tdOp.createSpan({ text: `${op.icon} ${op.label}`, cls: `cskb-op-badge ${op.cls}` });
      if (conflictMark) tdOp.createSpan({ text: conflictMark });

      tr.createEl('td', { text: v.author || '', cls: 'col-author', attr: { title: v.author || '' } });
      tr.createEl('td', { text: dateTxt, cls: 'col-date', attr: { title: `${dateTxt} (${formatSourceLabel(v.source)})` } });
      if (showPath) {
        const pathTxt = v.fromPath ? `${v.fromPath} → ${v.path}` : (v.path || '');
        tr.createEl('td', {
          text: `${v.kind === 'folder' ? '📁 ' : ''}${pathTxt}`,
          cls: 'col-path',
          attr: { title: pathTxt }
        });
      }

      tr.onclick = async () => {
        tbody.querySelectorAll('tr').forEach(el => el.classList.remove('is-active'));
        tr.classList.add('is-active');
        try {
          const detail = await this.fetchDetailCached(v.id);
          this.activeItem = detail;
          const revPrefix = Number.isInteger(v.rev) ? `#${v.rev} · ` : '';
          this.metaEl.textContent = `${revPrefix}${v.author} · ${dateTxt} (${formatSourceLabel(v.source)})${v.size != null ? ` (${v.size} 字节)` : ''}`;
          if (!detail.isStructural && !detail.isBinary) {
            this.compareVersions = await this.fetchComparableVersions(v.path);
            this.updateCompareSelect(v);
          } else {
            this.compareVersions = [];
          }
          this.renderPane();
        } catch (err) {
          new Notice('读取历史详情失败: ' + err.message);
        }
      };
    }
  }

  async loadList() {
    const isScoped = this.historyScope === 'note' || this.historyScope === 'target';
    this.btnAll.classList.toggle('mod-cta', this.historyScope === 'all');
    this.btnNote.classList.toggle('mod-cta', isScoped);
    if (this.headingEl) {
      this.headingEl.textContent = this.historyScope === 'all'
        ? '📜 全库操作历史与回溯'
        : `📜 版本历史 — ${this.notePath}`;
    }

    this.listEl.empty();
    this.listEl.createDiv({ text: '加载中...', cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
    this.contentPre.textContent = '';
    this.contentPre.style.display = '';
    this.diffViewEl.style.display = 'none';
    this.diffSummaryEl.style.display = 'none';
    this.metaEl.textContent = '请选择左侧一条历史记录';
    this.btnRaw.style.display = 'none';
    this.btnPrev.style.display = 'none';
    this.btnPick.style.display = 'none';
    this.compareSelect.style.display = 'none';
    this.btnDiff.style.display = 'none';
    this.btnRestore.style.display = 'none';
    this.activeItem = null;
    this.allVersions = [];
    this.compareVersions = [];
    this.selectedCompareId = '';

    try {
      if (!this.plugin.user && !this.plugin.isServerSwitchPending()) {
        const ok = await this.plugin.ensureLoggedIn(false);
        if (!ok) {
          this.listEl.empty();
          this.listEl.createDiv({ text: '请先登录门户账号后再查看历史记录。', cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
          return;
        }
      }
      const hideBackup = this.chkHideBackup.checked ? '1' : '0';
      const url = this.historyScope === 'all'
        ? `/api/history/all?hideBackup=${hideBackup}&limit=300`
        : `/api/history?path=${encodeURIComponent(this.notePath)}&hideBackup=${hideBackup}${this.includeDescendants ? '&includeDescendants=1' : ''}`;
      const data = await this.plugin.api(url);
      this.allVersions = data.versions || [];
      this.renderTable();
    } catch (err) {
      this.listEl.empty();
      this.listEl.createDiv({ text: '加载失败: ' + err.message, cls: 'cskb-muted', attr: { style: 'padding:12px;' } });
    }
  }

  renderSvnDiff(oldText, newText, oldLabel, newLabel) {
    const { ops, added, deleted } = computeSvnDiff(oldText, newText);
    this.diffSummaryEl.empty();
    const labelSpan = this.diffSummaryEl.createSpan();
    labelSpan.createSpan({ text: '基准：' });
    labelSpan.createEl('strong', { text: oldLabel });
    labelSpan.createSpan({ text: ' → 新版：' });
    labelSpan.createEl('strong', { text: newLabel });
    const statSpan = this.diffSummaryEl.createSpan({ cls: 'cskb-controls' });
    statSpan.createSpan({ text: `+${added} 新增`, cls: 'cskb-diff-stat-add' });
    statSpan.createSpan({ text: `-${deleted} 删除`, cls: 'cskb-diff-stat-del' });
    this.diffSummaryEl.style.display = 'flex';

    this.diffViewEl.empty();
    for (const r of ops) {
      const rowCls = r.type === 'add' ? 'cskb-svn-row is-add' : (r.type === 'del' ? 'cskb-svn-row is-del' : 'cskb-svn-row');
      const row = this.diffViewEl.createDiv({ cls: rowCls });
      row.createSpan({ text: r.oldNo != null ? String(r.oldNo) : '', cls: 'cskb-svn-ln' });
      row.createSpan({ text: r.newNo != null ? String(r.newNo) : '', cls: 'cskb-svn-ln' });
      row.createSpan({ text: r.type === 'add' ? '+' : (r.type === 'del' ? '-' : ' '), cls: 'cskb-svn-sign' });
      const code = row.createSpan({ cls: 'cskb-svn-code' });
      if (r.parts) {
        const hlCls = r.type === 'add' ? 'cskb-inline-add' : 'cskb-inline-del';
        for (const p of r.parts) {
          if (!p.text) continue;
          if (p.hl) code.createSpan({ text: p.text, cls: hlCls });
          else code.createSpan({ text: p.text });
        }
      } else {
        code.textContent = r.text;
      }
    }
    this.contentPre.style.display = 'none';
    this.diffViewEl.style.display = '';
  }

  async renderPane() {
    if (!this.activeItem) return;
    const entry = this.activeItem.entry || {};
    const isText = !this.activeItem.isStructural && !this.activeItem.isBinary;
    const isMd = isText && (entry.path || '').toLowerCase().endsWith('.md');

    if (!isText) this.viewMode = 'raw';
    else if (!isMd && this.viewMode === 'diff') this.viewMode = 'raw';

    this.btnRaw.style.display = '';
    this.btnPrev.style.display = isText ? '' : 'none';
    this.btnPick.style.display = isText ? '' : 'none';
    this.compareSelect.style.display = (isText && this.viewMode === 'pick') ? '' : 'none';
    this.btnDiff.style.display = isMd ? '' : 'none';

    this.btnRaw.classList.toggle('mod-cta', this.viewMode === 'raw');
    this.btnPrev.classList.toggle('mod-cta', this.viewMode === 'prev');
    this.btnPick.classList.toggle('mod-cta', this.viewMode === 'pick');
    this.btnDiff.classList.toggle('mod-cta', this.viewMode === 'diff');

    if (this.plugin.canWritePath(entry.path) && (!entry.fromPath || this.plugin.canWritePath(entry.fromPath))) {
      this.btnRestore.textContent = this.getRestoreLabel(entry);
      this.btnRestore.style.display = '';
    } else {
      this.btnRestore.style.display = 'none';
    }

    this.diffSummaryEl.style.display = 'none';
    this.diffViewEl.style.display = 'none';
    this.contentPre.style.display = '';
    this.contentPre.empty();

    if (this.viewMode === 'raw') {
      this.contentPre.textContent = this.activeItem.content || '';
      return;
    }

    if (this.viewMode === 'diff') {
      const f = this.app.vault.getAbstractFileByPath(entry.path);
      const localText = f instanceof TFile ? await this.app.vault.read(f) : '';
      const oldLabel = `${Number.isInteger(entry.rev) ? '#' + entry.rev : '历史'} (${formatHistoryDate(entry.time)})`;
      this.renderSvnDiff(this.activeItem.content || '', localText, oldLabel, '本地当前文件');
      return;
    }

    const targetVer = this.viewMode === 'prev'
      ? this.getPreviousVersion(entry, this.compareVersions)
      : this.compareVersions.find(v => v.id === this.selectedCompareId);

    if (!targetVer) {
      this.contentPre.textContent = this.viewMode === 'prev'
        ? 'ℹ️ 当前已是该文件可查到的首个版本，没有更早的上一版本可供对比。'
        : 'ℹ️ 请先在上方下拉框中选择一个要对比的版本号。';
      return;
    }

    this.contentPre.textContent = '正在加载对比版本...';
    try {
      const detail = await this.fetchDetailCached(targetVer.id);
      if (detail.isStructural || detail.isBinary) {
        this.contentPre.textContent = 'ℹ️ 所选对比版本不是文本内容，无法执行文本差异对比。';
        return;
      }
      const targetIsOlder = compareHistoryChrono(targetVer, entry) <= 0;
      const oldEntry = targetIsOlder ? targetVer : entry;
      const newEntry = targetIsOlder ? entry : targetVer;
      const oldText = targetIsOlder ? (detail.content || '') : (this.activeItem.content || '');
      const newText = targetIsOlder ? (this.activeItem.content || '') : (detail.content || '');
      const oldLabel = `${Number.isInteger(oldEntry.rev) ? '#' + oldEntry.rev : '旧版'} (${formatHistoryDate(oldEntry.time)} · ${oldEntry.author || 'system'})`;
      const newLabel = `${Number.isInteger(newEntry.rev) ? '#' + newEntry.rev : '新版'} (${formatHistoryDate(newEntry.time)} · ${newEntry.author || 'system'})`;
      this.renderSvnDiff(oldText, newText, oldLabel, newLabel);
    } catch (err) {
      this.contentPre.textContent = '加载对比版本失败: ' + err.message;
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
      if (this.conflict) {
        await this.plugin.clearConflict(this.conflict.conflictPath);
      }
      new Notice(`✅ 已执行「${this.getRestoreLabel(entry)}」`);
      this.close();
      await this.plugin.syncFromServerOnly();
      if (typeof this.onConflictResolved === 'function') this.onConflictResolved();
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
    if (!this.settings.pendingConflicts || typeof this.settings.pendingConflicts !== 'object') {
      this.settings.pendingConflicts = {};
    }
    if (!this.settings.pendingFailures || typeof this.settings.pendingFailures !== 'object') {
      this.settings.pendingFailures = {};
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
    this.syncProgressText = '';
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
    if (this.statusBarEl) {
      if (this.statusBarEl.style) this.statusBarEl.style.cursor = 'pointer';
      this.statusBarEl.addEventListener('click', () => this.openConflictOrHistory());
    }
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
    this.addCommand({
      id: 'cskb-open-conflicts',
      name: '查看并处理同步冲突与失败',
      callback: () => this.openConflictManager()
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
          .setTitle('📜 查看此文件夹历史与回溯')
          .setIcon('history')
          .onClick(() => this.openHistorySafe('target', file.path, { includeDescendants: true })));
        menu.addItem(item => item
          .setTitle('📜 查看全库操作历史与回溯')
          .setIcon('history')
          .onClick(() => this.openHistorySafe('all', '')));
      } else if (file instanceof TFile) {
        menu.addItem(item => item
          .setTitle(file.extension === 'md' ? '🔄 双向同步此笔记' : '🔄 双向同步此文件')
          .setIcon('refresh-cw')
          .onClick(() => this.syncFileBidirectional(file)));
        menu.addItem(item => item
          .setTitle('🔄 双向同步整个知识库')
          .setIcon('refresh-cw')
          .onClick(() => this.syncNow(false)));
        menu.addItem(item => item
          .setTitle('📜 查看版本历史与回溯')
          .setIcon('history')
          .onClick(() => this.openHistorySafe('note', file.path)));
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
          .onClick(() => this.openHistorySafe('note', f.path)));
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
    if (this.activeProgressBar && typeof this.activeProgressBar.dispose === 'function') {
      this.activeProgressBar.dispose();
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  setMeta(relPath, localMtime, remoteMtime, size, hash = null, rev = null) {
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
    if (Number.isInteger(rev) && rev >= 0) {
      next.rev = rev;
    } else if (Number.isInteger(prev.rev) && prev.rev >= 0) {
      next.rev = prev.rev;
    }
    this.settings.syncedMeta[relPath] = next;
  }

  getBaseRevForPath(relPath) {
    const meta = this.settings.syncedMeta[relPath];
    if (meta && Number.isInteger(meta.rev) && meta.rev >= 0) return meta.rev;
    if (Number.isInteger(this.settings.lastSyncRev) && this.settings.lastSyncRev >= 0) return this.settings.lastSyncRev;
    return null;
  }

  getPendingConflictList() {
    return Object.values(this.settings.pendingConflicts || {});
  }

  findActiveConflictForPath(relPath) {
    const conflicts = this.settings.pendingConflicts || {};
    if (conflicts[relPath]) return conflicts[relPath];
    for (const anc of getAncestorPaths(relPath)) {
      if (conflicts[anc]) return conflicts[anc];
    }
    const prefix = relPath + '/';
    for (const [k, v] of Object.entries(conflicts)) {
      if (k.startsWith(prefix)) return v;
    }
    return null;
  }

  registerConflict(conflictData, localPaths = null) {
    if (!this.settings.pendingConflicts || typeof this.settings.pendingConflicts !== 'object') {
      this.settings.pendingConflicts = {};
    }
    if (!this.settings.pendingFailures || typeof this.settings.pendingFailures !== 'object') {
      this.settings.pendingFailures = {};
    }
    const key = conflictData.conflictPath || conflictData.targetPath;
    if (!key) return null;
    const prev = this.settings.pendingConflicts[key];
    const incomingPaths = Array.isArray(localPaths) && localPaths.length > 0
      ? localPaths
      : (Array.isArray(conflictData.localPaths) && conflictData.localPaths.length > 0
        ? conflictData.localPaths
        : [conflictData.targetPath || key]);
    const mergedPaths = Array.from(new Set([...(prev && Array.isArray(prev.localPaths) ? prev.localPaths : []), ...incomingPaths]));
    const entry = {
      conflictType: conflictData.conflictType || (prev && prev.conflictType) || 'target_modified',
      conflictPath: key,
      targetPath: conflictData.targetPath || key,
      message: conflictData.message || (prev && prev.message) || `路径「${key}」存在版本冲突`,
      serverEntry: conflictData.serverEntry || (prev && prev.serverEntry) || null,
      serverContent: conflictData.serverContent !== undefined ? conflictData.serverContent : (prev ? prev.serverContent : undefined),
      serverMtimeMs: conflictData.serverMtimeMs !== undefined ? conflictData.serverMtimeMs : (prev ? prev.serverMtimeMs : undefined),
      serverHash: conflictData.serverHash !== undefined ? conflictData.serverHash : (prev ? prev.serverHash : undefined),
      currentRev: Number.isInteger(conflictData.currentRev) ? conflictData.currentRev : (prev ? prev.currentRev : this.settings.lastSyncRev),
      localPaths: mergedPaths,
      detectedAt: Date.now()
    };
    this.settings.pendingConflicts[key] = entry;
    if (this.settings.pendingFailures && this.settings.pendingFailures[key]) {
      delete this.settings.pendingFailures[key];
    }
    this.updateStatusBar();
    return entry;
  }

  async clearConflict(conflictPath) {
    if (this.settings.pendingConflicts && this.settings.pendingConflicts[conflictPath]) {
      delete this.settings.pendingConflicts[conflictPath];
      await this.saveSettings();
      this.updateStatusBar();
    }
  }

  openHistorySafe(scope, targetPath, opts = {}) {
    try {
      new HistoryModal(this, scope, targetPath, opts).open();
    } catch (err) {
      console.error('openHistorySafe error:', err);
      new Notice('打开历史记录失败: ' + err.message);
    }
  }

  getPendingFailureList() {
    return Object.values(this.settings.pendingFailures || {});
  }

  getAllSyncIssues() {
    const out = [];
    for (const c of this.getPendingConflictList()) {
      const key = c.conflictPath || c.targetPath;
      out.push({
        issueKey: `conflict:${key}`,
        kind: 'conflict',
        conflictType: c.conflictType || 'target_modified',
        conflictPath: key,
        targetPath: c.targetPath || key,
        action: c.action || 'push',
        reason: c.message || `存在版本冲突 (${c.conflictType || 'conflict'})`,
        serverEntry: c.serverEntry || null,
        localPaths: Array.isArray(c.localPaths) && c.localPaths.length > 0 ? c.localPaths : [c.targetPath || key],
        raw: c
      });
    }
    for (const f of this.getPendingFailureList()) {
      out.push({
        issueKey: `failure:${f.path}`,
        kind: 'failure',
        conflictPath: f.path,
        targetPath: f.path,
        action: f.action || 'push',
        reason: f.reason || '同步失败',
        status: f.status || null,
        serverEntry: null,
        localPaths: [f.path],
        raw: f
      });
    }
    return out;
  }

  registerFailure(targetPath, action, err, extra = {}) {
    if (!targetPath) return null;
    if (!this.settings.pendingFailures || typeof this.settings.pendingFailures !== 'object') {
      this.settings.pendingFailures = {};
    }
    const reason = (err && (err.data && (err.data.message || err.data.error) || err.message)) || String(err || '未知错误');
    const entry = {
      path: targetPath,
      action: action || 'push',
      reason,
      status: err && err.status ? err.status : (extra.status || null),
      fromPath: extra.fromPath || null,
      at: Date.now()
    };
    this.settings.pendingFailures[targetPath] = entry;
    this.updateStatusBar();
    return entry;
  }

  clearFailure(targetPath) {
    if (this.settings.pendingFailures && this.settings.pendingFailures[targetPath]) {
      delete this.settings.pendingFailures[targetPath];
      this.updateStatusBar();
    }
  }

  async resolveFailureUseServer(failure) {
    const targetPath = failure.targetPath || failure.conflictPath || failure.path;
    if (!targetPath) return false;
    this.isApplyingRemote = true;
    try {
      if (failure.action === 'mkdir' || failure.action === 'move') {
        this.clearFailure(targetPath);
        await this.syncFromServerOnly();
        return true;
      }
      const isMd = targetPath.toLowerCase().endsWith('.md');
      if (isMd) {
        let noteData = null;
        try {
          noteData = await this.api(`/api/note?path=${encodeURIComponent(targetPath)}`);
        } catch (err) {
          if (err.status === 404) {
            new Notice(`ℹ️ 服务器上不存在「${targetPath}」，未删除本地文件；如需上传请勾选后点「强制更新替换服务器版本」`);
            return false;
          }
          throw err;
        }
        await this.ensureFolder(getParentDir(targetPath));
        const local = this.app.vault.getAbstractFileByPath(targetPath);
        if (local instanceof TFile) {
          await this.app.vault.modify(local, noteData.content);
          this.setMeta(targetPath, local.stat.mtime, noteData.mtimeMs || Date.now(), local.stat.size, noteData.hash || null, noteData.currentRev);
        } else {
          const created = await this.app.vault.create(targetPath, noteData.content);
          this.setMeta(targetPath, created.stat.mtime, noteData.mtimeMs || Date.now(), created.stat.size, noteData.hash || null, noteData.currentRev);
        }
        this.clearFailure(targetPath);
        return true;
      } else {
        const buf = await this.fetchAssetBuffer(targetPath);
        if (!buf) {
          new Notice(`ℹ️ 服务器上不存在「${targetPath}」，未删除本地文件；如需上传请勾选后点「强制更新替换服务器版本」`);
          return false;
        }
        await this.ensureFolder(getParentDir(targetPath));
        const local = this.app.vault.getAbstractFileByPath(targetPath);
        if (local instanceof TFile) {
          await this.app.vault.modifyBinary(local, buf);
          this.setMeta(targetPath, local.stat.mtime, Date.now(), buf.byteLength, null, null);
        } else {
          const created = await this.app.vault.createBinary(targetPath, buf);
          this.setMeta(targetPath, created.stat.mtime, Date.now(), buf.byteLength, null, null);
        }
        this.clearFailure(targetPath);
        return true;
      }
    } catch (err) {
      this.registerFailure(targetPath, 'pull', err);
      new Notice(`❌ 还原「${targetPath}」失败: ${err.message}`);
      return false;
    } finally {
      this.suppressEventsUntil = Date.now() + 1000;
      this.isApplyingRemote = false;
    }
  }

  async resolveFailureForceLocal(failure) {
    const targetPath = failure.targetPath || failure.conflictPath || failure.path;
    if (!targetPath) return false;
    try {
      if (failure.action === 'delete') {
        await this.api(`/api/note?path=${encodeURIComponent(targetPath)}&force=1`, { method: 'DELETE' });
        this.deleteMetaByPrefix(targetPath);
        this.clearFailure(targetPath);
        return true;
      }
      if (failure.action === 'move' && failure.raw && failure.raw.fromPath) {
        await this.api('/api/move', {
          method: 'POST',
          body: JSON.stringify({ fromPath: failure.raw.fromPath, toPath: targetPath, force: true })
        });
        this.renameMetaByPrefix(failure.raw.fromPath, targetPath);
        this.clearFailure(targetPath);
        return true;
      }
      const af = this.app.vault.getAbstractFileByPath(targetPath);
      if (af instanceof TFolder || failure.action === 'mkdir') {
        await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: targetPath, force: true, skipSync: true }) });
        this.clearFailure(targetPath);
        return true;
      }
      if (!(af instanceof TFile)) {
        new Notice(`ℹ️ 本地已不存在「${targetPath}」，无法强制上传`);
        return false;
      }
      if (af.extension === 'md') {
        const content = await this.app.vault.read(af);
        const res = await this.api('/api/note', {
          method: 'PUT',
          body: JSON.stringify({ path: af.path, content, force: true, skipSync: true })
        });
        this.setMeta(af.path, af.stat.mtime, res.mtimeMs || Date.now(), res.size != null ? res.size : af.stat.size, res.hash || null, Number.isInteger(res.rev) ? res.rev : null);
      } else {
        await this.uploadBinaryFile(af, true, false, { force: true });
      }
      this.clearFailure(targetPath);
      return true;
    } catch (err) {
      this.registerFailure(targetPath, failure.action || 'push', err);
      new Notice(`❌ 强制上传「${targetPath}」失败: ${err.message}`);
      return false;
    }
  }

  async resolveSyncIssuesBatch(issues, mode) {
    let ok = 0;
    let skippedOrFailed = 0;
    let needSync = false;
    for (const it of (issues || [])) {
      if (it.kind === 'conflict') {
        if (mode === 'server') {
          await this.resolveConflictUseServer(it.raw);
          if (!this.settings.pendingConflicts[it.conflictPath]) ok++;
          else skippedOrFailed++;
        } else {
          await this.resolveConflictForceLocal(it.raw);
          if (!this.settings.pendingConflicts[it.conflictPath]) { ok++; needSync = true; }
          else skippedOrFailed++;
        }
      } else {
        if (mode === 'server') {
          const done = await this.resolveFailureUseServer(it);
          if (done) ok++; else skippedOrFailed++;
        } else {
          const done = await this.resolveFailureForceLocal(it);
          if (done) { ok++; needSync = true; } else skippedOrFailed++;
        }
      }
    }
    if (needSync) {
      await this.api('/api/sync', { method: 'POST' }).catch(() => {});
    }
    await this.saveSettings();
    this.updateStatusBar();
    const label = mode === 'server' ? '还原到服务器版本' : '强制更新替换服务器版本';
    new Notice(`✅ 批量「${label}」完成：成功 ${ok} 项${skippedOrFailed > 0 ? `，未完成/跳过 ${skippedOrFailed} 项` : ''}`);
  }

  openConflictManager() {
    const list = this.getAllSyncIssues();
    if (list.length === 0) {
      new Notice('✅ 当前没有未处理的同步失败或冲突');
      return;
    }
    new SyncIssuesModal(this).open();
  }

  openConflictOrHistory() {
    if (this.getAllSyncIssues().length > 0) {
      this.openConflictManager();
    } else {
      const f = this.app.workspace.getActiveFile();
      this.openHistorySafe(f ? 'note' : 'all', f ? f.path : '');
    }
  }

  presentConflicts(conflicts) {
    const list = Array.isArray(conflicts) ? conflicts.filter(Boolean) : [];
    if (list.length === 0 && this.getAllSyncIssues().length === 0) return;
    if (list.length === 1 && this.getPendingFailureList().length === 0) {
      new ConflictModal(this, list[0]).open();
    } else {
      const focusKeys = list.map(c => `conflict:${c.conflictPath || c.targetPath}`);
      new SyncIssuesModal(this, { focusKeys: focusKeys.length > 0 ? focusKeys : null }).open();
    }
  }

  presentSyncIssues(focusKeys = null) {
    const all = this.getAllSyncIssues();
    if (all.length === 0) return;
    new SyncIssuesModal(this, { focusKeys }).open();
  }

  async resolveConflictUseServer(conflict) {
    if (!conflict) return;
    const cType = conflict.conflictType || 'target_modified';
    const key = conflict.conflictPath || conflict.targetPath;
    const targetPath = conflict.targetPath || key;
    this.isApplyingRemote = true;
    try {
      if (cType === 'parent_deleted' || cType === 'target_deleted' || cType === 'parent_moved' || cType === 'target_moved') {
        const localPaths = Array.isArray(conflict.localPaths) && conflict.localPaths.length > 0 ? conflict.localPaths : [targetPath];
        const sortedFiles = [];
        const sortedDirs = [];
        for (const lp of localPaths) {
          const af = this.app.vault.getAbstractFileByPath(lp);
          if (!af) continue;
          if (af instanceof TFolder) sortedDirs.push(af);
          else sortedFiles.push(af);
        }
        const rootAf = this.app.vault.getAbstractFileByPath(key);
        if (rootAf instanceof TFolder && (cType === 'parent_deleted' || cType === 'parent_moved' || cType === 'target_deleted' || cType === 'target_moved')) {
          const { folders, files } = this.collectLocalItemsUnder(rootAf);
          for (const f of files) if (!sortedFiles.includes(f)) sortedFiles.push(f);
          for (const d of folders) if (!sortedDirs.includes(d)) sortedDirs.push(d);
        }
        for (const f of sortedFiles) {
          await this.app.vault.delete(f, true).catch(() => {});
          this.deleteMetaByPrefix(f.path);
        }
        sortedDirs.sort((a, b) => b.path.split('/').length - a.path.split('/').length);
        for (const d of sortedDirs) {
          await this.app.vault.delete(d, true).catch(() => {});
          this.deleteMetaByPrefix(d.path);
        }
        this.deleteMetaByPrefix(key);
        await this.clearConflict(key);
        if ((cType === 'parent_moved' || cType === 'target_moved') && conflict.serverEntry && conflict.serverEntry.path) {
          await this.syncFromServerOnly();
        }
        new Notice(`✅ 已采用服务器最新操作，清理了本地冲突项「${key}」`);
      } else if (cType === 'folder_modified') {
        await this.clearConflict(key);
        await this.syncFromServerOnly();
        new Notice(`✅ 已保留并拉取服务器最新文件夹「${key}」`);
      } else {
        await this.ensureFolder(getParentDir(targetPath));
        const local = this.app.vault.getAbstractFileByPath(targetPath);
        const isMd = targetPath.toLowerCase().endsWith('.md');
        if (isMd) {
          const noteData = await this.api(`/api/note?path=${encodeURIComponent(targetPath)}`);
          if (local instanceof TFile) {
            await this.app.vault.modify(local, noteData.content);
            this.setMeta(targetPath, local.stat.mtime, noteData.mtimeMs || Date.now(), local.stat.size, noteData.hash || null, noteData.currentRev);
          } else {
            const created = await this.app.vault.create(targetPath, noteData.content);
            this.setMeta(targetPath, created.stat.mtime, noteData.mtimeMs || Date.now(), created.stat.size, noteData.hash || null, noteData.currentRev);
          }
        } else {
          const buf = await this.fetchAssetBuffer(targetPath);
          if (buf) {
            if (local instanceof TFile) {
              await this.app.vault.modifyBinary(local, buf);
              this.setMeta(targetPath, local.stat.mtime, Date.now(), buf.byteLength, null, conflict.currentRev);
            } else {
              const created = await this.app.vault.createBinary(targetPath, buf);
              this.setMeta(targetPath, created.stat.mtime, Date.now(), buf.byteLength, null, conflict.currentRev);
            }
          }
        }
        await this.clearConflict(key);
        new Notice(`✅ 已采用服务器最新版本「${targetPath}」`);
      }
      await this.saveSettings();
    } catch (err) {
      new Notice(`❌ 采用服务器版本失败: ${err.message}`);
    } finally {
      this.suppressEventsUntil = Date.now() + 1200;
      this.isApplyingRemote = false;
    }
  }

  async resolveConflictForceLocal(conflict) {
    if (!conflict) return;
    const cType = conflict.conflictType || 'target_modified';
    const key = conflict.conflictPath || conflict.targetPath;
    const targetPath = conflict.targetPath || key;
    try {
      if (cType === 'folder_modified') {
        await this.api(`/api/note?path=${encodeURIComponent(key)}&force=1`, { method: 'DELETE' });
        this.deleteMetaByPrefix(key);
        await this.clearConflict(key);
        new Notice(`✅ 已强制按本地删除服务器文件夹「${key}」`);
        return;
      }

      if (cType === 'parent_deleted' || cType === 'parent_moved') {
        const folderSet = new Map();
        const fileSet = new Map();
        const rootAf = this.app.vault.getAbstractFileByPath(key);
        if (rootAf instanceof TFolder) {
          const { folders, files } = this.collectLocalItemsUnder(rootAf);
          for (const d of folders) folderSet.set(d.path, d);
          for (const f of files) fileSet.set(f.path, f);
        }
        for (const lp of (conflict.localPaths || [])) {
          const af = this.app.vault.getAbstractFileByPath(lp);
          if (!af) continue;
          const { folders, files } = this.collectLocalItemsUnder(af);
          for (const d of folders) folderSet.set(d.path, d);
          for (const f of files) fileSet.set(f.path, f);
        }
        const sortedDirs = Array.from(folderSet.values()).sort((a, b) => a.path.split('/').length - b.path.split('/').length);
        for (const d of sortedDirs) {
          await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: d.path, force: true, skipSync: true }) });
        }
        for (const f of fileSet.values()) {
          if (f.extension === 'md') {
            await this.pushNote(f, true, true, true);
          } else {
            await this.uploadBinaryFile(f, true, false, { force: true });
          }
        }
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
        await this.clearConflict(key);
        await this.saveSettings();
        new Notice(`✅ 已强制重建并上传本地内容至新版本「${key}」`);
        return;
      }

      const af = this.app.vault.getAbstractFileByPath(targetPath);
      if (af instanceof TFolder) {
        await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: af.path, force: true, skipSync: false }) });
      } else if (af instanceof TFile) {
        if (af.extension === 'md') {
          await this.pushNote(af, true, false, true);
        } else {
          await this.uploadBinaryFile(af, false, false, { force: true });
        }
      }
      await this.clearConflict(key);
      await this.saveSettings();
      new Notice(`✅ 已强制以本地版本上传「${targetPath}」`);
    } catch (err) {
      new Notice(`❌ 强制上传失败: ${err.message}`);
    }
  }

  async resolveConflictSaveCopy(conflict) {
    const targetPath = conflict.targetPath || conflict.conflictPath;
    const af = this.app.vault.getAbstractFileByPath(targetPath);
    if (!(af instanceof TFile)) return;
    const ext = af.extension ? `.${af.extension}` : '';
    const base = ext ? targetPath.slice(0, -ext.length) : targetPath;
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const copyPath = `${base} (冲突副本 ${stamp})${ext}`;
    this.isApplyingRemote = true;
    try {
      if (af.extension === 'md') {
        const text = await this.app.vault.read(af);
        await this.app.vault.create(copyPath, text);
      } else {
        const buf = await this.app.vault.readBinary(af);
        await this.app.vault.createBinary(copyPath, buf);
      }
    } finally {
      this.isApplyingRemote = false;
    }
    await this.resolveConflictUseServer(conflict);
    new Notice(`📄 已另存冲突副本「${copyPath}」`);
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

  setSyncStatusProgress(text) {
    this.syncProgressText = text || '';
    this.updateStatusBar();
  }

  updateStatusBar() {
    if (!this.statusBarEl) return;
    if (this.syncProgressText) {
      this.statusBarEl.setText(`本地KB: ${this.syncProgressText}`);
      return;
    }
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
    const conflictCount = this.getPendingConflictList().length;
    const failureCount = this.getPendingFailureList().length;
    const totalIssues = conflictCount + failureCount;
    const issueTag = totalIssues > 0
      ? (failureCount > 0 && conflictCount > 0 ? ` ⚠️${totalIssues}异常` : (conflictCount > 0 ? ` ⚠️${conflictCount}冲突` : ` ⚠️${failureCount}失败`))
      : '';
    const roleTag = this.user.role === 'admin' ? '管理员' : this.user.role === 'editor' ? '可写' : '只读';
    this.statusBarEl.setText(`本地KB: ${this.user.displayName}[${roleTag}]${lockTag}${issueTag}`);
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
      this.settings.pendingConflicts = {};
      this.settings.pendingFailures = {};
      this.settings.lastSyncRev = null;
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
      const serverRev = Number.isInteger(data.currentRev) ? data.currentRev : 0;

      // 4. Pull entire new server vault
      const res = await this.pullAllRemoteForSwitch(remoteFolders, remoteFiles, serverRev);
      pulled = res.pulled;
      pullFailed = res.pullFailed;
      if (pullFailed === 0) {
        this.settings.lastSyncRev = serverRev;
      }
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
    this.syncProgressText = '';
      this.updateStatusBar();
    }
  }

  async pullAllRemoteForSwitch(remoteFolders, remoteFiles, serverRev = null) {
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
          const revVal = Number.isInteger(noteData.currentRev) ? noteData.currentRev : serverRev;
          if (local instanceof TFile) {
            await this.app.vault.modify(local, noteData.content);
            this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, revVal);
          } else {
            const created = await this.app.vault.create(rfPath, noteData.content);
            this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, revVal);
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
            this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
          } else {
            const created = await this.app.vault.createBinary(rfPath, buf);
            this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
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
      'X-Client-Source': getClientSource(),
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

  async uploadBinaryFile(file, skipSync = false, retried = false, opts = {}) {
    if (this.isServerSwitchPending()) {
      throw new Error('服务器地址已变更，请先完成切换确认后再上传');
    }
    const base = normalizePortalUrl(this.settings.portalUrl);
    if (!base) throw new Error('门户服务地址为空');
    const origin = getOriginHeader(base);
    const buf = await this.app.vault.readBinary(file);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Client-Source': getClientSource(),
      'Origin': origin,
      'Referer': `${origin}/`
    };
    if (this.settings.sessionCookie) headers.Cookie = this.settings.sessionCookie;
    const baseRev = opts.force ? null : this.getBaseRevForPath(file.path);
    const parts = [`path=${encodeURIComponent(file.path)}`];
    if (skipSync) parts.push('skipSync=1');
    if (opts.force) parts.push('force=1');
    if (baseRev !== null) parts.push(`baseRev=${encodeURIComponent(baseRev)}`);
    const baseHash = opts.force ? null : this.knownHashes.get(file.path);
    if (baseHash) parts.push(`baseHash=${encodeURIComponent(baseHash)}`);
    const res = await requestUrl({
      url: `${base}/api/file?${parts.join('&')}`,
      method: 'PUT',
      headers,
      body: buf,
      throw: false
    });
    if (res.status === 401 && !retried && !this.isServerSwitchPending() && this.settings.username && this.settings.password) {
      const ok = await this.login(true);
      if (ok) return this.uploadBinaryFile(file, skipSync, true, opts);
    }
    const data = res.json || {};
    if (res.status < 200 || res.status >= 300) {
      const msg = res.status === 404
        ? '服务端版本较旧，不支持原路径上传图片/附件，请更新并重启知识库服务端'
        : (data.message || data.error || `HTTP ${res.status}`);
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    this.setMeta(file.path, file.stat.mtime, data.mtimeMs || Date.now(), data.size != null ? data.size : file.stat.size, data.hash || null, Number.isInteger(data.rev) ? data.rev : null);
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
        const cleanPath = normalizeVaultPath(n && n.path);
        if (n.type === 'folder') {
          if (cleanPath) folders.add(cleanPath);
          walk(n.children);
        } else if (n.type === 'file' && cleanPath) {
          files.set(cleanPath, { ...n, path: cleanPath });
        }
      }
    };
    walk(nodes);
    return { folders, files };
  }

  collectAllLocalNodes() {
    const folderMap = new Map();
    const fileMap = new Map();
    const addNode = node => {
      if (!node) return;
      const cleanPath = normalizeVaultPath(node.path);
      if (!cleanPath || this.isIgnoredPath(cleanPath)) return;
      const isDir = (node instanceof TFolder) || (Array.isArray(node.children) && !(node instanceof TFile));
      const isFile = (node instanceof TFile) || (!Array.isArray(node.children) && node.stat && typeof node.extension === 'string');
      if (isDir) {
        if (!folderMap.has(cleanPath)) folderMap.set(cleanPath, { node, path: cleanPath });
      } else if (isFile) {
        if (!fileMap.has(cleanPath)) fileMap.set(cleanPath, { node, path: cleanPath });
      }
    };

    if (typeof this.app.vault.getAllLoadedFiles === 'function') {
      for (const node of (this.app.vault.getAllLoadedFiles() || [])) {
        addNode(node);
      }
    }
    const root = typeof this.app.vault.getRoot === 'function' ? this.app.vault.getRoot() : null;
    if (root) {
      const walk = node => {
        if (!node) return;
        addNode(node);
        for (const c of (node.children || [])) walk(c);
      };
      for (const child of (root.children || [])) walk(child);
    }
    return {
      folders: Array.from(folderMap.values()),
      files: Array.from(fileMap.values())
    };
  }

  async syncNow(silent = false) {
    if (this.syncing) {
      if (!silent) {
        if (this.activeProgressBar && typeof this.activeProgressBar.show === 'function') {
          this.activeProgressBar.show();
        } else {
          new Notice(`⏳ 当前正在同步中${this.syncProgressText ? `（${this.syncProgressText}）` : ''}，请稍候`);
        }
      }
      return;
    }
    if (!(await this.ensureLoggedIn(silent))) return;
    this.syncing = true;
    const progress = new SyncProgressBar(this, '🔄 双向同步整个知识库', silent);
    let pulled = 0;
    let removedLocal = 0;
    let pushedFiles = 0;
    let pushedFolders = 0;
    let skippedOutOfScope = 0;
    let skippedNoPerm = 0;
    let failed = 0;
    const detectedConflicts = [];
    const rememberConflict = (data, localPaths = null) => {
      const entry = this.registerConflict(data, localPaths);
      if (entry && !detectedConflicts.some(x => x.conflictPath === entry.conflictPath)) {
        detectedConflicts.push(entry);
      }
      return entry;
    };

    try {
      const canWrite = this.user.role === 'admin' || this.user.role === 'editor';
      const shouldPush = canWrite && (!silent || this.settings.autoPushChanges);
      progress.update(5, '正在刷新服务端与 WebDAV 状态...');
      if (canWrite) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      const scope = this.settings.syncScope || 'all';
      progress.update(10, '正在获取服务端目录树...');
      const data = await this.api(`/api/tree?scope=${encodeURIComponent(scope)}`);
      const { folders: remoteFolders, files: remoteFiles } = this.flattenRemoteTree(data.tree);
      const serverRev = Number.isInteger(data.currentRev) ? data.currentRev : 0;

      // 0. Reconcile incremental revision log (deletes & moves) since lastSyncRev
      progress.update(15, '正在检查历史版本变更日志...');
      let logChangesOk = true;
      const hadCursor = Number.isInteger(this.settings.lastSyncRev) && this.settings.lastSyncRev >= 0;
      const logDeletedFolders = new Map(); // folderPath -> latest entry
      const logDeletedFiles = new Map();   // filePath -> latest entry
      const logMovedAway = new Map();      // fromPath -> latest entry
      const logModifiedFiles = new Map();  // filePath -> latest entry

      if (hadCursor && serverRev > this.settings.lastSyncRev) {
        try {
          const chData = await this.api(`/api/history/changes?sinceRev=${encodeURIComponent(this.settings.lastSyncRev)}&scope=${encodeURIComponent(scope)}`);
          const changes = Array.isArray(chData.changes) ? chData.changes : [];
          for (const ch of changes) {
            if (ch.fromPath) {
              logMovedAway.set(ch.fromPath, ch);
              logDeletedFolders.delete(ch.fromPath);
              logDeletedFiles.delete(ch.fromPath);
            }
            if (ch.action === 'delete') {
              if (ch.kind === 'folder') logDeletedFolders.set(ch.path, ch);
              else logDeletedFiles.set(ch.path, ch);
              logModifiedFiles.delete(ch.path);
              logMovedAway.delete(ch.path);
            } else if (ch.action === 'create' || ch.action === 'restore' || ch.action === 'edit' || ch.action === 'sync') {
              if (ch.kind === 'folder') {
                logDeletedFolders.delete(ch.path);
                logMovedAway.delete(ch.path);
              } else {
                logDeletedFiles.delete(ch.path);
                logMovedAway.delete(ch.path);
                logModifiedFiles.set(ch.path, ch);
              }
            } else if (ch.action === 'move' || ch.action === 'rename') {
              if (ch.kind === 'folder') logDeletedFolders.delete(ch.path);
              else logDeletedFiles.delete(ch.path);
              logMovedAway.delete(ch.path);
            }
          }
        } catch {
          logChangesOk = false;
        }
      }

      const isLocalFileUntouched = f => {
        const meta = this.settings.syncedMeta[f.path];
        if (!meta) return false;
        return Math.abs(f.stat.mtime - meta.lm) <= 2000 && f.stat.size === meta.sz;
      };

      // Apply server deletions/moves safely or raise conflicts if local diverged
      this.isApplyingRemote = true;
      try {
        // Handle deleted & moved folders first (top-down so parent wins)
        const dirEvents = [];
        for (const [dPath, entry] of logDeletedFolders.entries()) {
          if (!remoteFolders.has(dPath)) dirEvents.push({ dPath, entry, cType: 'parent_deleted' });
        }
        for (const [dPath, entry] of logMovedAway.entries()) {
          if (entry.kind === 'folder' && !remoteFolders.has(dPath)) dirEvents.push({ dPath, entry, cType: 'parent_moved' });
        }
        dirEvents.sort((a, b) => a.dPath.split('/').length - b.dPath.split('/').length);

        for (const ev of dirEvents) {
          const localNode = this.app.vault.getAbstractFileByPath(ev.dPath);
          if (!(localNode instanceof TFolder)) continue;
          const { folders, files } = this.collectLocalItemsUnder(localNode);
          const dirtyFiles = files.filter(f => !isLocalFileUntouched(f));
          if (dirtyFiles.length === 0) {
            for (const f of files) {
              await this.app.vault.delete(f, true).catch(() => {});
              this.deleteMetaByPrefix(f.path);
              removedLocal++;
            }
            folders.sort((a, b) => b.path.split('/').length - a.path.split('/').length);
            for (const d of folders) {
              await this.app.vault.delete(d, true).catch(() => {});
              this.deleteMetaByPrefix(d.path);
            }
            this.deleteMetaByPrefix(ev.dPath);
          } else {
            const actionLabel = ev.cType === 'parent_deleted' ? '删除' : `移动/重命名为「${ev.entry.path}」`;
            rememberConflict({
              conflictType: ev.cType,
              conflictPath: ev.dPath,
              targetPath: dirtyFiles[0].path,
              message: `文件夹「${ev.dPath}」已被 ${ev.entry.author || '其他成员'} ${actionLabel}（版本 #${ev.entry.rev}），但你本地有新增或修改的文件`,
              serverEntry: ev.entry,
              currentRev: serverRev
            }, dirtyFiles.map(f => f.path));
          }
        }

        // Handle deleted & moved files
        const fileEvents = [];
        for (const [fPath, entry] of logDeletedFiles.entries()) {
          if (!remoteFiles.has(fPath)) fileEvents.push({ fPath, entry, cType: 'target_deleted' });
        }
        for (const [fPath, entry] of logMovedAway.entries()) {
          if (entry.kind !== 'folder' && !remoteFiles.has(fPath)) fileEvents.push({ fPath, entry, cType: 'target_moved' });
        }
        for (const ev of fileEvents) {
          if (this.findActiveConflictForPath(ev.fPath)) continue;
          const localNode = this.app.vault.getAbstractFileByPath(ev.fPath);
          if (!(localNode instanceof TFile)) continue;
          if (isLocalFileUntouched(localNode)) {
            await this.app.vault.delete(localNode, true).catch(() => {});
            this.deleteMetaByPrefix(ev.fPath);
            removedLocal++;
          } else {
            const actionLabel = ev.cType === 'target_deleted' ? '删除' : `移动/重命名为「${ev.entry.path}」`;
            rememberConflict({
              conflictType: ev.cType,
              conflictPath: ev.fPath,
              targetPath: ev.fPath,
              message: `「${ev.fPath}」已被 ${ev.entry.author || '其他成员'} ${actionLabel}（版本 #${ev.entry.rev}），但你本地仍有修改`,
              serverEntry: ev.entry,
              currentRev: serverRev
            }, [ev.fPath]);
          }
        }

        // 1. Pull missing remote folders & missing/newer remote files (skip conflicted paths)
        const sortedRemoteDirs = Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length);
        const remoteEntries = Array.from(remoteFiles.entries());
        const pullTotal = sortedRemoteDirs.length + remoteEntries.length;
        let pullDone = 0;
        const reportPull = label => {
          const ratio = pullTotal > 0 ? pullDone / pullTotal : 1;
          const pct = 18 + ratio * 34; // 18% -> 52%
          progress.update(pct, `检查/拉取远端 (${pullDone}/${pullTotal})：${label}`, pullDone, pullTotal);
        };
        if (pullTotal > 0) progress.update(18, `开始检查远端内容 (0/${pullTotal})...`, 0, pullTotal);

        for (const dir of sortedRemoteDirs) {
          pullDone++;
          reportPull(dir);
          if (this.findActiveConflictForPath(dir)) continue;
          if (!this.app.vault.getAbstractFileByPath(dir)) {
            await this.ensureFolder(dir);
          }
        }
        for (const [rfPath, rf] of remoteEntries) {
          pullDone++;
          reportPull(rfPath);
          if (this.findActiveConflictForPath(rfPath)) continue;
          const local = this.app.vault.getAbstractFileByPath(rfPath);
          const meta = this.settings.syncedMeta[rfPath];
          const isMd = rfPath.toLowerCase().endsWith('.md');
          const remoteChanged = !meta || logModifiedFiles.has(rfPath) || Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz;

          if (!(local instanceof TFile)) {
            const parentDir = getParentDir(rfPath);
            await this.ensureFolder(parentDir);
            if (isMd) {
              const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? serverRev);
              pulled++;
            } else {
              const buf = await this.fetchAssetBuffer(rfPath);
              if (buf) {
                const created = await this.app.vault.createBinary(rfPath, buf);
                this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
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
                this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? serverRev);
              } else {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
                  pulled++;
                }
              }
            } else if (remoteChanged && localChanged && meta) {
              // True concurrent edit conflict!
              const srvEntry = logModifiedFiles.get(rfPath) || null;
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText === noteData.content) {
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? serverRev);
                } else {
                  rememberConflict({
                    conflictType: 'target_modified',
                    conflictPath: rfPath,
                    targetPath: rfPath,
                    message: `「${rfPath}」在本地与服务端同时被修改，请对比版本历史后决定`,
                    serverEntry: srvEntry,
                    serverContent: noteData.content,
                    serverMtimeMs: noteData.mtimeMs || rf.mtimeMs,
                    serverHash: noteData.hash || null,
                    currentRev: noteData.currentRev ?? serverRev
                  }, [rfPath]);
                }
              } else {
                rememberConflict({
                  conflictType: 'target_modified',
                  conflictPath: rfPath,
                  targetPath: rfPath,
                  message: `文件「${rfPath}」在本地与服务端同时被修改，请确认覆盖或采用服务器版本`,
                  serverEntry: srvEntry,
                  currentRev: serverRev
                }, [rfPath]);
              }
            } else if (!meta && Math.abs(local.stat.mtime - rf.mtimeMs) > 2000) {
              // Never synced before: pull if remote is newer, or raise conflict if content diverges when cursor exists
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText === noteData.content) {
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? serverRev);
                } else if (hadCursor) {
                  rememberConflict({
                    conflictType: 'target_exists',
                    conflictPath: rfPath,
                    targetPath: rfPath,
                    message: `本地与服务端都存在未同步过的「${rfPath}」且内容不同`,
                    serverEntry: logModifiedFiles.get(rfPath) || null,
                    serverContent: noteData.content,
                    serverMtimeMs: noteData.mtimeMs || rf.mtimeMs,
                    serverHash: noteData.hash || null,
                    currentRev: noteData.currentRev ?? serverRev
                  }, [rfPath]);
                } else if (rf.mtimeMs > local.stat.mtime) {
                  await this.app.vault.modify(local, noteData.content);
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? serverRev);
                  pulled++;
                }
              } else if (local.stat.size !== rf.size && rf.mtimeMs > local.stat.mtime) {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
                  pulled++;
                }
              }
            }
          }
        }
      } finally {
        this.isApplyingRemote = false;
      }

      // 2. Push local-only folders/files & locally modified files (skipping conflicted paths)
      if (shouldPush) {
        progress.update(55, '正在扫描本地新增/修改的文件夹与文件...');
        const localFolderSet = new Set();
        const localFilesToPush = [];
        const { folders: allLocalFolders, files: allLocalFiles } = this.collectAllLocalNodes();

        for (const fEntry of allLocalFiles) {
          const file = fEntry.node;
          const filePath = fEntry.path;
          if (!this.isInSyncScope(filePath, false)) { skippedOutOfScope++; continue; }
          if (!this.canWritePath(filePath, false)) { skippedNoPerm++; continue; }
          if (this.findActiveConflictForPath(filePath)) continue;
          const rf = remoteFiles.get(filePath);
          const meta = this.settings.syncedMeta[filePath];
          if (!rf) {
            const untouchedSinceSync = meta && Math.abs(file.stat.mtime - meta.lm) <= 2000 && file.stat.size === meta.sz;
            if (!untouchedSinceSync) {
              localFilesToPush.push({ file, path: filePath, isNew: true, remote: null });
              for (const anc of getAncestorPaths(filePath)) {
                if (!remoteFolders.has(anc) && this.isInSyncScope(anc, true) && this.canWritePath(anc, true) && !this.findActiveConflictForPath(anc)) {
                  localFolderSet.add(anc);
                }
              }
            }
          } else {
            const localChanged = meta
              ? (Math.abs(file.stat.mtime - meta.lm) > 2000 || file.stat.size !== meta.sz)
              : (file.stat.mtime > rf.mtimeMs + 2000);
            if (localChanged) {
              localFilesToPush.push({ file, path: filePath, isNew: false, remote: rf });
            }
          }
        }

        for (const dEntry of allLocalFolders) {
          const dirPath = dEntry.path;
          if (remoteFolders.has(dirPath)) continue;
          if (!this.isInSyncScope(dirPath, true)) { skippedOutOfScope++; continue; }
          if (!this.canWritePath(dirPath, true)) { skippedNoPerm++; continue; }
          if (this.findActiveConflictForPath(dirPath)) continue;
          localFolderSet.add(dirPath);
        }

        const localFoldersToPush = Array.from(localFolderSet).sort((a, b) => a.split('/').length - b.split('/').length);
        const pushTotal = localFoldersToPush.length + localFilesToPush.length;
        let pushDone = 0;

        for (const dirPath of localFoldersToPush) {
          pushDone++;
          progress.update(58 + (pushTotal > 0 ? (pushDone / pushTotal) * 35 : 35), `创建远端目录 (${pushDone}/${pushTotal})：${dirPath}`, pushDone, pushTotal);
          if (this.findActiveConflictForPath(dirPath)) continue;
          try {
            const baseRev = this.getBaseRevForPath(dirPath);
            await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: dirPath, baseRev, skipSync: true }) });
            this.clearFailure(dirPath);
            remoteFolders.add(dirPath);
            pushedFolders++;
          } catch (err) {
            if (err.status === 409 && err.data && err.data.error === 'conflict') {
              rememberConflict(err.data, [dirPath]);
            } else {
              this.registerFailure(dirPath, 'mkdir', err);
              failed++;
            }
          }
        }
        for (const item of localFilesToPush) {
          pushDone++;
          progress.update(58 + (pushTotal > 0 ? (pushDone / pushTotal) * 35 : 35), `上传文件 (${pushDone}/${pushTotal})：${item.path}`, pushDone, pushTotal);
          if (this.findActiveConflictForPath(item.path)) continue;
          try {
            if (item.file.extension === 'md') {
              const ok = await this.pushNote(item.file, false, true, true);
              if (ok) {
                this.clearFailure(item.path);
                for (const anc of getAncestorPaths(item.path)) this.clearFailure(anc);
                pushedFiles++;
              } else if (this.findActiveConflictForPath(item.path)) {
                rememberConflict(this.findActiveConflictForPath(item.path), [item.path]);
              } else if (this.settings.pendingFailures && this.settings.pendingFailures[item.path]) {
                failed++;
              }
            } else {
              await this.uploadBinaryFile(item.file, true);
              this.clearFailure(item.path);
              for (const anc of getAncestorPaths(item.path)) this.clearFailure(anc);
              pushedFiles++;
            }
          } catch (err) {
            if (err.status === 409 && err.data && err.data.error === 'conflict') {
              rememberConflict(err.data, [item.path]);
            } else {
              this.registerFailure(item.path, 'push', err);
              failed++;
            }
          }
        }
        if (pushedFolders > 0 || pushedFiles > 0) {
          progress.update(95, '正在触发服务端 WebDAV 同步...');
          await this.api('/api/sync', { method: 'POST' }).catch(() => {});
        }
      }

      if (logChangesOk && serverRev >= 0) {
        this.settings.lastSyncRev = Math.max(this.settings.lastSyncRev || 0, serverRev);
      }
      await this.saveSettings();
      this.updateStatusBar();

      const totalIssues = this.getAllSyncIssues().length;
      const scopeEmptyHint = (scope === 'personal' && (this.user.personalFolders || []).length === 0)
        || (scope === 'public' && (this.user.publicFolders || []).length === 0);
      const extra = [];
      if (removedLocal > 0) extra.push(`同步删除 ${removedLocal} 项`);
      if (skippedOutOfScope > 0) extra.push(`超出同步范围跳过 ${skippedOutOfScope} 项`);
      if (skippedNoPerm > 0) extra.push(`无权限跳过 ${skippedNoPerm} 项`);
      if (totalIssues > 0) extra.push(`待处理异常 ${totalIssues} 项`);
      if (scopeEmptyHint) extra.push(`当前「${SCOPE_LABELS[scope]}」未配置目录，建议切回「全部有权限目录」`);

      const summary = `拉取 ${pulled} 项，上传 ${pushedFiles} 项，新建目录 ${pushedFolders} 个${extra.length ? '，' + extra.join('，') : ''}`;
      if (detectedConflicts.length > 0 || failed > 0) {
        progress.finish(summary, 'warn');
        if (!silent) {
          this.presentSyncIssues();
        } else {
          new Notice(`⚠️ 双向同步有 ${totalIssues} 项冲突/失败，点击状态栏查看并勾选处理`);
        }
      } else {
        progress.finish(summary, 'done');
      }
    } catch (err) {
      progress.finish(`同步失败：${err.message}`, 'error');
    } finally {
      this.syncing = false;
    this.syncProgressText = '';
      this.setSyncStatusProgress(null);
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
      const serverRev = Number.isInteger(data.currentRev) ? data.currentRev : null;
      for (const [rfPath, rf] of remoteFiles.entries()) {
        const local = this.app.vault.getAbstractFileByPath(rfPath);
        const isMd = rfPath.toLowerCase().endsWith('.md');
        if (isMd) {
          const needsFetch = !(local instanceof TFile) || Math.abs(local.stat.mtime - rf.mtimeMs) > 2000;
          if (needsFetch) {
            const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
            const revVal = Number.isInteger(noteData.currentRev) ? noteData.currentRev : serverRev;
            if (local instanceof TFile) {
              const curText = await this.app.vault.read(local);
              if (curText !== noteData.content) {
                await this.app.vault.modify(local, noteData.content);
                updatedCount++;
              }
              this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, revVal);
            } else {
              await this.ensureFolder(getParentDir(rfPath));
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, revVal);
              updatedCount++;
            }
          }
        } else if (!(local instanceof TFile)) {
          const buf = await this.fetchAssetBuffer(rfPath);
          if (buf) {
            await this.ensureFolder(getParentDir(rfPath));
            const created = await this.app.vault.createBinary(rfPath, buf);
            this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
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
          const ok = await this.pushNote(file, false, false);
          if (ok) new Notice(`⬆️ 已上传新笔记「${file.name}」并触发 WebDAV 同步`);
          return;
        }
        if (localText === remoteNote.content) {
          this.setMeta(file.path, file.stat.mtime, remoteNote.mtimeMs, file.stat.size, remoteNote.hash || null, remoteNote.currentRev);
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
            this.setMeta(file.path, file.stat.mtime, remoteNote.mtimeMs, file.stat.size, remoteNote.hash || null, remoteNote.currentRev);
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
        const serverRev = Number.isInteger(treeData.currentRev) ? treeData.currentRev : null;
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
        } else if (canWrite && localChanged && remoteChanged) {
          const c = this.registerConflict({
            conflictType: 'target_modified',
            conflictPath: file.path,
            targetPath: file.path,
            message: `文件「${file.path}」在本地与服务端同时被修改，请结合版本历史确认`,
            currentRev: serverRev
          }, [file.path]);
          await this.saveSettings();
          if (c) new ConflictModal(this, c).open();
        } else {
          const buf = await this.fetchAssetBuffer(file.path);
          if (buf) {
            this.isApplyingRemote = true;
            try {
              await this.app.vault.modifyBinary(file, buf);
              this.setMeta(file.path, file.stat.mtime, rf.mtimeMs, rf.size, null, serverRev);
              await this.saveSettings();
              new Notice(`⬇️ 已从服务端拉取更新「${file.name}」`);
            } finally {
              this.isApplyingRemote = false;
            }
          }
        }
      }
    } catch (err) {
      if (err.status === 409 && err.data && err.data.error === 'conflict') {
        const c = this.registerConflict(err.data, [file.path]);
        await this.saveSettings();
        if (c) new ConflictModal(this, c).open();
      } else {
        new Notice(`❌ 同步「${file.name}」失败: ${err.message}`);
      }
    }
  }

  async syncFolderBidirectional(folder) {
    if (!(folder instanceof TFolder)) return;
    if (folder.path === '/' || folder.path === '') return this.syncNow(false);
    if (this.isIgnoredPath(folder.path)) return;
    if (this.syncing) {
      if (this.activeProgressBar && typeof this.activeProgressBar.show === 'function') {
        this.activeProgressBar.show();
      } else {
        new Notice(`⏳ 当前正在同步中${this.syncProgressText ? `（${this.syncProgressText}）` : ''}，请稍候`);
      }
      return;
    }
    if (!(await this.ensureLoggedIn(false))) return;
    this.syncing = true;
    const prefix = normalizeVaultPath(folder.path);
    const canWriteFolder = this.canWritePath(prefix, true);
    const progress = new SyncProgressBar(this, `🔄 双向同步文件夹「${folder.name}」`, false);
    let createdDirs = 0;
    let uploaded = 0;
    let pulled = 0;
    let skippedNoPerm = 0;
    let failed = 0;

    try {
      progress.update(5, '正在刷新服务端状态...');
      if (this.user.role === 'admin' || this.user.role === 'editor') {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      progress.update(12, '正在获取远端目录结构...');
      const treeData = await this.api('/api/tree?scope=all');
      const { folders: allRemoteFolders, files: allRemoteFiles } = this.flattenRemoteTree(treeData.tree);
      const remoteFolders = new Set(Array.from(allRemoteFolders).filter(d => d === prefix || d.startsWith(prefix + '/')));
      const remoteFiles = new Map();
      for (const [k, v] of allRemoteFiles.entries()) {
        if (k.startsWith(prefix + '/')) remoteFiles.set(k, v);
      }

      const dirServerRev = Number.isInteger(treeData.currentRev) ? treeData.currentRev : 0;
      const isUnderPrefix = rel => {
        const clean = normalizeVaultPath(rel);
        return clean === prefix || clean.startsWith(prefix + '/');
      };

      const { folders: localFolders, files: localFiles } = this.collectLocalItemsUnder(folder);

      const existingDirConflict = this.findActiveConflictForPath(prefix);
      if (existingDirConflict) {
        progress.finish(`目录「${prefix}」存在待处理冲突`, 'warn');
        new ConflictModal(this, existingDirConflict).open();
        return;
      }

      const detectedConflicts = [];
      const addDirConflict = (data, paths) => {
        const c = this.registerConflict(data, paths);
        if (c && !detectedConflicts.some(x => x.conflictPath === c.conflictPath)) detectedConflicts.push(c);
      };

      // 0. Reconcile incremental revision log (deletes & moves) under this folder before pushing
      progress.update(16, '正在对齐该文件夹的历史版本变更日志...');
      const hadCursor = Number.isInteger(this.settings.lastSyncRev) && this.settings.lastSyncRev >= 0;
      const logDeletedFolders = new Map();
      const logDeletedFiles = new Map();
      const logMovedAway = new Map();
      const logModifiedFiles = new Map();
      if (hadCursor && dirServerRev > this.settings.lastSyncRev) {
        try {
          const chData = await this.api(`/api/history/changes?sinceRev=${encodeURIComponent(this.settings.lastSyncRev)}&scope=all`);
          const changes = Array.isArray(chData.changes) ? chData.changes : [];
          for (const ch of changes) {
            const pathMatch = isUnderPrefix(ch.path);
            const fromMatch = ch.fromPath && isUnderPrefix(ch.fromPath);
            if (!pathMatch && !fromMatch) continue;
            if (fromMatch) {
              logMovedAway.set(ch.fromPath, ch);
              logDeletedFolders.delete(ch.fromPath);
              logDeletedFiles.delete(ch.fromPath);
            }
            if (!pathMatch) continue;
            if (ch.action === 'delete') {
              if (ch.kind === 'folder') logDeletedFolders.set(ch.path, ch);
              else logDeletedFiles.set(ch.path, ch);
              logModifiedFiles.delete(ch.path);
              logMovedAway.delete(ch.path);
            } else if (ch.action === 'create' || ch.action === 'restore' || ch.action === 'edit' || ch.action === 'sync') {
              if (ch.kind === 'folder') {
                logDeletedFolders.delete(ch.path);
                logMovedAway.delete(ch.path);
              } else {
                logDeletedFiles.delete(ch.path);
                logMovedAway.delete(ch.path);
                logModifiedFiles.set(ch.path, ch);
              }
            } else if (ch.action === 'move' || ch.action === 'rename') {
              if (ch.kind === 'folder') logDeletedFolders.delete(ch.path);
              else logDeletedFiles.delete(ch.path);
              logMovedAway.delete(ch.path);
            }
          }
        } catch {
          // Non-fatal: continue pulling & rely on baseRev/409 conflict checks when pushing
        }
      }

      const isLocalFileUntouched = f => {
        const meta = this.settings.syncedMeta[f.path];
        if (!meta) return false;
        return Math.abs(f.stat.mtime - meta.lm) <= 2000 && f.stat.size === meta.sz;
      };

      const totalWork = remoteFolders.size + remoteFiles.size + localFolders.length + localFiles.length;
      let doneWork = 0;
      const stepProgress = (phase, itemPath) => {
        doneWork++;
        const ratio = totalWork > 0 ? doneWork / totalWork : 1;
        progress.update(18 + ratio * 75, `${phase} (${doneWork}/${totalWork})：${itemPath}`, doneWork, totalWork);
      };

      let removedLocal = 0;
      // 1. Apply remote deletes/moves & pull missing or remotely changed folders/files BEFORE uploading
      this.isApplyingRemote = true;
      try {
        const dirEvents = [];
        for (const [dPath, entry] of logDeletedFolders.entries()) {
          if (!remoteFolders.has(dPath)) dirEvents.push({ dPath, entry, cType: 'parent_deleted' });
        }
        for (const [dPath, entry] of logMovedAway.entries()) {
          if (entry.kind === 'folder' && !remoteFolders.has(dPath)) dirEvents.push({ dPath, entry, cType: 'parent_moved' });
        }
        dirEvents.sort((a, b) => a.dPath.split('/').length - b.dPath.split('/').length);
        for (const ev of dirEvents) {
          const localNode = this.app.vault.getAbstractFileByPath(ev.dPath);
          if (!(localNode instanceof TFolder)) continue;
          const { folders: subDirs, files: subFiles } = this.collectLocalItemsUnder(localNode);
          const dirtyFiles = subFiles.filter(f => !isLocalFileUntouched(f));
          if (dirtyFiles.length === 0) {
            for (const f of subFiles) {
              await this.app.vault.delete(f, true).catch(() => {});
              this.deleteMetaByPrefix(f.path);
              removedLocal++;
            }
            subDirs.sort((a, b) => b.path.split('/').length - a.path.split('/').length);
            for (const d of subDirs) {
              await this.app.vault.delete(d, true).catch(() => {});
              this.deleteMetaByPrefix(d.path);
            }
            this.deleteMetaByPrefix(ev.dPath);
          } else {
            const actionLabel = ev.cType === 'parent_deleted' ? '删除' : `移动/重命名为「${ev.entry.path}」`;
            addDirConflict({
              conflictType: ev.cType,
              conflictPath: ev.dPath,
              targetPath: dirtyFiles[0].path,
              message: `文件夹「${ev.dPath}」已被 ${ev.entry.author || '其他成员'} ${actionLabel}（版本 #${ev.entry.rev}），但你本地有新增或修改的文件`,
              serverEntry: ev.entry,
              currentRev: dirServerRev
            }, dirtyFiles.map(f => f.path));
          }
        }

        const fileEvents = [];
        for (const [fPath, entry] of logDeletedFiles.entries()) {
          if (!remoteFiles.has(fPath)) fileEvents.push({ fPath, entry, cType: 'target_deleted' });
        }
        for (const [fPath, entry] of logMovedAway.entries()) {
          if (entry.kind !== 'folder' && !remoteFiles.has(fPath)) fileEvents.push({ fPath, entry, cType: 'target_moved' });
        }
        for (const ev of fileEvents) {
          if (this.findActiveConflictForPath(ev.fPath)) continue;
          const localNode = this.app.vault.getAbstractFileByPath(ev.fPath);
          if (!(localNode instanceof TFile)) continue;
          if (isLocalFileUntouched(localNode)) {
            await this.app.vault.delete(localNode, true).catch(() => {});
            this.deleteMetaByPrefix(ev.fPath);
            removedLocal++;
          } else {
            const actionLabel = ev.cType === 'target_deleted' ? '删除' : `移动/重命名为「${ev.entry.path}」`;
            addDirConflict({
              conflictType: ev.cType,
              conflictPath: ev.fPath,
              targetPath: ev.fPath,
              message: `「${ev.fPath}」已被 ${ev.entry.author || '其他成员'} ${actionLabel}（版本 #${ev.entry.rev}），但你本地仍有修改`,
              serverEntry: ev.entry,
              currentRev: dirServerRev
            }, [ev.fPath]);
          }
        }

        for (const dir of Array.from(remoteFolders).sort((a, b) => a.split('/').length - b.split('/').length)) {
          stepProgress('拉取目录', dir);
          if (this.findActiveConflictForPath(dir)) continue;
          if (!this.app.vault.getAbstractFileByPath(dir)) {
            await this.ensureFolder(dir);
          }
        }
        for (const [rfPath, rf] of remoteFiles.entries()) {
          stepProgress('检查/拉取文件', rfPath);
          if (this.findActiveConflictForPath(rfPath)) continue;
          const local = this.app.vault.getAbstractFileByPath(rfPath);
          const meta = this.settings.syncedMeta[rfPath];
          const isMd = rfPath.toLowerCase().endsWith('.md');
          const remoteChanged = !meta || logModifiedFiles.has(rfPath) || Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz;
          if (!(local instanceof TFile)) {
            await this.ensureFolder(getParentDir(rfPath));
            if (isMd) {
              const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
              const created = await this.app.vault.create(rfPath, noteData.content);
              this.setMeta(rfPath, created.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? dirServerRev);
              pulled++;
            } else {
              const buf = await this.fetchAssetBuffer(rfPath);
              if (buf) {
                const created = await this.app.vault.createBinary(rfPath, buf);
                this.setMeta(rfPath, created.stat.mtime, rf.mtimeMs, rf.size, null, dirServerRev);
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
                this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? dirServerRev);
              } else {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size, null, dirServerRev);
                  pulled++;
                }
              }
            } else if (remoteChanged && localChanged && meta) {
              const srvEntry = logModifiedFiles.get(rfPath) || null;
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText === noteData.content) {
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? dirServerRev);
                } else {
                  addDirConflict({
                    conflictType: 'target_modified',
                    conflictPath: rfPath,
                    targetPath: rfPath,
                    message: `「${rfPath}」在本地与服务端同时被修改，请对比版本历史后决定`,
                    serverEntry: srvEntry,
                    serverContent: noteData.content,
                    serverMtimeMs: noteData.mtimeMs || rf.mtimeMs,
                    serverHash: noteData.hash || null,
                    currentRev: noteData.currentRev ?? dirServerRev
                  }, [rfPath]);
                }
              } else {
                addDirConflict({
                  conflictType: 'target_modified',
                  conflictPath: rfPath,
                  targetPath: rfPath,
                  message: `文件「${rfPath}」在本地与服务端同时被修改，请确认覆盖或采用服务器版本`,
                  serverEntry: srvEntry,
                  currentRev: dirServerRev
                }, [rfPath]);
              }
            } else if (!meta && Math.abs(local.stat.mtime - rf.mtimeMs) > 2000) {
              if (isMd) {
                const noteData = await this.api(`/api/note?path=${encodeURIComponent(rfPath)}`);
                const curText = await this.app.vault.read(local);
                if (curText === noteData.content) {
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? dirServerRev);
                } else if (hadCursor) {
                  addDirConflict({
                    conflictType: 'target_exists',
                    conflictPath: rfPath,
                    targetPath: rfPath,
                    message: `本地与服务端都存在未同步过的「${rfPath}」且内容不同`,
                    serverEntry: logModifiedFiles.get(rfPath) || null,
                    serverContent: noteData.content,
                    serverMtimeMs: noteData.mtimeMs || rf.mtimeMs,
                    serverHash: noteData.hash || null,
                    currentRev: noteData.currentRev ?? dirServerRev
                  }, [rfPath]);
                } else if (rf.mtimeMs > local.stat.mtime) {
                  await this.app.vault.modify(local, noteData.content);
                  this.setMeta(rfPath, local.stat.mtime, noteData.mtimeMs || rf.mtimeMs, rf.size, noteData.hash || null, noteData.currentRev ?? dirServerRev);
                  pulled++;
                }
              } else if (local.stat.size !== rf.size && rf.mtimeMs > local.stat.mtime) {
                const buf = await this.fetchAssetBuffer(rfPath);
                if (buf) {
                  await this.app.vault.modifyBinary(local, buf);
                  this.setMeta(rfPath, local.stat.mtime, rf.mtimeMs, rf.size, null, dirServerRev);
                  pulled++;
                }
              }
            }
          }
        }
      } finally {
        this.isApplyingRemote = false;
      }

      // 2. Push local-only folders (including missing ancestors of local files) & locally new/modified files
      // Refresh local snapshot after Step 1 deletions/pulls so deleted untouched items are not re-uploaded
      const { folders: postPullFolders, files: postPullFiles } = this.collectLocalItemsUnder(folder);
      const localFolderSet = new Set(postPullFolders.map(d => normalizeVaultPath(d.path)).filter(Boolean));
      const filesToPush = [];
      for (const f of postPullFiles) {
        if (this.findActiveConflictForPath(f.path)) continue;
        const rf = remoteFiles.get(f.path);
        const meta = this.settings.syncedMeta[f.path];
        if (!rf) {
          const untouchedSinceSync = meta && Math.abs(f.stat.mtime - meta.lm) <= 2000 && f.stat.size === meta.sz;
          if (!untouchedSinceSync) {
            filesToPush.push({ file: f, isNew: true });
            for (const anc of getAncestorPaths(f.path)) {
              if (isUnderPrefix(anc) && !remoteFolders.has(anc) && this.canWritePath(anc, true) && !this.findActiveConflictForPath(anc)) {
                localFolderSet.add(anc);
              }
            }
          }
        } else {
          const localChanged = meta ? (Math.abs(f.stat.mtime - meta.lm) > 2000 || f.stat.size !== meta.sz) : (f.stat.mtime > rf.mtimeMs + 2000);
          const remoteChanged = meta ? (Math.abs(rf.mtimeMs - meta.rm) > 2000 || rf.size !== meta.sz) : (rf.mtimeMs > f.stat.mtime + 2000);
          if (localChanged && !remoteChanged) {
            filesToPush.push({ file: f, isNew: false });
          }
        }
      }

      const sortedLocalFolders = Array.from(localFolderSet).sort((a, b) => a.split('/').length - b.split('/').length);
      for (const dPath of sortedLocalFolders) {
        stepProgress('检查/创建目录', dPath);
        if (remoteFolders.has(dPath) || this.findActiveConflictForPath(dPath)) continue;
        if (!this.canWritePath(dPath, true)) { skippedNoPerm++; continue; }
        try {
          await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: dPath, baseRev: this.getBaseRevForPath(dPath), skipSync: true }) });
          this.clearFailure(dPath);
          remoteFolders.add(dPath);
          createdDirs++;
        } catch (err) {
          if (err.status === 409 && err.data && err.data.error === 'conflict') {
            addDirConflict(err.data, [dPath]);
          } else {
            this.registerFailure(dPath, 'mkdir', err);
            failed++;
          }
        }
      }

      for (const item of filesToPush) {
        const f = item.file;
        stepProgress('检查/上传文件', f.path);
        if (this.findActiveConflictForPath(f.path)) continue;
        if (!this.canWritePath(f.path, false)) { skippedNoPerm++; continue; }
        try {
          if (f.extension === 'md') {
            const ok = await this.pushNote(f, false, true, true);
            if (ok) {
              this.clearFailure(f.path);
              for (const anc of getAncestorPaths(f.path)) this.clearFailure(anc);
              uploaded++;
            } else {
              const c = this.findActiveConflictForPath(f.path);
              if (c) addDirConflict(c, [f.path]);
              else if (this.settings.pendingFailures && this.settings.pendingFailures[f.path]) failed++;
            }
          } else {
            await this.uploadBinaryFile(f, true);
            this.clearFailure(f.path);
            for (const anc of getAncestorPaths(f.path)) this.clearFailure(anc);
            uploaded++;
          }
        } catch (err) {
          if (err.status === 409 && err.data && err.data.error === 'conflict') {
            addDirConflict(err.data, [f.path]);
          } else {
            this.registerFailure(f.path, 'push', err);
            failed++;
          }
        }
      }

      if (canWriteFolder && (createdDirs > 0 || uploaded > 0)) {
        progress.update(95, '正在触发服务端 WebDAV 同步...');
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
      }
      // Note: Do NOT advance global this.settings.lastSyncRev here because only `prefix` was reconciled;
      // leaving the global cursor ensures the next full-vault syncNow() still sees deletions outside `prefix`.
      await this.saveSettings();
      const extra = [];
      if (removedLocal > 0) extra.push(`同步删除 ${removedLocal} 项`);
      if (skippedNoPerm > 0) extra.push(`无权限跳过 ${skippedNoPerm} 项`);
      if (failed > 0) extra.push(`失败 ${failed} 项`);
      if (detectedConflicts.length > 0) extra.push(`冲突 ${detectedConflicts.length} 项`);
      const summary = `拉取 ${pulled} 项，上传 ${uploaded} 项，新建目录 ${createdDirs} 个${extra.length ? '，' + extra.join('，') : ''}`;
      if (detectedConflicts.length > 0 || failed > 0) {
        progress.finish(summary, 'warn');
        this.presentSyncIssues();
      } else {
        progress.finish(summary, 'done');
      }
    } catch (err) {
      progress.finish(`同步失败：${err.message}`, 'error');
    } finally {
      this.syncing = false;
    this.syncProgressText = '';
      this.setSyncStatusProgress(null);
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
        if (this.findActiveConflictForPath(file.path)) return;
        try {
          await this.uploadBinaryFile(file, false);
          await this.saveSettings();
        } catch (err) {
          if (err.status === 409 && err.data && err.data.error === 'conflict') {
            const c = this.registerConflict(err.data, [file.path]);
            await this.saveSettings();
            if (c) new ConflictModal(this, c).open();
          } else {
            this.registerFailure(file.path, 'push', err);
            await this.saveSettings();
            this.presentSyncIssues([`failure:${file.path}`]);
            new Notice(`上传文件「${file.name}」失败: ${err.message}`);
          }
        }
      }
    }, 1200));
  }

  async pushNote(file, force = false, skipSync = false, suppressModal = false) {
    if (this.isServerSwitchPending()) return false;
    if (!force && this.findActiveConflictForPath(file.path)) return false;
    try {
      const content = await this.app.vault.read(file);
      const baseHash = force ? undefined : this.knownHashes.get(file.path);
      const baseRev = force ? undefined : this.getBaseRevForPath(file.path);
      const res = await this.api('/api/note', {
        method: 'PUT',
        body: JSON.stringify({ path: file.path, content, baseHash, baseRev, force, skipSync })
      });
      this.setMeta(file.path, file.stat.mtime, res.mtimeMs || Date.now(), res.size != null ? res.size : file.stat.size, res.hash || null, Number.isInteger(res.rev) ? res.rev : null);
      return true;
    } catch (err) {
      if (err.status === 409 && err.data && err.data.error === 'conflict') {
        const conflictEntry = this.registerConflict(err.data, [file.path]);
        await this.saveSettings();
        if (!suppressModal && conflictEntry) {
          new ConflictModal(this, conflictEntry).open();
        }
        return false;
      } else {
        this.registerFailure(file.path, 'push', err);
        if (!suppressModal) {
          this.presentSyncIssues([`failure:${file.path}`]);
        }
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
    if (this.syncing) {
      if (this.createFlushTimer) clearTimeout(this.createFlushTimer);
      this.createFlushTimer = setTimeout(() => {
        this.createFlushTimer = null;
        this.flushPendingCreates();
      }, 600);
      return;
    }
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
    const detectedConflicts = [];
    const addConflict = (data, paths) => {
      const c = this.registerConflict(data, paths);
      if (c && !detectedConflicts.some(x => x.conflictPath === c.conflictPath)) detectedConflicts.push(c);
    };

    try {
      const sortedFolders = Array.from(folderMap.values()).sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      for (const d of sortedFolders) {
        if (!this.canWritePath(d.path, true)) { skipped++; continue; }
        const existingC = this.findActiveConflictForPath(d.path);
        if (existingC) { addConflict(existingC, [d.path]); continue; }
        try {
          await this.api('/api/folder', { method: 'POST', body: JSON.stringify({ path: d.path, baseRev: this.getBaseRevForPath(d.path), skipSync: true }) });
          okFolders++;
        } catch (err) {
          if (err.status === 409 && err.data && err.data.error === 'conflict') {
            addConflict(err.data, [d.path]);
          } else {
            this.registerFailure(d.path, 'mkdir', err);
            failed++;
            lastError = err.message;
          }
        }
      }

      const allFiles = Array.from(fileMap.values());
      for (const f of allFiles) {
        if (!this.canWritePath(f.path, false)) { skipped++; continue; }
        const existingC = this.findActiveConflictForPath(f.path);
        if (existingC) { addConflict(existingC, [f.path]); continue; }
        try {
          if (f.extension === 'md') {
            const ok = await this.pushNote(f, false, true, true);
            if (ok) { this.clearFailure(f.path); okMd++; }
            else {
              const c = this.findActiveConflictForPath(f.path);
              if (c) addConflict(c, [f.path]);
              else if (this.settings.pendingFailures && this.settings.pendingFailures[f.path]) failed++;
            }
          } else {
            await this.uploadBinaryFile(f, true);
            this.clearFailure(f.path);
            okBin++;
          }
        } catch (err) {
          if (err.status === 409 && err.data && err.data.error === 'conflict') {
            addConflict(err.data, [f.path]);
          } else {
            this.registerFailure(f.path, 'push', err);
            failed++;
            lastError = err.message;
          }
        }
      }

      if (okFolders > 0 || okMd > 0 || okBin > 0) {
        await this.api('/api/sync', { method: 'POST' }).catch(() => {});
        await this.saveSettings();
      } else if (detectedConflicts.length > 0 || failed > 0) {
        await this.saveSettings();
      }

      if (detectedConflicts.length > 0 || failed > 0) {
        this.presentSyncIssues();
      }

      const total = okFolders + okMd + okBin;
      if (total > 1 || okBin > 0 || failed > 0 || skipped > 0 || detectedConflicts.length > 0) {
        const parts = [];
        if (okFolders > 0) parts.push(`文件夹 ${okFolders} 个`);
        if (okMd > 0) parts.push(`笔记 ${okMd} 篇`);
        if (okBin > 0) parts.push(`图片/附件 ${okBin} 个`);
        if (skipped > 0) parts.push(`无权限跳过 ${skipped} 项`);
        if (detectedConflicts.length > 0) parts.push(`版本冲突 ${detectedConflicts.length} 项`);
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
    if (this.findActiveConflictForPath(file.path)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(file.path, isDir)) {
      new Notice(`🔒 当前账号无权删除「${file.path}」，服务器保留原文件`);
      return;
    }
    try {
      const baseRev = this.getBaseRevForPath(file.path);
      const qs = `path=${encodeURIComponent(file.path)}${baseRev !== null ? `&baseRev=${encodeURIComponent(baseRev)}` : ''}`;
      await this.api(`/api/note?${qs}`, { method: 'DELETE' });
      this.deleteMetaByPrefix(file.path);
      await this.saveSettings();
    } catch (err) {
      if (err.status === 409 && err.data && err.data.error === 'conflict') {
        const c = this.registerConflict(err.data, [file.path]);
        await this.saveSettings();
        if (c) new ConflictModal(this, c).open();
      } else {
        this.registerFailure(file.path, 'delete', err);
        await this.saveSettings();
        this.presentSyncIssues([`failure:${file.path}`]);
        new Notice(`删除同步失败「${file.path}」: ${err.message}`);
      }
    }
  }

  async onLocalRename(file, oldPath) {
    if (this.isLocalEventSuppressed() || !this.settings.autoPushChanges || !this.user) return;
    if (this.isIgnoredPath(file.path) || this.isIgnoredPath(oldPath)) return;
    if (this.findActiveConflictForPath(oldPath) || this.findActiveConflictForPath(file.path)) return;
    const isDir = file instanceof TFolder;
    if (!this.canWritePath(oldPath, isDir) || !this.canWritePath(file.path, isDir)) {
      new Notice('🔒 当前账号无权移动或重命名受限目录内容');
      return;
    }
    try {
      const baseRev = this.getBaseRevForPath(oldPath);
      await this.api('/api/move', {
        method: 'POST',
        body: JSON.stringify({ fromPath: oldPath, toPath: file.path, baseRev })
      });
      this.renameMetaByPrefix(oldPath, file.path);
      await this.saveSettings();
    } catch (err) {
      if (err.status === 409 && err.data && err.data.error === 'conflict') {
        const c = this.registerConflict(err.data, [file.path]);
        await this.saveSettings();
        if (c) new ConflictModal(this, c).open();
      } else {
        this.registerFailure(file.path, 'move', err, { fromPath: oldPath });
        await this.saveSettings();
        this.presentSyncIssues([`failure:${file.path}`]);
        new Notice(`移动/重命名同步失败: ${err.message}`);
      }
    }
  }
};
