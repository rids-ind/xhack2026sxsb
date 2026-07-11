(function () {
  'use strict';

  // ============================================================
  // STATE
  // ============================================================
  const state = {
    openTabs: [],
    activeTab: null,
    explorerSelection: null,
    activeSidebarPanel: 'explorer',
    activeBottomPanel: 'terminal',
    editor: null,
    editorModel: null,
    dirty: new Set(),
    expandedFolders: new Set(),
    fileTreeData: [],
    fileContentCache: {},
    workspacePath: '',
    localDirectoryHandle: null,
    localFileMap: null,
    gitData: { branch: null, files: [], recentCommits: [], hasGit: false },
    terminalHistory: [],
    terminalCwd: '',
    aiMessages: [],
    aiStatus: 'idle',
    aiObjective: 'Waiting for instructions...',
    aiTool: '—',
    hfToken: localStorage.getItem('codely-hf-token') || '',
    githubToken: localStorage.getItem('codely-github-token') || '',
    githubUser: null,
    aiModel: localStorage.getItem('codely-ai-model') || 'auto',
    aiMode: localStorage.getItem('codely-ai-mode') || 'chat',
    systemPrompt: localStorage.getItem('codely-system-prompt') || 'You are Codely AI, a professional AI coding assistant integrated into a code editor. You help users write, debug, refactor, and understand code. Be concise, precise, and provide code examples when helpful. Use markdown formatting with code blocks for code.',
    backendAvailable: false,
    availableModels: [],
    generateInFlight: false,
    generateLastPrompt: '',
    generateDebounceTimer: null,
  };

  // ============================================================
  // API LAYER
  // ============================================================
  async function apiGet(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    return r.json();
  }

  async function apiPost(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    return r.json();
  }

  async function apiPut(url, body) {
    const r = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    return r.json();
  }

  async function apiDelete(url) {
    const r = await fetch(url, { method: 'DELETE' });
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    return r.json();
  }

  // ============================================================
  // FILE SYSTEM API
  // ============================================================
  function findFirstFilePath(nodes) {
    if (!nodes || !nodes.length) return null;
    for (const node of nodes) {
      if (node.type === 'file') return node.path;
      if (node.children) {
        const found = findFirstFilePath(node.children);
        if (found) return found;
      }
    }
    return null;
  }

  function normalizeLocalPath(path) {
    if (!path || typeof path !== 'string') return '';
    path = path.replace(/\\/g, '/').trim();
    path = path.replace(/^\.\//, '');
    path = path.replace(/^\//, '');
    path = path.replace(/\/+$|\/\s*$/, '');
    return path;
  }

  async function getDirectoryHandleForPath(dirPath, create) {
    if (!state.localDirectoryHandle) return null;
    const normalized = normalizeLocalPath(dirPath);
    const parts = normalized.split('/').filter(Boolean);
    let handle = state.localDirectoryHandle;
    for (const part of parts) {
      handle = await handle.getDirectoryHandle(part, { create });
    }
    return handle;
  }

  async function getFileHandleForPath(filePath, create) {
    if (!state.localDirectoryHandle) return null;
    const normalized = normalizeLocalPath(filePath);
    const parts = normalized.split('/').filter(Boolean);
    const fileName = parts.pop();
    const dirHandle = await getDirectoryHandleForPath(parts.join('/'), create);
    if (!dirHandle || !fileName) return null;
    return await dirHandle.getFileHandle(fileName, { create });
  }

  async function buildTreeFromHandle(handle, relPath) {
    const items = [];
    for await (const [name, entry] of handle.entries()) {
      const childRel = relPath ? relPath + '/' + name : name;
      if (entry.kind === 'directory') {
        items.push({
          name,
          path: childRel,
          type: 'directory',
          children: await buildTreeFromHandle(entry, childRel),
        });
      } else {
        const ext = name.includes('.') ? name.split('.').pop() : '';
        items.push({ name, path: childRel, type: 'file', ext });
      }
    }
    items.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return items;
  }

  async function loadFileTree() {
    if (state.localDirectoryHandle) {
      state.fileTreeData = await buildTreeFromHandle(state.localDirectoryHandle, '');
      renderFileTree();
      updateFileTreeSelection();
      return;
    }

    if (state.localFileMap) {
      renderFileTree();
      updateFileTreeSelection();
      return;
    }

    try {
      const data = await apiGet('/api/files');
      state.fileTreeData = data.tree;
      renderFileTree();
      updateFileTreeSelection();
    } catch { }
  }

  async function openWorkspaceDirectory(dirHandle) {
    state.localDirectoryHandle = dirHandle;
    state.localFileMap = null;
    state.fileTreeData = await buildTreeFromHandle(dirHandle, '');
    state.workspacePath = dirHandle.name;
    state.fileContentCache = {};
    state.openTabs = [];
    state.activeTab = null;
    state.dirty.clear();
    state.explorerSelection = null;
    state.expandedFolders.clear();
    state.terminalCwd = dirHandle.name || '';

    renderFileTree();
    renderTabs();
    updateBreadcrumb(null);
    clearEditorContent();
    updateFileTreeSelection();
    showToast('Opened local folder: ' + state.workspacePath);
  }

  function getLocalFallbackWorkspaceName(fileList) {
    var roots = fileList
      .map(function (file) { return file.webkitRelativePath || file.name || ''; })
      .filter(Boolean)
      .map(function (path) { return path.replace(/\\/g, '/').split('/')[0]; });

    if (roots.length === 0) return 'local';
    var firstRoot = roots[0];
    if (roots.every(function (root) { return root === firstRoot; })) {
      return firstRoot;
    }
    return 'local';
  }

  async function openWorkspaceFiles(fileList) {
    state.localDirectoryHandle = null;
    state.localFileMap = {};
    state.fileTreeData = [];

    for (const file of fileList) {
      let relPath = file.webkitRelativePath || file.name;
      relPath = relPath.replace(/\\/g, '/');
      state.localFileMap[relPath] = file;
    }

    const tree = {};
    Object.keys(state.localFileMap).forEach(function (relPath) {
      const parts = relPath.split('/');
      let node = tree;
      parts.forEach(function (part, idx) {
        if (!part) return;
        if (idx === parts.length - 1) {
          node[part] = node[part] || { __file: true, __path: relPath };
        } else {
          node[part] = node[part] || {};
          node = node[part];
        }
      });
    });

    function buildFromMap(map, relPath) {
      const items = [];
      Object.keys(map).forEach(function (key) {
        if (key === '__file' || key === '__path') return;
        const child = map[key];
        const childRel = relPath ? relPath + '/' + key : key;
        if (child.__file) {
          const ext = key.includes('.') ? key.split('.').pop() : '';
          items.push({ name: key, path: child.__path, type: 'file', ext });
        } else {
          items.push({ name: key, path: childRel, type: 'directory', children: buildFromMap(child, childRel) });
        }
      });
      items.sort(function (a, b) {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return items;
    }

    state.fileTreeData = buildFromMap(tree, '');
    // If the user selected a single file (or files from the same folder), prefer the parent folder
    var firstRel = Object.keys(state.localFileMap)[0] || '';
    var parentDir = firstRel && firstRel.includes('/') ? firstRel.split('/').slice(0, -1).join('/') : '';
    if (parentDir) {
      state.workspacePath = parentDir;
    } else {
      state.workspacePath = getLocalFallbackWorkspaceName(fileList);
    }
    state.fileContentCache = {};
    state.openTabs = [];
    state.activeTab = null;
    state.dirty.clear();
    state.explorerSelection = null;
    state.expandedFolders.clear();
    state.terminalCwd = state.workspacePath;

    renderFileTree();
    renderTabs();
    updateBreadcrumb(null);
    clearEditorContent();
    updateFileTreeSelection();
    showToast('Opened local folder: ' + state.workspacePath + ' (read-only fallback)');
  }

  async function openWorkspace(targetPath) {
    try {
      const data = await apiPost('/api/workspace', { path: targetPath });
      state.localDirectoryHandle = null;
      state.localFileMap = null;
      state.fileTreeData = data.tree || [];
      state.workspacePath = data.workspace;
      state.fileContentCache = {};
      state.openTabs = [];
      state.activeTab = null;
      state.dirty.clear();
      state.explorerSelection = null;
      state.expandedFolders.clear();
      state.terminalCwd = data.workspace;
      renderFileTree();
      renderTabs();
      updateBreadcrumb(null);
      clearEditorContent();
      updateFileTreeSelection();
      showToast('Opened project: ' + (data.workspace.split(/[/\\]/).pop() || data.workspace));
    } catch (err) {
      showToast('Could not open project: ' + (err.message || 'unknown error'));
      throw err;
    }
  }

  async function readFile(path) {
    if (state.fileContentCache[path] !== undefined) return state.fileContentCache[path];
    if (state.localFileMap && state.localFileMap[path]) {
      const file = state.localFileMap[path];
      const content = await file.text();
      state.fileContentCache[path] = content;
      return content;
    }
    if (state.localDirectoryHandle) {
      try {
        const fileHandle = await getFileHandleForPath(path, false);
        if (fileHandle) {
          const existing = await fileHandle.getFile();
          const content = await existing.text();
          state.fileContentCache[path] = content;
          return content;
        }
      } catch (err) {
        console.warn('Local read failed', err);
      }
    }
    try {
      const data = await apiGet('/api/files/content?path=' + encodeURIComponent(path));
      state.fileContentCache[path] = data.content;
      return data.content;
    } catch { return ''; }
  }

  async function writeFile(path, content) {
    state.fileContentCache[path] = content;
    if (state.localDirectoryHandle) {
      const fileHandle = await getFileHandleForPath(path, true);
      if (!fileHandle) throw new Error('Unable to get file handle for path');
      const writable = await fileHandle.createWritable();
      await writable.write(content);
      await writable.close();
      return { ok: true };
    }
    return apiPut('/api/files/content', { path, content });
  }

  async function createFile(path, type) {
    if (state.localDirectoryHandle) {
      if (type === 'directory') {
        await getDirectoryHandleForPath(path, true);
      } else {
        const fileHandle = await getFileHandleForPath(path, true);
        const writable = await fileHandle.createWritable();
        await writable.write('');
        await writable.close();
      }
      state.dirty.delete(path);
      await loadFileTree();
      return;
    }

    if (state.localFileMap) {
      throw new Error('This folder was opened via file selection fallback. Create/save is only available with a native directory picker (showDirectoryPicker()).');
    }

    await apiPost('/api/files', { path, type: type || 'file' });
    state.dirty.delete(path);
    await loadFileTree();
  }

  function findTreeNode(nodes, targetPath) {
    if (!nodes || !targetPath) return null;
    for (const node of nodes) {
      if (node.path === targetPath) return node;
      if (node.children) {
        const found = findTreeNode(node.children, targetPath);
        if (found) return found;
      }
    }
    return null;
  }

  function getParentPathForNewEntry() {
    if (!state.explorerSelection) return '';
    const node = findTreeNode(state.fileTreeData, state.explorerSelection);
    return node && node.type === 'directory' ? state.explorerSelection : '';
  }

  async function deleteFile(path) {
    await apiDelete('/api/files?path=' + encodeURIComponent(path));
    if (state.openTabs.includes(path)) closeTab(path);
    delete state.fileContentCache[path];
    state.dirty.delete(path);
    await loadFileTree();
  }

  async function renameFile(oldPath, newPath) {
    await apiPost('/api/files/rename', { path: oldPath, newPath });
    if (state.fileContentCache[oldPath] !== undefined) {
      state.fileContentCache[newPath] = state.fileContentCache[oldPath];
      delete state.fileContentCache[oldPath];
    }
    const tabIdx = state.openTabs.indexOf(oldPath);
    if (tabIdx !== -1) {
      state.openTabs[tabIdx] = newPath;
      if (state.activeTab === oldPath) state.activeTab = newPath;
    }
    state.dirty.delete(oldPath);
    await loadFileTree();
    renderTabs();
    if (state.activeTab === newPath) updateEditor(newPath);
  }

  // ============================================================
  // TERMINAL API
  // ============================================================
  function normalizeTerminalPath(path) {
    if (!path) return '';
    var parts = path.replace(/\\/g, '/').split('/').filter(function (p) { return p !== '' && p !== '.'; });
    var normalized = [];
    parts.forEach(function (part) {
      if (part === '..') {
        if (normalized.length > 0) normalized.pop();
      } else {
        normalized.push(part);
      }
    });
    return normalized.join('/');
  }

  function resolveTerminalPath(target) {
    if (!target) return '';
    target = target.trim();
    if (!target || target === '~') return '';
    if (/^[a-zA-Z]:[\\/]/.test(target) || target.startsWith('/') || target.startsWith('\\')) {
      return normalizeTerminalPath(target.replace(/^[a-zA-Z]:[\\/]/, ''));
    }
    var base = state.terminalCwd || '';
    var combined = base ? base + '/' + target : target;
    return normalizeTerminalPath(combined);
  }

  async function execCommand(command) {
    const data = await apiPost('/api/terminal/exec', {
      command,
      cwd: state.terminalCwd || undefined,
    });
    return data;
  }

  // ============================================================
  // GIT API
  // ============================================================
  async function initGitRepo() {
    if (state.localDirectoryHandle) {
      showToast('Git linking is available for the server workspace.');
      return;
    }
    try {
      await apiPost('/api/git/init', { path: state.workspacePath || '.' });
      await loadGitStatus();
      showToast('Repository linked successfully');
    } catch (err) {
      showToast('Could not link repository: ' + (err.message || 'unknown error'));
    }
  }

  async function loadGitStatus() {
    if (state.localDirectoryHandle) {
      state.gitData = { branch: null, files: [], recentCommits: [], hasGit: false };
      renderGitPanel();
      updateStatusBarGit();
      loadGitDiffInPanel();
      return;
    }
    try {
      let data = await apiGet('/api/git/status');
      if (!data.hasGit && (state.workspacePath || '').trim()) {
        try {
          await apiPost('/api/git/init', { path: state.workspacePath || '.' });
          data = await apiGet('/api/git/status');
        } catch { }
      }
      state.gitData = data;
      renderGitPanel();
      updateStatusBarGit();
      loadGitDiffInPanel();
    } catch {
      state.gitData = { branch: null, files: [], recentCommits: [], hasGit: false };
      renderGitPanel();
      updateStatusBarGit();
      loadGitDiffInPanel();
    }
  }

  async function loadGitDiffInPanel() {
    var container = document.querySelector('#pane-git-changes .git-diff');
    if (!container) return;
    var d = state.gitData;
    if (!d || !d.hasGit) {
      container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div style="padding:8px;color:var(--text-muted);font-size:12px">No git repository available for diff preview.</div>';
      return;
    }

    container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div style="padding:8px 12px;color:var(--text-muted);font-size:12px">Loading diff...</div>';
    try {
      var diffResult = await apiPost('/api/git/diff', { path: '.' });
      var diff = diffResult.diff || '';
      if (!diff.trim()) {
        container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div style="padding:8px;color:var(--text-muted);font-size:12px">No diff to display.</div>';
        return;
      }
      var lines = diff.split('\n').map(function (line) {
        var cls = line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : 'diff-context';
        return '<div class="diff-line ' + cls + '">' + escapeHtml(line) + '</div>';
      }).join('');
      container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div class="git-diff-body">' + lines + '</div>';
    } catch (err) {
      container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div style="padding:8px;color:var(--text-red);font-size:12px">Unable to load diff: ' + escapeHtml(err.message) + '</div>';
    }
  }

  async function runTests() {
    if (state.localDirectoryHandle) {
      showToast('Run tests only works with the server workspace, not native folder mode.');
      return;
    }
    const terminalTab = document.querySelector('.bottom-tab[data-panel="terminal"]');
    if (terminalTab) terminalTab.click();
    appendTerminalLine('<span style="color:var(--text-blue)">Running test command...</span>');
    try {
      const result = await execCommand('npm test -- --watchAll=false');
      if (result.stdout) appendTerminalLine('<pre>' + escapeHtml(result.stdout) + '</pre>');
      if (result.stderr) appendTerminalLine('<pre>' + escapeHtml(result.stderr) + '</pre>');
      if (result.error) {
        appendTerminalLine('<span style="color:var(--text-red)">Test runner error: ' + escapeHtml(result.error) + '</span>');
        showToast('Tests completed with errors');
      } else {
        appendTerminalLine('<span style="color:var(--text-green)">Test command finished (exit code ' + result.code + ')</span>');
        showToast('Test command finished');
      }
    } catch (err) {
      appendTerminalLine('<span style="color:var(--text-red)">Test runner failed: ' + escapeHtml(err.message) + '</span>');
      showToast('Test runner failed: ' + err.message);
    }
  }

  async function commitGit(message) {
    return apiPost('/api/git/commit', { message });
  }

  // ============================================================
  // FILE ICONS
  // ============================================================
  function getFileIcon(filename, ext) {
    var icons = {
      tsx: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#3178c6" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
      ts: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#3178c6" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
      js: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f7df1e" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
      jsx: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f7df1e" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
      css: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#663399" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 3-3 3 3"/></svg>',
      json: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f5a623" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M10 12a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1"/></svg>',
      html: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#e34f26" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m8 13 2 2 2-2"/></svg>',
      md: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4fc3f7" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M7 15h.01"/><path d="M11 15h2"/></svg>',
    };
    return icons[ext] || '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
  }

  function getLangFromExt(ext) {
    var map = { tsx: 'typescript', ts: 'typescript', js: 'javascript', jsx: 'javascript', css: 'css', json: 'json', html: 'html', md: 'markdown', py: 'python', rs: 'rust', go: 'go', java: 'java', c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml', sql: 'sql', sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'powershell', txt: 'plaintext', env: 'plaintext', gitignore: 'plaintext', dockerfile: 'dockerfile', vue: 'html', svelte: 'html', astro: 'html' };
    return map[ext] || 'plaintext';
  }

  // ============================================================
  // FILE TREE
  // ============================================================
  function buildFileTreeHTML(nodes, depth) {
    var html = '';
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var indent = depth * 16 + 8;
      var isOpen = state.expandedFolders.has(node.path);
      var isActive = node.path === state.activeTab;
      var isSelected = node.path === state.explorerSelection;

      if (node.type === 'directory') {
        html += '<div class="tree-item folder-item ' + (isSelected ? 'selected' : '') + '" data-path="' + node.path + '" style="padding-left:' + indent + 'px">';
        html += '<span class="tree-chevron ' + (isOpen ? 'expanded' : '') + '"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg></span>';
        html += '<span class="tree-icon folder-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="' + (isOpen ? '#f9e2af' : '#f5a623') + '" stroke="none"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg></span>';
        html += '<span class="tree-label">' + escapeHtml(node.name) + '</span></div>';
        html += '<div class="tree-children ' + (isOpen ? 'open' : '') + '" data-parent="' + node.path + '">';
        if (isOpen && node.children) html += buildFileTreeHTML(node.children, depth + 1);
        html += '</div>';
      } else {
        html += '<div class="tree-item file-item ' + (isActive ? 'active' : '') + ' ' + (isSelected ? 'selected' : '') + '" data-path="' + node.path + '" style="padding-left:' + indent + 'px">';
        html += '<span class="tree-icon file-icon">' + getFileIcon(node.name, node.ext) + '</span>';
        html += '<span class="tree-label">' + escapeHtml(node.name) + '</span></div>';
      }
    }
    return html;
  }

  function renderFileTree() {
    var container = document.getElementById('file-tree');
    if (!container) return;
    if (!state.fileTreeData || state.fileTreeData.length === 0) {
      container.innerHTML = '<div style="padding:12px;color:var(--text-muted);font-size:12px">Loading files...</div>';
      return;
    }
    container.innerHTML = buildFileTreeHTML(state.fileTreeData, 0);
  }

  // ============================================================
  // FILE TREE EVENTS
  // ============================================================
  function setupFileTreeEvents() {
    var tree = document.getElementById('file-tree');
    if (!tree) return;

    tree.addEventListener('click', function (e) {
      var target = e.target.closest('.tree-item');
      if (!target) return;
      var path = target.getAttribute('data-path');
      if (!path) return;

      state.explorerSelection = path;
      renderFileTree();

      if (target.classList.contains('folder-item')) {
        if (state.expandedFolders.has(path)) state.expandedFolders.delete(path);
        else state.expandedFolders.add(path);
        renderFileTree();
      } else if (target.classList.contains('file-item')) {
        openFile(path);
      }
    });

    tree.addEventListener('dblclick', function (e) {
      var target = e.target.closest('.tree-item');
      if (!target) return;
      var path = target.getAttribute('data-path');
      if (!path || target.classList.contains('folder-item')) return;
      openFile(path);
    });

    tree.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      var target = e.target.closest('.tree-item');
      if (!target) return;
      var path = target.getAttribute('data-path');
      if (!path) return;
      showContextMenu(e.clientX, e.clientY, path, target.classList.contains('folder-item'));
    });
  }

  // ============================================================
  // CONTEXT MENU
  // ============================================================
  function showContextMenu(x, y, path, isFolder) {
    removeContextMenu();
    var menu = document.createElement('div');
    menu.className = 'context-menu';
    var items = '<div class="context-menu-item" data-action="open"><span>Open</span></div>';
    if (isFolder) {
      items += '<div class="context-menu-item" data-action="new-file"><span>New File</span></div>';
      items += '<div class="context-menu-item" data-action="new-folder"><span>New Folder</span></div>';
    }
    items += '<div class="context-menu-separator"></div>';
    items += '<div class="context-menu-item" data-action="rename"><span>Rename</span></div>';
    items += '<div class="context-menu-item danger" data-action="delete"><span>Delete</span></div>';
    items += '<div class="context-menu-separator"></div>';
    items += '<div class="context-menu-item" data-action="copy-path"><span>Copy Path</span></div>';
    menu.innerHTML = items;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    document.body.appendChild(menu);

    requestAnimationFrame(function () {
      var rect = menu.getBoundingClientRect();
      if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
      if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';
    });

    setTimeout(function () {
      document.addEventListener('click', function close(e) {
        if (!menu.contains(e.target)) { removeContextMenu(); document.removeEventListener('click', close); }
      });
    }, 0);

    menu.querySelectorAll('.context-menu-item').forEach(function (item) {
      item.addEventListener('click', function () {
        var action = item.getAttribute('data-action');
        handleContextMenuAction(action, path, isFolder);
        removeContextMenu();
      });
    });
  }

  function removeContextMenu() {
    document.querySelectorAll('.context-menu').forEach(function (el) { el.remove(); });
  }

  function showInputDialog(options) {
    return new Promise(function (resolve) {
      var dialog = document.getElementById('prompt-dialog');
      var title = document.getElementById('prompt-dialog-title');
      var label = document.getElementById('prompt-dialog-label');
      var hint = document.getElementById('prompt-dialog-hint');
      var input = document.getElementById('prompt-dialog-input');
      var submit = document.getElementById('prompt-dialog-submit');
      var cancel = document.getElementById('prompt-dialog-cancel');
      var close = document.getElementById('prompt-dialog-close');
      if (!dialog || !title || !label || !input || !submit || !cancel || !close) {
        resolve(null);
        return;
      }

      title.textContent = options.title || 'Input';
      label.textContent = options.label || 'Value';
      hint.textContent = options.hint || 'Enter a value.';
      input.placeholder = options.placeholder || '';
      input.value = options.defaultValue || '';
      submit.textContent = options.submitLabel || 'Continue';

      function finish(value) {
        dialog.style.display = 'none';
        input.removeEventListener('keydown', handleKey);
        submit.removeEventListener('click', handleSubmit);
        cancel.removeEventListener('click', handleCancel);
        close.removeEventListener('click', handleCancel);
        dialog.removeEventListener('click', handleOverlay);
        resolve(value);
      }

      function handleSubmit() {
        finish(input.value.trim());
      }

      function handleCancel() {
        finish(null);
      }

      function handleOverlay(e) {
        if (e.target === dialog) finish(null);
      }

      function handleKey(e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleSubmit();
        } else if (e.key === 'Escape') {
          handleCancel();
        }
      }

      submit.addEventListener('click', handleSubmit);
      cancel.addEventListener('click', handleCancel);
      close.addEventListener('click', handleCancel);
      dialog.addEventListener('click', handleOverlay);
      input.addEventListener('keydown', handleKey);
      dialog.style.display = 'flex';
      requestAnimationFrame(function () { input.focus(); input.select(); });
    });
  }

  function handleContextMenuAction(action, path, isFolder) {
    if (!action) return;
    switch (action) {
      case 'open':
        if (!isFolder) openFile(path);
        break;
      case 'copy-path':
        navigator.clipboard.writeText(path);
        showToast('Path copied');
        break;
      case 'new-file':
        {
          showInputDialog({ title: 'Create File', label: 'File Name', hint: 'Choose a file name for the new file.', placeholder: 'new-file.txt', defaultValue: 'new-file.txt' }).then(function (name) {
            if (!name) return;
            var fullPath = path + '/' + name;
            createFile(fullPath, 'file').then(function () { openFile(fullPath); });
          });
        }
        break;
      case 'new-folder':
        {
          showInputDialog({ title: 'Create Folder', label: 'Folder Name', hint: 'Choose a folder name for the new directory.', placeholder: 'new-folder', defaultValue: 'new-folder' }).then(function (name) {
            if (!name) return;
            createFile(path + '/' + name, 'directory');
          });
        }
        break;
      case 'rename':
        {
          var oldName = path.split('/').pop();
          showInputDialog({ title: 'Rename', label: 'New Name', hint: 'Choose a new name for this item.', placeholder: oldName, defaultValue: oldName }).then(function (name) {
            if (!name || name === oldName) return;
            var parts = path.split('/');
            parts[parts.length - 1] = name;
            renameFile(path, parts.join('/'));
          });
        }
        break;
      case 'delete':
        if (confirm('Delete "' + path + '"?')) deleteFile(path);
        break;
    }
  }

  function setupExplorerToolbar() {
    var newFileBtn = document.getElementById('explorer-new-file');
    var newFolderBtn = document.getElementById('explorer-new-folder');
    var collapseBtn = document.getElementById('explorer-collapse');
    var openProjectBtn = document.getElementById('explorer-open-workspace');

    var workspaceInput = document.getElementById('workspace-folder-input');
    if (openProjectBtn) {
      openProjectBtn.addEventListener('click', async function () {
        if (window.showDirectoryPicker) {
          try {
            const dirHandle = await window.showDirectoryPicker();
            await openWorkspaceDirectory(dirHandle);
            return;
          } catch (err) {
            if (err.name !== 'AbortError') {
              showToast('Could not open folder: ' + err.message);
            }
          }
        }

        if (workspaceInput) {
          workspaceInput.click();
          return;
        }

        showToast('Native directory picker unavailable. Use a secure browser or localhost in a modern browser to open projects for AI file actions.');
        return;
      });
    }

    if (workspaceInput) {
      workspaceInput.addEventListener('change', async function (event) {
        var files = Array.from(event.target.files || []);
        if (files.length) {
          try {
            await openWorkspaceFiles(files);
          } catch (err) {
            showToast('Could not open workspace: ' + err.message);
          }
        }
        event.target.value = '';
      });
    }

    if (newFileBtn) {
      newFileBtn.addEventListener('click', function () {
        var parentPath = getParentPathForNewEntry();
        showInputDialog({ title: 'Create File', label: 'File Name', hint: 'Choose a file name for the new file.', placeholder: 'new-file.txt', defaultValue: 'new-file.txt' }).then(function (name) {
          if (!name) return;
          var fullPath = parentPath ? parentPath + '/' + name : name;
          createFile(fullPath, 'file').then(function () {
            state.explorerSelection = fullPath;
            openFile(fullPath);
          }).catch(function (err) { showToast('Create failed: ' + err.message); });
        });
      });
    }

    if (newFolderBtn) {
      newFolderBtn.addEventListener('click', function () {
        var parentPath = getParentPathForNewEntry();
        showInputDialog({ title: 'Create Folder', label: 'Folder Name', hint: 'Choose a folder name for the new directory.', placeholder: 'new-folder', defaultValue: 'new-folder' }).then(function (name) {
          if (!name) return;
          var fullPath = parentPath ? parentPath + '/' + name : name;
          createFile(fullPath, 'directory').then(function () {
            state.explorerSelection = fullPath;
            loadFileTree();
            showToast('Folder created');
          }).catch(function (err) { showToast('Create failed: ' + err.message); });
        });
      });
    }

    if (collapseBtn) {
      collapseBtn.addEventListener('click', function () {
        state.expandedFolders.clear();
        renderFileTree();
        showToast('Collapsed folders');
      });
    }
  }

  // ============================================================
  // TOAST
  // ============================================================
  function showToast(msg) {
    var t = document.createElement('div');
    t.className = 'notification-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2500);
  }

  // ============================================================
  // TABS
  // ============================================================
  function renderTabs() {
    var container = document.getElementById('tabs-container');
    if (!container) return;
    if (state.openTabs.length === 0) {
      container.innerHTML = '<div style="padding:0 14px;font-size:12px;color:var(--text-muted)">No files open</div>';
      return;
    }
    container.innerHTML = state.openTabs.map(function (path) {
      var filename = path.split('/').pop() || path;
      var isActive = path === state.activeTab;
      var isDirty = state.dirty.has(path);
      var ext = path.includes('.') ? path.split('.').pop() || '' : '';
      return '<button class="tab ' + (isActive ? 'active' : '') + (isDirty ? ' dirty' : '') + '" data-path="' + path + '">' +
        '<span class="tab-icon">' + getFileIcon(filename, ext) + '</span>' +
        '<span class="tab-label">' + escapeHtml(filename) + '</span>' +
        (isDirty ? '<span class="tab-dot"></span>' : '') +
        '<span class="tab-close" data-close="' + path + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span></button>';
    }).join('');

    container.querySelectorAll('.tab').forEach(function (tab) {
      tab.addEventListener('click', function (e) {
        var closeBtn = e.target.closest('.tab-close');
        if (closeBtn) { e.stopPropagation(); var p = closeBtn.getAttribute('data-close'); if (p) closeTab(p); return; }
        var p = tab.getAttribute('data-path');
        if (p) switchTab(p);
      });
      tab.addEventListener('mousedown', function (e) {
        if (e.button === 1) { e.preventDefault(); var p = tab.getAttribute('data-path'); if (p) closeTab(p); }
      });
    });
  }

  function setWorkspaceFromFile(path) {
    if (!path) return;

    var cleanPath = path.replace(/\\/g, '/');
    var parts = cleanPath.split('/');
    var folder = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    state.workspacePath = folder;
    state.terminalCwd = folder;
  }

  function openFile(path) {
    setWorkspaceFromFile(path);
    if (!state.openTabs.includes(path)) state.openTabs.push(path);
    state.activeTab = path;
    state.explorerSelection = path;
    renderTabs();
    updateBreadcrumb(path);
    updateFileTreeSelection();
    loadFileIntoEditor(path);
  }

  function switchTab(path) {
    state.activeTab = path;
    renderTabs();
    updateBreadcrumb(path);
    updateFileTreeSelection();
    loadFileIntoEditor(path);
  }

  function loadFileIntoEditor(path) {
    var content = state.fileContentCache[path];
    if (content !== undefined) {
      updateEditorContent(path, content);
      return;
    }
    readFile(path).then(function (c) {
      updateEditorContent(path, c);
    });
  }

  function updateEditorContent(path, content) {
    var ext = path.includes('.') ? path.split('.').pop() || '' : '';
    var lang = getLangFromExt(ext);
    if (state.editor && typeof monaco !== 'undefined') {
      var uri = monaco.Uri.parse('file:///' + path);
      var model = monaco.editor.getModel(uri);
      if (!model) {
        model = monaco.editor.createModel(content, lang, uri);
      }
      state.editor.setModel(model);
      state.editorModel = model;
      monaco.editor.setModelLanguage(model, lang);
    } else {
      var ta = document.querySelector('#editor-container textarea');
      if (ta) ta.value = content;
    }
    updateStatusPosition();
  }

  function closeTab(path) {
    var idx = state.openTabs.indexOf(path);
    if (idx === -1) return;
    state.openTabs.splice(idx, 1);
    state.dirty.delete(path);
    if (state.activeTab === path) {
      state.activeTab = state.openTabs.length > 0 ? state.openTabs[Math.min(idx, state.openTabs.length - 1)] : null;
    }
    renderTabs();
    if (state.activeTab) { loadFileIntoEditor(state.activeTab); updateBreadcrumb(state.activeTab); }
    else { clearEditorContent(); updateBreadcrumb(null); }
    updateFileTreeSelection();
  }

  function clearEditorContent() {
    if (state.editor && typeof monaco !== 'undefined') {
      state.editor.setValue('');
    }
  }

  function updateFileTreeSelection() {
    document.querySelectorAll('.tree-item.active, .tree-item.selected').forEach(function (el) { el.classList.remove('active'); el.classList.remove('selected'); });
    if (state.activeTab) {
      var activeEl = document.querySelector('.file-item[data-path="' + state.activeTab + '"]');
      if (activeEl) activeEl.classList.add('active');
    }
    if (state.explorerSelection) {
      var selectedEl = document.querySelector('.tree-item[data-path="' + state.explorerSelection + '"]');
      if (selectedEl) selectedEl.classList.add('selected');
    }
  }

  // ============================================================
  // BREADCRUMB
  // ============================================================
  function getBreadcrumbRootLabel(path) {
    if (path) return path.split(/[/\\]/).pop() || 'file';
    if (state.workspacePath) return state.workspacePath.split(/[/\\]/).pop() || 'workspace';
    return 'workspace';
  }

  function updateBreadcrumb(path) {
    var bar = document.getElementById('breadcrumb-bar');
    if (!bar) return;
    if (!path) { bar.innerHTML = '<span class="breadcrumb-root">' + escapeHtml(getBreadcrumbRootLabel(path)) + '</span>'; return; }
    var parts = path.split('/');
    var filename = parts.pop() || '';
    var html = '<span class="breadcrumb-root">' + escapeHtml(getBreadcrumbRootLabel(path)) + '</span>';
    parts.forEach(function (dir) {
      html += '<span class="breadcrumb-sep">/</span><span class="breadcrumb-item">' + escapeHtml(dir) + '</span>';
    });
    html += '<span class="breadcrumb-sep">/</span><span class="breadcrumb-item active">' + escapeHtml(filename) + '</span>';
    bar.innerHTML = html;
  }

  // ============================================================
  // MONACO EDITOR
  // ============================================================
  function initMonaco() {
    var container = document.getElementById('editor-container');
    if (!container) return;
    if (typeof monaco === 'undefined') { createFallbackEditor(); return; }

    state.editor = monaco.editor.create(container, {
      value: state.activeTab && state.fileContentCache[state.activeTab] || '',
      language: 'typescript',
      theme: 'vs-dark',
      minimap: { enabled: true, scale: 2, showSlider: 'mouseover' },
      scrollBeyondLastLine: false,
      fontSize: 14,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', monospace",
      lineNumbers: 'on',
      renderLineHighlight: 'all',
      cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: 'on',
      smoothScrolling: true,
      padding: { top: 16 },
      bracketPairColorization: { enabled: true },
      autoIndent: 'full',
      formatOnPaste: true,
      tabSize: 2,
      automaticLayout: true,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      overviewRulerBorder: false,
      contextmenu: true,
      quickSuggestions: true,
      folding: true,
      foldingHighlight: true,
      renderWhitespace: 'selection',
    });

    state.editor.onDidChangeModelContent(function () {
      if (state.activeTab) {
        state.dirty.add(state.activeTab);
        renderTabs();
      }
      maybeTriggerCodeGeneration();
    });

    state.editor.onDidChangeCursorPosition(function (e) {
      var el = document.getElementById('status-position');
      if (el) el.textContent = 'Ln ' + e.position.lineNumber + ', Col ' + e.position.column;
    });

    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, function () { saveFile(); });
    registerAIErrorFixCodeActions();
  }

  function createFallbackEditor() {
    var container = document.getElementById('editor-container');
    if (!container) return;
    var ta = document.createElement('textarea');
    ta.style.cssText = 'width:100%;height:100%;background:#1e1e2e;color:#cdd6f4;border:none;outline:none;font-family:JetBrains Mono,monospace;font-size:14px;padding:16px;resize:none;tab-size:2';
    ta.value = state.fileContentCache[state.activeTab] || '';
    ta.addEventListener('input', function () { if (state.activeTab) { state.dirty.add(state.activeTab); renderTabs(); } maybeTriggerCodeGeneration(); });
    ta.addEventListener('keydown', function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveFile(); } });
    container.innerHTML = '';
    container.appendChild(ta);
  }

  function updateStatusPosition() {
    if (state.editor && typeof monaco !== 'undefined') {
      var pos = state.editor.getPosition();
      if (pos) {
        var el = document.getElementById('status-position');
        if (el) el.textContent = 'Ln ' + pos.lineNumber + ', Col ' + pos.column;
      }
    }
  }

  // ============================================================
  // SAVE
  // ============================================================
  function saveFile() {
    if (!state.activeTab) return;
    var content;
    if (state.editor && typeof monaco !== 'undefined') {
      content = state.editor.getValue();
    } else {
      var ta = document.querySelector('#editor-container textarea');
      if (ta) content = ta.value;
    }
    if (content === undefined) return;
    writeFile(state.activeTab, content).then(function () {
      state.dirty.delete(state.activeTab);
      renderTabs();
      showToast('Saved ' + state.activeTab.split('/').pop());
      loadGitStatus();
      // After save, automatically request AI to fix issues in the saved file
      runAutoFixOnSave(state.activeTab, content).catch(function (err) {
        console.warn('Auto-fix failed:', err);
      });
    }).catch(function (err) {
      showToast('Save failed: ' + err.message);
    });
  }

  async function runAutoFixOnSave(path, content) {
    if (!path) return;
    // Only attempt auto-fix when backend or simulation is available
    var modelKey = state.aiModel === 'auto' ? (state.hfToken ? 'zephyr' : 'flan') : state.aiModel;
    var prompt = 'The file "' + path + '" was just saved. Analyze the following content and return a JSON object ONLY with an "actions" array. If fixes are needed, include a single update action with type:"update", path: "' + path + '", and the corrected "content". If no fixes are necessary, return {"actions": []}.\n\n' + content;
    addAIMessage('user', 'Auto-fix: analyze and return JSON actions for the saved file.');
    try {
      // sendToAI will handle applying actions when returned as actionPayload or files
      await sendToAI(prompt, { runTests: false, retryOnFailure: false, retryCount: 0 });
    } catch (err) {
      console.warn('runAutoFixOnSave error', err);
    }
  }

  // ============================================================
  // ACTIVITY BAR
  // ============================================================
  function setupActivityBar() {
    document.querySelectorAll('.activity-btn[data-panel]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var panel = btn.getAttribute('data-panel');
        if (!panel) return;
        document.querySelectorAll('.activity-btn').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        document.querySelectorAll('.sidebar-panel').forEach(function (p) { p.classList.remove('active'); });
        var target = document.getElementById('panel-' + panel);
        if (target) target.classList.add('active');
        if (panel === 'source-control') loadGitStatus();
      });
    });
  }

  // ============================================================
  // BOTTOM PANEL
  // ============================================================
  function setupBottomPanel() {
    document.querySelectorAll('.bottom-tab[data-panel]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        var panel = tab.getAttribute('data-panel');
        document.querySelectorAll('.bottom-tab').forEach(function (t) { t.classList.remove('active'); });
        tab.classList.add('active');
        document.querySelectorAll('.bottom-pane').forEach(function (p) { p.classList.remove('active'); });
        var target = document.getElementById('pane-' + panel);
        if (target) target.classList.add('active');
        if (panel === 'git-changes') loadGitDiffInPanel();
      });
    });

    document.getElementById('panel-toggle')?.addEventListener('click', function () {
      var p = document.getElementById('bottom-panel');
      if (p) p.style.display = p.style.display === 'none' ? 'flex' : 'none';
    });
  }

  // ============================================================
  // TERMINAL (REAL)
  // ============================================================
  function setupTerminal() {
    var input = document.getElementById('terminal-input');
    if (!input) return;
    var content = document.getElementById('terminal-content');
    if (content && content.children.length <= 1) {
      content.innerHTML = '<div class="terminal-line"><span style="color:var(--text-muted)">Codely Terminal — type commands and press Enter</span></div>';
    }

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        var cmd = input.value.trim();
        if (!cmd) return;
        input.value = '';
        appendTerminalLine('<span class="terminal-prompt">$</span> ' + escapeHtml(cmd));

        if (cmd === 'clear' || cmd === 'cls') {
          if (content) content.innerHTML = '';
          return;
        }

        if (cmd === 'cd' || cmd === 'cd ~') {
          state.terminalCwd = '';
          appendTerminalLine('<span style="color:var(--text-muted)">Changed directory to workspace root</span>');
          return;
        }

        if (cmd.startsWith('cd ')) {
          var dir = cmd.substring(3).trim();
          state.terminalCwd = resolveTerminalPath(dir);
          appendTerminalLine('<span style="color:var(--text-muted)">Changed directory to ' + (state.terminalCwd || '.') + '</span>');
          return;
        }

        execCommand(cmd).then(function (data) {
          if (data.stdout) {
            data.stdout.split('\n').forEach(function (line) {
              if (line.trim()) appendTerminalLine('<span>' + escapeHtml(line) + '</span>');
            });
          }
          if (data.stderr) {
            data.stderr.split('\n').forEach(function (line) {
              if (line.trim()) appendTerminalLine('<span style="color:var(--text-red)">' + escapeHtml(line) + '</span>');
            });
          }
          if (data.code !== 0 && !data.stdout && !data.stderr) {
            appendTerminalLine('<span style="color:var(--text-red)">Command failed (code ' + data.code + ')</span>');
          }
          if (content) content.scrollTop = content.scrollHeight;
        }).catch(function (err) {
          appendTerminalLine('<span style="color:var(--text-red)">Error: ' + escapeHtml(err.message) + '</span>');
        });
      }
    });
  }

  function appendTerminalLine(html) {
    var content = document.getElementById('terminal-content');
    if (!content) return;
    var line = document.createElement('div');
    line.className = 'terminal-line';
    line.innerHTML = html;
    content.appendChild(line);
    content.scrollTop = content.scrollHeight;
  }

  // ============================================================
  // GIT PANEL
  // ============================================================
  function renderGitPanel() {
    var container = document.getElementById('sc-files');
    if (!container) return;
    var d = state.gitData;
    if (!d || !d.hasGit) {
      container.innerHTML = '<div style="padding:8px 12px;color:var(--text-muted);font-size:12px">No git repository linked yet</div>';
      var githubInfo = document.getElementById('sc-github-info');
      if (githubInfo) githubInfo.textContent = state.githubUser ? 'GitHub: ' + state.githubUser.login : 'GitHub: not connected';
      return;
    }
    if (d.files.length === 0) {
      container.innerHTML = '<div style="padding:8px 12px;color:var(--text-muted);font-size:12px">No changes</div>';
      return;
    }
    container.innerHTML = d.files.map(function (f) {
      var cls = f.type === 'modified' ? 'modified' : f.type === 'added' || f.type === 'untracked' ? 'added' : 'deleted';
      var color = f.type === 'modified' ? '#e2b714' : f.type === 'added' || f.type === 'untracked' ? '#4ec9b0' : '#f14c4c';
      return '<div class="sc-file ' + cls + '" data-path="' + f.path + '">' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="' + color + '" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>' +
        '<span>' + escapeHtml(f.path) + '</span></div>';
    }).join('');

    // Update counts
    var countEl = document.querySelector('.sc-section:first-child .sc-count');
    if (countEl) countEl.textContent = d.files.length;

    // Update branch
    var branchEl = document.querySelector('.sc-branch span');
    if (branchEl) branchEl.textContent = d.branch || 'no branch';

    // Click to open file
    container.querySelectorAll('.sc-file').forEach(function (el) {
      el.addEventListener('click', function () {
        var p = el.getAttribute('data-path');
        if (p) openFile(p);
      });
    });

    // Commit button
    var commitBtn = document.querySelector('.sc-commit-btn');
    var commitInput = document.querySelector('.sc-commit-input');
    if (commitBtn && commitInput) {
      commitBtn.onclick = function () {
        var msg = commitInput.value.trim();
        if (!msg) { showToast('Enter a commit message'); return; }
        commitBtn.textContent = 'Committing...';
        commitGit(msg).then(function () {
          commitInput.value = '';
          commitBtn.textContent = 'Commit';
          showToast('Committed successfully');
          loadGitStatus();
        }).catch(function (err) {
          commitBtn.textContent = 'Commit';
          showToast('Commit failed: ' + err.message);
        });
      };
      commitInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && e.ctrlKey) commitBtn.click();
      });
    }

    var testBtn = document.getElementById('sc-test-btn');
    var githubBtn = document.getElementById('sc-github-login-btn');
    var repoLinkBtn = document.getElementById('sc-link-repo-btn');
    var codeDetectorBtn = document.getElementById('ai-code-detector-btn');
    if (testBtn) testBtn.addEventListener('click', function () { runTests(); });
    if (githubBtn) githubBtn.addEventListener('click', function () { if (window.openAISettingsDialog) window.openAISettingsDialog(); });
    if (repoLinkBtn) repoLinkBtn.addEventListener('click', function () { initGitRepo(); });
    if (codeDetectorBtn) codeDetectorBtn.addEventListener('click', function () { triggerAIErrorDetector(); });
  }

  function updateStatusBarGit() {
    var el = document.querySelector('.status-git span');
    if (el) {
      var d = state.gitData;
      el.textContent = d.branch ? d.branch + (d.files.length > 0 ? ' *' : '') : 'no git';
    }
  }

  function loadGitDiffInPanel() {
    var container = document.querySelector('#pane-git-changes .git-diff');
    if (!container) return;
    var d = state.gitData;
    if (!d || !d.hasGit || d.files.length === 0) {
      container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span></div><div style="padding:8px;color:var(--text-muted);font-size:12px">No changes to display</div>';
      return;
    }
    container.innerHTML = '<div class="git-diff-header"><span>CHANGES</span><button class="git-discard-all">Discard All</button></div>';
    d.files.forEach(function (f) {
      if (f.type === 'deleted') return;
      var div = document.createElement('div');
      div.className = 'git-diff-file';
      div.innerHTML = '<div class="git-diff-filename">' + escapeHtml(f.path) + '</div><div class="git-diff-lines"><div class="diff-line" style="padding:8px;color:var(--text-muted);font-size:11px">Modified</div></div>';
      container.appendChild(div);
    });
  }

  // ============================================================
  // SEARCH (via API)
  // ============================================================
  function setupSearch() {
    var input = document.getElementById('search-input');
    var results = document.getElementById('search-results');
    var stats = document.getElementById('search-stats');
    if (!input) return;

    var debounceTimer;
    input.addEventListener('input', function () {
      clearTimeout(debounceTimer);
      var query = input.value.toLowerCase().trim();
      if (!query) {
        if (results) results.innerHTML = '';
        if (stats) stats.textContent = 'No results found';
        return;
      }
      debounceTimer = setTimeout(function () {
        searchFiles(query, results, stats);
      }, 300);
    });
  }

  function searchFiles(query, resultsEl, statsEl) {
    // Search in currently loaded file cache
    var matches = [];
    Object.keys(state.fileContentCache).forEach(function (path) {
      var content = state.fileContentCache[path];
      if (!content) return;
      var lines = content.split('\n');
      lines.forEach(function (line, i) {
        if (line.toLowerCase().includes(query)) {
          matches.push({ file: path, line: i + 1, content: line.trim() });
        }
      });
    });

    if (matches.length === 0) {
      if (resultsEl) resultsEl.innerHTML = '';
      if (statsEl) statsEl.textContent = 'No results found';
      return;
    }

    if (statsEl) statsEl.textContent = matches.length + ' result' + (matches.length > 1 ? 's' : '') + ' found';
    if (resultsEl) {
      resultsEl.innerHTML = matches.slice(0, 30).map(function (m) {
        var re = new RegExp('(' + query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
        var hl = m.content.replace(re, '<span style="color:var(--text-yellow);font-weight:600">$1</span>');
        return '<div class="search-result-item" data-path="' + m.file + '">' +
          '<span>' + escapeHtml(m.file) + '</span>' +
          '<span class="search-result-line">:' + m.line + '</span>' +
          '<div style="font-size:11px;color:var(--text-muted);padding-left:12px;font-family:var(--font-mono)">' + hl + '</div></div>';
      }).join('');

      resultsEl.querySelectorAll('.search-result-item').forEach(function (item) {
        item.addEventListener('click', function () {
          var p = item.getAttribute('data-path');
          if (p) openFile(p);
        });
      });
    }
  }

  // ============================================================
  // AI SETTINGS DIALOG
  // ============================================================
  function setupSettingsDialog() {
    var dialog = document.getElementById('settings-dialog');
    var configBtn = document.getElementById('ai-config-btn');
    var closeBtn = document.getElementById('dialog-close');
    var cancelBtn = document.getElementById('dialog-cancel');
    var saveBtn = document.getElementById('dialog-save');
    var tokenInput = document.getElementById('hf-token-input');
    var tokenToggle = document.getElementById('hf-token-toggle');
    var githubTokenInput = document.getElementById('github-token-input');
    var githubTokenToggle = document.getElementById('github-token-toggle');
    var githubLoginBtn = document.getElementById('github-login-btn');
    var githubLogoutBtn = document.getElementById('github-logout-btn');
    var githubStatus = document.getElementById('github-token-status');
    var modelSelect = document.getElementById('hf-model-select');
    var systemPrompt = document.getElementById('hf-system-prompt');

    function updateGitHubInfoDisplay() {
      var scInfo = document.getElementById('sc-github-info');
      if (scInfo) scInfo.textContent = state.githubUser ? 'GitHub: ' + state.githubUser.login : 'GitHub: not connected';
      if (!githubStatus) return;
      if (state.githubUser) {
        githubStatus.textContent = 'Connected as ' + state.githubUser.login;
        githubStatus.className = 'dialog-status ok';
      } else if (state.githubToken) {
        githubStatus.textContent = 'Token loaded. Verify to confirm access.';
        githubStatus.className = 'dialog-status info';
      } else {
        githubStatus.textContent = 'No GitHub token saved';
        githubStatus.className = 'dialog-status info';
      }
    }

    async function verifyGitHubToken() {
      if (!state.githubToken) {
        showToast('Enter a GitHub token first');
        return;
      }
      if (githubStatus) {
        githubStatus.textContent = 'Verifying GitHub token...';
        githubStatus.className = 'dialog-status info';
      }
      try {
        var resp = await fetch('https://api.github.com/user', {
          headers: {
            Authorization: 'Bearer ' + state.githubToken,
            Accept: 'application/vnd.github.v3+json',
          },
        });
        if (!resp.ok) throw new Error('GitHub verification failed (' + resp.status + ')');
        var user = await resp.json();
        state.githubUser = user;
        if (githubStatus) {
          githubStatus.textContent = 'Connected as ' + user.login;
          githubStatus.className = 'dialog-status ok';
        }
        showToast('GitHub login verified');
        updateGitHubInfoDisplay();
      } catch (err) {
        state.githubUser = null;
        if (githubStatus) {
          githubStatus.textContent = 'GitHub verification failed';
          githubStatus.className = 'dialog-status error';
        }
        showToast('GitHub login failed: ' + err.message);
        updateGitHubInfoDisplay();
      }
    }

    function logoutGitHub() {
      state.githubToken = '';
      state.githubUser = null;
      localStorage.removeItem('codely-github-token');
      if (githubTokenInput) githubTokenInput.value = '';
      updateGitHubInfoDisplay();
      showToast('GitHub logged out');
    }

    function openDialog() {
      if (!dialog) return;
      if (tokenInput) tokenInput.value = state.hfToken;
      if (githubTokenInput) githubTokenInput.value = state.githubToken;
      if (systemPrompt) systemPrompt.value = state.systemPrompt;
      if (tokenInput) tokenInput.type = 'password';
      if (githubTokenInput) githubTokenInput.type = 'password';
      updateModelSelect();
      updateGitHubInfoDisplay();
      dialog.style.display = 'flex';
      checkServerFromDialog();
    }

    if (configBtn) configBtn.addEventListener('click', openDialog);
    function closeDialog() { if (dialog) dialog.style.display = 'none'; }
    if (closeBtn) closeBtn.addEventListener('click', closeDialog);
    if (cancelBtn) cancelBtn.addEventListener('click', closeDialog);
    if (dialog) dialog.addEventListener('click', function (e) { if (e.target === dialog) closeDialog(); });
    if (tokenToggle) tokenToggle.addEventListener('click', function () { if (tokenInput) tokenInput.type = tokenInput.type === 'password' ? 'text' : 'password'; });

    if (saveBtn) saveBtn.addEventListener('click', function () {
      state.hfToken = (tokenInput ? tokenInput.value.trim() : '');
      state.githubToken = (githubTokenInput ? githubTokenInput.value.trim() : '');
      state.aiModel = (modelSelect ? modelSelect.value : 'auto');
      state.systemPrompt = (systemPrompt ? systemPrompt.value.trim() : state.systemPrompt);
      localStorage.setItem('codely-hf-token', state.hfToken);
      localStorage.setItem('codely-github-token', state.githubToken);
      localStorage.setItem('codely-ai-model', state.aiModel);
      localStorage.setItem('codely-system-prompt', state.systemPrompt);
      updateModelBadge();
      updateGitHubInfoDisplay();
      closeDialog();
      showToast('AI settings saved');
    });

    if (tokenInput) tokenInput.addEventListener('input', function () {
      var token = tokenInput.value.trim();
      var status = document.getElementById('hf-token-status');
      if (!status) return;
      if (token && !token.startsWith('hf_')) { status.textContent = 'Token should start with "hf_"'; status.className = 'dialog-status error'; }
      else if (token) { status.textContent = 'Token looks valid'; status.className = 'dialog-status ok'; }
      else { status.textContent = 'No token — using free models'; status.className = 'dialog-status info'; }
    });

    if (githubTokenInput) githubTokenInput.addEventListener('input', function () {
      var token = githubTokenInput.value.trim();
      var status = document.getElementById('github-token-status');
      if (!status) return;
      if (token && !token.startsWith('ghp_') && !token.startsWith('gho_') && !token.startsWith('github_pat_')) {
        status.textContent = 'Token should start with "ghp_", "gho_", or "github_pat_"';
        status.className = 'dialog-status error';
      } else if (token) {
        status.textContent = 'GitHub token looks valid';
        status.className = 'dialog-status ok';
      } else {
        status.textContent = 'No GitHub token saved';
        status.className = 'dialog-status info';
      }
    });

    if (githubTokenToggle) githubTokenToggle.addEventListener('click', function () { if (githubTokenInput) githubTokenInput.type = githubTokenInput.type === 'password' ? 'text' : 'password'; });
    if (githubLoginBtn) githubLoginBtn.addEventListener('click', function () { if (githubTokenInput) { state.githubToken = githubTokenInput.value.trim(); localStorage.setItem('codely-github-token', state.githubToken); verifyGitHubToken(); } });
    if (githubLogoutBtn) githubLogoutBtn.addEventListener('click', logoutGitHub);

    if (modelSelect) modelSelect.addEventListener('change', function () { updateModelInfo(modelSelect.value); });

    // Expose a global opener so other UI can trigger the settings dialog
    window.openAISettingsDialog = openDialog;
    window.verifyGitHubToken = verifyGitHubToken;
    window.logoutGitHub = logoutGitHub;
  }

  function updateModelSelect() {
    var select = document.getElementById('hf-model-select');
    if (!select) return;
    select.innerHTML = '<option value="auto">Auto (recommended)</option>';
    state.availableModels.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.key;
      opt.textContent = m.id + ' — ' + m.description;
      if (m.key === state.aiModel) opt.selected = true;
      select.appendChild(opt);
    });
    updateModelInfo(state.aiModel);
  }

  function updateModelInfo(modelKey) {
    var info = document.getElementById('dialog-model-info');
    if (!info) return;
    var model = state.availableModels.find(function (m) { return m.key === modelKey; });
    if (model) info.textContent = model.needsToken && !state.hfToken ? 'This model needs a token.' : model.id;
    else if (modelKey === 'auto') info.textContent = 'Will auto-select best model.';
  }

  function checkServerFromDialog() {
    var el = document.getElementById('server-status');
    if (!el) return;
    el.className = 'server-status checking';
    el.innerHTML = '<span class="server-dot"></span><span>Checking server...</span>';
    fetch('/api/ai/status').then(function (r) { return r.json(); }).then(function (data) {
      state.backendAvailable = true;
      state.availableModels = data.models.filter(function (m) { return m.available; });
      el.className = 'server-status online';
      el.innerHTML = '<span class="server-dot"></span><span>Online — ' + data.models.length + ' models</span>';
      updateModelSelect();
    }).catch(function () {
      el.className = 'server-status offline';
      el.innerHTML = '<span class="server-dot"></span><span>Offline. Start with: node server/index.js</span>';
    });
  }

  // ============================================================
  // AI API CALLS
  // ============================================================
  function setAIStatus(status, text) {
    state.aiStatus = status;
    var badge = document.getElementById('ai-status-badge');
    var indicator = document.getElementById('ai-agent-indicator');
    var agentText = document.getElementById('ai-agent-text');
    if (badge) { badge.textContent = status; badge.className = 'ai-panel-badge ' + status; }
    if (indicator) indicator.className = 'ai-agent-indicator ' + status;
    if (agentText) { agentText.textContent = text; agentText.className = 'ai-agent-text'; }
    var statusAi = document.getElementById('status-ai');
    if (statusAi) {
      var dot = statusAi.querySelector('.status-ai-dot');
      if (dot) dot.style.background = status === 'idle' ? 'var(--text-green)' : status === 'thinking' ? 'var(--text-yellow)' : status === 'working' ? 'var(--text-blue)' : status === 'done' ? 'var(--text-green)' : 'var(--text-red)';
      var label = statusAi.querySelector('span:last-child');
      if (label) label.textContent = 'AI ' + status.charAt(0).toUpperCase() + status.slice(1);
    }
  }

  function updateAIObjective(text) {
    var el = document.getElementById('ai-objective');
    if (el) el.textContent = text;
  }

  function setAIMode(mode) {
    state.aiMode = mode;
    localStorage.setItem('codely-ai-mode', mode);
    var chatBtn = document.getElementById('ai-mode-chat');
    var agentBtn = document.getElementById('ai-mode-agent');
    if (chatBtn) chatBtn.classList.toggle('active', mode === 'chat');
    if (agentBtn) agentBtn.classList.toggle('active', mode === 'agent');
    updateAIObjective(mode === 'agent' ? 'Agent mode enabled — I can take actions and use JSON actions.' : 'Chat mode enabled — I will assist and explain.');
    var agentText = document.getElementById('ai-agent-text');
    if (agentText) agentText.textContent = mode === 'agent' ? 'Agent ready' : 'Chat ready';
    if (mode === 'agent' && state.localFileMap && !state.localDirectoryHandle) {
      showToast('Agent mode is enabled, but read-only file mode cannot apply file changes. Use the native folder picker to allow AI actions.');
    }
  }

  function updateAITool(tool) {
    var el = document.getElementById('ai-current-tool');
    if (el) el.innerHTML = '<span class="tool-name">' + tool + '</span>';
  }

  function updateAIIssueCount(count) {
    var el = document.getElementById('ai-issues-count');
    if (el) el.textContent = typeof count === 'number' ? String(count) : '0';
    updateAIDetectorHint(count);
  }

  function updateAIDetectorHint(count) {
    var hint = document.getElementById('ai-detector-hint');
    if (!hint) return;
    if (!count) {
      hint.textContent = 'Run Error Detector to inspect the current file.';
    } else if (count === 1) {
      hint.textContent = '1 issue detected. Use the editor quick fix lightbulb.';
    } else {
      hint.textContent = count + ' issues detected. Use the editor quick fix lightbulb.';
    }
  }

  function updateAITerminalOutput(lines) {
    var container = document.getElementById('ai-terminal-output');
    if (!container) return;
    container.innerHTML = lines.map(function (l) { return '<div class="terminal-line">' + l + '</div>'; }).join('');
  }

  function updateContinueButtonState() {
    var continueBtnEl = document.getElementById('ai-continue-btn');
    if (!continueBtnEl) return;
    var hasAssistant = state.aiMessages && state.aiMessages.some(function (m) { return m.role === 'assistant'; });
    continueBtnEl.disabled = !hasAssistant || state.aiStatus === 'thinking';
    continueBtnEl.title = hasAssistant ? 'Ask AI to continue last response' : 'No assistant response to continue';
  }

  function addAIMessage(role, content) {
    var conv = document.getElementById('ai-conversation');
    if (!conv) return;
    var msg = document.createElement('div');
    var isUser = role === 'user';
    var isAssistant = role === 'assistant' || role === 'system';
    msg.className = 'ai-message ' + (isUser ? 'user' : isAssistant ? 'system' : role);
    msg.innerHTML = '<div class="ai-msg-avatar ' + (isUser ? 'user-avatar' : '') + '">' +
      (isUser ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' :
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a4 4 0 0 1 4 4v1"/><path d="M8 7V6a4 4 0 0 1 4-4"/><path d="M8 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2"/><path d="M12 14v2"/><path d="M9 11h.01"/><path d="M15 11h.01"/></svg>') +
      '</div><div class="ai-msg-content"><div class="ai-msg-header"><span class="ai-msg-author">' + (isUser ? 'You' : 'Codely AI') + '</span><span class="ai-msg-time">just now</span></div><div class="ai-msg-text">' + escapeHtml(content) + '</div></div>';
    conv.appendChild(msg);
    conv.scrollTop = conv.scrollHeight;
    updateContinueButtonState();
  }

  function typeAIMessage(content, role) {
    var conv = document.getElementById('ai-conversation');
    if (!conv) return;
    var msg = document.createElement('div');
    var isAssistant = role !== 'user';
    msg.className = 'ai-message ' + (isAssistant ? 'system typing' : 'user typing');
    msg.innerHTML = '<div class="ai-msg-avatar ' + (role === 'user' ? 'user-avatar' : '') + '">' +
      (role === 'user' ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' :
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a4 4 0 0 1 4 4v1"/><path d="M8 7V6a4 4 0 0 1 4-4"/><path d="M8 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2"/><path d="M12 14v2"/><path d="M9 11h.01"/><path d="M15 11h.01"/></svg>') +
      '</div><div class="ai-msg-content"><div class="ai-msg-header"><span class="ai-msg-author">' + (isAssistant ? 'Codely AI' : 'You') + '</span><span class="ai-msg-time">just now</span></div><div class="ai-msg-text"></div></div>';
    conv.appendChild(msg);
    var textEl = msg.querySelector('.ai-msg-text');
    var idx = 0;
    var display = '';
    var interval = setInterval(function () {
      display += content[idx++] || '';
      if (textEl) textEl.textContent = display;
      conv.scrollTop = conv.scrollHeight;
      if (idx >= content.length) {
        clearInterval(interval);
        msg.classList.remove('typing');
        if (textEl) textEl.innerHTML = escapeHtml(content);
      }
    }, 18);
  }

  function escapeHtml(text) {
    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    var s = text.replace(/[&<>"']/g, function (c) { return map[c] || c; });
    s = s.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>');
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.split('\n\n').map(function (p) { return p.trim() ? '<p>' + p.replace(/\n/g, '<br>') + '</p>' : ''; }).join('');
    if (!s.startsWith('<')) s = '<p>' + s + '</p>';
    return s.replace(/<p><\/p>/g, '');
  }

  function parseActionPayloadLocal(text) {
    if (!text || typeof text !== 'string') return null;
    var match = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/\[\[ACTIONS\]\]([\s\S]*?)\[\[\/ACTIONS\]\]/i) || text.match(/(\{[\s\S]*\})/);
    if (!match) return null;
    try {
      var payload = JSON.parse(match[1]);
      if (payload && Array.isArray(payload.actions)) return payload;
      if (payload && payload.action && typeof payload.action === 'object') return { actions: [payload.action] };
      if (payload && typeof payload === 'object' && payload.type) return { actions: [payload] };
    } catch (err) {
      return null;
    }
    return null;
  }

  async function applyLocalAgentActions(actions) {
    if (!state.localDirectoryHandle) throw new Error('Local folder not selected');
    if (!Array.isArray(actions)) throw new Error('Actions must be an array');

    var appliedCount = 0;
    for (var i = 0; i < actions.length; i++) {
      var action = actions[i];
      if (!action || !action.type) continue;
      var path = action.path || '';
      try {
        if (action.type === 'create' || action.type === 'update') {
          var fileHandle = await getFileHandleForPath(path, true);
          if (!fileHandle) throw new Error('Unable to access ' + path);
          var writable = await fileHandle.createWritable();
          await writable.write(action.content || '');
          await writable.close();
          appliedCount++;
        } else if (action.type === 'delete') {
          var parts = path.split('/').filter(function (p) { return p; });
          var name = parts.pop();
          var parent = await getDirectoryHandleForPath(parts.join('/'), false);
          if (!parent) throw new Error('Path not found: ' + path);
          if (typeof parent.removeEntry !== 'function') throw new Error('Delete not supported in this browser');
          await parent.removeEntry(name, { recursive: false });
          appliedCount++;
        } else if (action.type === 'terminal') {
          appendTerminalLine('<span style="color:var(--text-yellow)">Skipped terminal action in local folder mode: ' + escapeHtml(action.command || '(no command)') + '</span>');
          continue;
        }
      } catch (err) {
        throw new Error('Action ' + (i + 1) + ' failed: ' + err.message);
      }
    }
    return appliedCount;
  }

  function updateModelBadge(modelKey) {
    var badge = document.querySelector('.ai-panel-title');
    if (!badge) return;
    var existing = badge.querySelector('.ai-model-badge');
    if (!existing) { existing = document.createElement('span'); existing.className = 'ai-model-badge'; badge.appendChild(existing); }
    var key = modelKey || state.aiModel;
    var model = state.availableModels.find(function (m) { return m.key === key; });
    var isOnline = state.backendAvailable;
    existing.innerHTML = '<span class="model-dot ' + (isOnline ? 'online' : 'offline') + '"></span> ' + (model ? model.id.split('/').pop() || key : key);
  }

  async function executeAgentRunTests() {
    if (state.localDirectoryHandle) {
      showToast('Run tests is not available in native local folder mode.');
      return null;
    }
    appendTerminalLine('<span style="color:var(--text-blue)">Running automated test suite...</span>');
    try {
      const result = await execCommand('npm test -- --watchAll=false');
      if (result.stdout) appendTerminalLine('<pre>' + escapeHtml(result.stdout) + '</pre>');
      if (result.stderr) appendTerminalLine('<pre>' + escapeHtml(result.stderr) + '</pre>');
      const success = !result.error && result.code === 0;
      if (success) {
        appendTerminalLine('<span style="color:var(--text-green)">Tests passed successfully.</span>');
      } else {
        appendTerminalLine('<span style="color:var(--text-red)">Tests failed with exit code ' + (result.code || 'unknown') + '.</span>');
      }
      return result;
    } catch (err) {
      appendTerminalLine('<span style="color:var(--text-red)">Test execution failed: ' + escapeHtml(err.message) + '</span>');
      return { error: err.message, stdout: '', stderr: '' };
    }
  }

  async function triggerAIAutoFix() {
    var input = document.getElementById('ai-chat-input');
    if (!input) return;
    var text = input.value.trim();
    if (!text) {
      showToast('Enter an instruction for the AI first');
      return;
    }
    var autoFixPrompt = text + '\n\nPlease apply changes, run tests, and if tests fail, fix the code automatically.';
    addAIMessage('user', autoFixPrompt);
    await sendToAI(autoFixPrompt, { runTests: true, retryOnFailure: true, retryCount: 0 });
  }

  function parseJsonFromAIResponse(text) {
    if (!text || typeof text !== 'string') return null;
    var match = text.match(/```json\s*([\s\S]*?)```/i);
    var jsonText = match ? match[1] : null;
    if (!jsonText) {
      var rawMatch = text.match(/\{[\s\S]*\}/m);
      jsonText = rawMatch ? rawMatch[0] : null;
    }
    if (!jsonText) return null;
    try {
      return JSON.parse(jsonText);
    } catch (err) {
      return null;
    }
  }

  function getCurrentEditorContent() {
    if (state.editor && typeof state.editor.getValue === 'function') return state.editor.getValue();
    var ta = document.querySelector('#editor-container textarea');
    return ta ? ta.value : '';
  }

  function setCurrentEditorContent(content) {
    if (state.editor && typeof state.editor.setValue === 'function') {
      state.editor.setValue(content || '');
      return;
    }
    var ta = document.querySelector('#editor-container textarea');
    if (ta) ta.value = content || '';
  }

  function extractGenerateInstruction(text) {
    if (!text) return '';
    var trimmed = (text || '').trim();
    if (!trimmed.endsWith('**')) return '';
    var match = trimmed.match(/\*\*([^*]+)\*\*$/);
    if (!match) return '';
    var instruction = (match[1] || '').trim();
    if (!instruction) return '';
    return instruction.replace(/^\s*[-*:]/g, '').trim();
  }

  function extractGeneratedCode(text) {
    if (!text) return '';
    var fenced = text.match(/```(?:[a-zA-Z0-9_+-]+)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) return fenced[1].trim();
    return text.trim();
  }

  async function generateCodeForActiveFile(promptText) {
    if (!state.activeTab || state.generateInFlight) return;
    if (!promptText) return;
    if (state.generateLastPrompt === promptText) return;

    state.generateInFlight = true;
    setAIStatus('thinking', 'Generating code...');
    updateAIObjective('Generating code for the active file...');
    updateAITool('generate');
    updateAITerminalOutput(['<span class="terminal-prompt">$</span> Generating code for ' + escapeHtml(state.activeTab.split('/').pop() || 'active file') + '...']);

    try {
      var filename = state.activeTab.split('/').pop() || 'active file';
      var ext = filename.includes('.') ? filename.split('.').pop() : '';
      var currentContent = getCurrentEditorContent();
      var fullPrompt = 'Generate or rewrite the contents of file "' + filename + '" based on these instructions. Return only the final file contents with no explanation and no markdown fences.\n\nInstructions:\n' + promptText + '\n\nCurrent file content (if any):\n' + (currentContent || '');

      var response = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: fullPrompt,
          model: (state.aiModel === 'auto' ? (state.hfToken ? 'zephyr' : 'flan') : state.aiModel),
          token: state.hfToken || undefined,
          systemPrompt: state.systemPrompt,
          history: [],
          maxTokens: 2048,
          temperature: 0.4,
          activeFile: state.activeTab,
          activeFileContent: currentContent,
          agentMode: false,
          localAgent: !!state.localDirectoryHandle,
        }),
        signal: AbortSignal.timeout(60000),
      });
      var data = await response.json();
      if (data.error) throw new Error(data.error);

      var generated = extractGeneratedCode(data.response || '');
      if (!generated) throw new Error('The AI returned no code.');

      setCurrentEditorContent(generated);
      state.dirty.add(state.activeTab);
      renderTabs();
      await writeFile(state.activeTab, generated);
      state.dirty.delete(state.activeTab);
      renderTabs();
      state.generateLastPrompt = promptText;
      showToast('Generated code for ' + filename);
      setAIStatus('done', 'Generated');
      updateAIObjective('Generated code for the active file.');
      updateAITool('generated');
      updateAITerminalOutput(['<span class="terminal-prompt">$</span> Generated code for ' + escapeHtml(filename)]);
    } catch (err) {
      showToast('Generation failed: ' + err.message);
      setAIStatus('error', 'Generation failed');
      updateAIObjective('Generation failed.');
      updateAITerminalOutput(['<span style="color:var(--text-red)">Generation failed: ' + escapeHtml(err.message) + '</span>']);
    } finally {
      state.generateInFlight = false;
    }
  }

  function maybeTriggerCodeGeneration() {
    if (!state.activeTab || state.generateInFlight) return;
    var content = getCurrentEditorContent();
    var instruction = extractGenerateInstruction(content);
    if (!instruction) return;
    if (state.generateLastPrompt === instruction) return;
    window.setTimeout(function () {
      generateCodeForActiveFile(instruction);
    }, 750);
  }

  function getMarkerSeverity(level) {
    if (typeof monaco === 'undefined' || !monaco.MarkerSeverity) return 4;
    var map = {
      error: monaco.MarkerSeverity.Error,
      warning: monaco.MarkerSeverity.Warning,
      info: monaco.MarkerSeverity.Info,
      hint: monaco.MarkerSeverity.Hint,
    };
    return map[(level || '').toLowerCase()] || monaco.MarkerSeverity.Warning;
  }

  function applyDiagnosticsToEditor(diagnostics) {
    if (!state.editor || typeof monaco === 'undefined') return;
    var model = state.editor.getModel();
    if (!model) return;
    var markers = diagnostics.map(function (diag) {
      return {
        severity: getMarkerSeverity(diag.severity),
        message: diag.message || 'Potential issue detected',
        startLineNumber: diag.line || diag.startLine || 1,
        startColumn: diag.column || diag.startColumn || 1,
        endLineNumber: diag.endLine || diag.line || diag.startLine || 1,
        endColumn: diag.endColumn || diag.column || diag.startColumn || 1,
        source: 'AI Error Detector',
        data: diag,
      };
    });
    monaco.editor.setModelMarkers(model, 'codelyErrorDetector', markers);
  }

  function applyAIErrorFix(diag) {
    if (!state.editor || !diag || !diag.suggestedFix) return;
    var model = state.editor.getModel();
    if (!model) return;
    var range = new monaco.Range(
      diag.line || diag.startLine || 1,
      diag.column || diag.startColumn || 1,
      diag.endLine || diag.line || diag.startLine || 1,
      diag.endColumn || diag.column || diag.startColumn || 1
    );
    state.editor.executeEdits('codely-ai-fix', [{ range: range, text: diag.suggestedFix }]);
    if (state.activeTab) state.dirty.add(state.activeTab);
    renderTabs();
  }

  function registerAIErrorFixCodeActions() {
    if (typeof monaco === 'undefined' || !monaco.languages || !state.editor) return;
    var languages = ['javascript', 'typescript', 'python', 'html', 'css', 'json', 'markdown', 'shell', 'bash', 'cpp', 'java', 'go', 'rust'];
    languages.forEach(function (lang) {
      try {
        monaco.languages.registerCodeActionProvider(lang, {
          provideCodeActions: function (model, range, context) {
            var actions = [];
            context.markers.forEach(function (marker) {
              if (!marker.data || !marker.data.suggestedFix) return;
              if (marker.endLineNumber < range.startLineNumber || marker.startLineNumber > range.endLineNumber) return;
              actions.push({
                title: 'Apply AI fix: ' + (marker.data.message || 'Fix issue'),
                kind: 'quickfix',
                command: {
                  id: 'codely.applyAIErrorFix',
                  title: 'Apply AI Fix',
                  arguments: [marker.data],
                },
              });
            });
            return { actions: actions, dispose: function () {} };
          },
        });
      } catch (err) {
        console.warn('AI fix provider registration failed for', lang, err);
      }
    });
    if (!state.aiFixCommandRegistered && monaco.editor && typeof monaco.editor.registerCommand === 'function') {
      monaco.editor.registerCommand('codely.applyAIErrorFix', function (_, diag) { applyAIErrorFix(diag); });
      state.aiFixCommandRegistered = true;
    }
  }

  async function triggerAIErrorDetector() {
    var content = '';
    if (state.editor && typeof state.editor.getValue === 'function') {
      content = state.editor.getValue();
    } else if (state.activeTab && state.fileContentCache[state.activeTab] !== undefined) {
      content = state.fileContentCache[state.activeTab];
    } else if (state.activeTab) {
      content = await readFile(state.activeTab).catch(function () { return ''; });
    }

    if (!content) {
      showToast('Open a file or select code in the editor first.');
      return;
    }

    if (content.length > 20000) {
      content = content.slice(0, 20000) + '\n\n// [truncated]';
    }

    var filename = state.activeTab ? state.activeTab.split('/').pop() : 'current file';
    var detectorPrompt = 'You are an AI code assistant. Analyze the following code from "' + filename + '" and return a JSON object only with a "diagnostics" array and a "summary" string. Each diagnostic must include: line, column, endLine, endColumn, severity (error, warning, info), message, and suggestedFix. If there are no issues, return diagnostics: [] and summary: "No issues found."\n\n' + content;
    addAIMessage('user', 'Analyze the current editor code for bugs and provide inline diagnostics and fixes.');

    try {
      var modelKey = state.aiModel === 'auto' ? (state.hfToken ? 'zephyr' : 'flan') : state.aiModel;
      var response = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: detectorPrompt,
          model: modelKey,
          token: state.hfToken || undefined,
          systemPrompt: state.systemPrompt,
          history: [],
          maxTokens: 2048,
          temperature: 0.2,
          activeFile: state.activeTab || '',
          activeFileContent: content,
          agentMode: false,
          localAgent: false,
        }),
        signal: AbortSignal.timeout(60000),
      });
      var data = await response.json();
      if (data.error) throw new Error(data.error);
      state.aiMessages.push({ role: 'user', content: 'Analyze the current editor code for bugs and provide inline diagnostics and fixes.' });
      state.aiMessages.push({ role: 'assistant', content: data.response });
      typeAIMessage(data.response);
      var parsed = parseJsonFromAIResponse(data.response);
      if (parsed && Array.isArray(parsed.diagnostics)) {
        state.aiDiagnostics = parsed.diagnostics;
        applyDiagnosticsToEditor(parsed.diagnostics);
        updateAIObjective(parsed.summary || 'Diagnostics complete.');
        setAIStatus(parsed.diagnostics.length ? 'warning' : 'done', parsed.diagnostics.length ? 'Issues found' : 'No issues');
        if (!parsed.diagnostics.length) {
          showToast('No issues found in the current file.');
        } else {
          showToast('Inline diagnostics added. Use the lightbulb quick fix or fix suggestions to apply corrections.');
        }
      } else {
        showToast('AI response did not include structured diagnostics. Check the AI response for details.');
      }
    } catch (err) {
      setAIStatus('error', 'Error: ' + err.message);
      updateAITerminalOutput(['<span style="color:var(--text-red)">Error: ' + escapeHtml(err.message) + '</span>']);
      typeAIMessage('**Error Detector failed**: ' + err.message, 'assistant');
    }
  }

  async function sendToAI(text, options) {
    options = options || {};
    options.retryCount = options.retryCount || 0;
    setAIStatus('thinking', 'Connecting...');
    updateAIObjective('Processing your request...');
    updateAITool('connecting');
    updateAITerminalOutput(['<span class="terminal-prompt">$</span> Connecting to AI...']);

    var modelKey = state.aiModel === 'auto' ? (state.hfToken ? 'zephyr' : 'flan') : state.aiModel;
    var history = state.aiMessages.slice(-6).map(function (m) { return { role: m.role === 'user' ? 'user' : 'assistant', content: m.content }; });
    var activeFile = state.activeTab || '';
    var activeFileContent = '';

    if (activeFile) {
      activeFileContent = await readFile(activeFile).catch(function () { return ''; });
    }

    if (state.aiMode === 'agent' && state.localFileMap && !state.localDirectoryHandle) {
      var warning = 'Agent mode requires native directory access. Open a folder with the native picker so AI file actions apply to your selected project.';
      appendTerminalLine('<span style="color:var(--text-yellow)">' + escapeHtml(warning) + '</span>');
      showToast(warning);
      setAIStatus('idle', 'Ready');
      updateAIObjective('Native folder picker required for agent mode.');
      return;
    }

    try {
      setAIStatus('thinking', 'Generating response...');
      updateAITool(modelKey);
      updateAITerminalOutput(['<span class="terminal-prompt">$</span> Sending to ' + modelKey + '...']);

      var response = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          model: modelKey,
          token: state.hfToken || undefined,
          systemPrompt: state.systemPrompt,
          history: history,
          maxTokens: 2048,
          temperature: 0.7,
          activeFile: activeFile,
          activeFileContent: activeFileContent,
          agentMode: state.aiMode === 'agent',
          localAgent: !!state.localDirectoryHandle,
        }),
        signal: AbortSignal.timeout(60000),
      });
      var data = await response.json();

      if (data.error) throw new Error(data.error);

      state.aiMessages.push({ role: 'user', content: text });
      state.aiMessages.push({ role: 'assistant', content: data.response });
      typeAIMessage(data.response);
      updateModelBadge(data.modelKey || modelKey);
      setAIStatus('done', 'Completed');
      updateAIObjective('Response received');
      updateAITool('completed');
      updateAITerminalOutput(['<span class="terminal-prompt">$</span> Agent completed', '<span style="color:var(--text-green)">Done</span>']);

      if (state.localFileMap && state.aiMode === 'agent') {
        appendTerminalLine('<span style="color:var(--text-yellow)">Agent file actions are not supported using read-only folder fallback. Use the native directory picker instead.</span>');
        showToast('Local fallback folder cannot apply agent file actions.');
      } else if (state.localDirectoryHandle && data.actionPayload && Array.isArray(data.actionPayload.actions)) {
        var localActions = data.actionPayload.actions.filter(function (act) { return act.type !== 'terminal'; });
        var skippedTerminal = data.actionPayload.actions.filter(function (act) { return act.type === 'terminal'; });
        if (skippedTerminal.length) {
          appendTerminalLine('<span style="color:var(--text-yellow)">Skipped ' + skippedTerminal.length + ' terminal action' + (skippedTerminal.length === 1 ? '' : 's') + ' because local folder mode does not support terminal commands.</span>');
        }
        if (localActions.length) {
          try {
            var changed = await applyLocalAgentActions(localActions);
            await loadFileTree();
            showToast('Applied ' + changed + ' local action' + (changed === 1 ? '' : 's'));
            loadGitStatus();
          } catch (localErr) {
            appendTerminalLine('<span style="color:var(--text-red)">Local agent error: ' + escapeHtml(localErr.message) + '</span>');
          }
        } else if (data.actionWarnings && data.actionWarnings.length && options.retryCount < 1) {
          data.actionWarnings.forEach(function (warning) {
            appendTerminalLine('<span style="color:var(--text-yellow)">Agent warning: ' + escapeHtml(warning) + '</span>');
          });
          appendTerminalLine('<span style="color:var(--text-yellow)">Retrying with a stricter prompt to avoid terminal actions.</span>');
          var followUpText = 'You are in local folder mode and cannot execute terminal commands. Respond only with a JSON object containing an "actions" array. Each action must be create, update, or delete and include a relative path. Do not include any terminal commands.';
          state.aiMessages.push({ role: 'user', content: followUpText });
          return await sendToAI(followUpText, { runTests: options.runTests, retryOnFailure: options.retryOnFailure, retryCount: options.retryCount + 1 });
        } else {
          appendTerminalLine('<span style="color:var(--text-yellow)">No local file actions were produced. This may indicate the model returned only terminal or analysis actions.</span>');
        }
      } else if (state.localDirectoryHandle) {
        if (data.actionWarnings && data.actionWarnings.length && !data.actionPayload && options.retryCount < 1) {
          data.actionWarnings.forEach(function (warning) {
            appendTerminalLine('<span style="color:var(--text-yellow)">Agent warning: ' + escapeHtml(warning) + '</span>');
          });
          appendTerminalLine('<span style="color:var(--text-yellow)">Retrying with a stricter JSON-only local actions prompt.</span>');
          var followUpText = 'You are in local folder mode and cannot execute terminal commands. Respond only with a JSON object containing an "actions" array. Each action must be create, update, or delete and use a relative path. Do not include any terminal commands or extra text outside the JSON block.';
          state.aiMessages.push({ role: 'user', content: followUpText });
          return await sendToAI(followUpText, { runTests: options.runTests, retryOnFailure: options.retryOnFailure, retryCount: options.retryCount + 1 });
        }
        if (data.actionWarnings && data.actionWarnings.length) {
          data.actionWarnings.forEach(function (warning) {
            appendTerminalLine('<span style="color:var(--text-yellow)">Agent warning: ' + escapeHtml(warning) + '</span>');
          });
          appendTerminalLine('<span style="color:var(--text-yellow)">The AI returned no local file changes. This may be a terminal-only or analysis-only response.</span>');
        } else {
          appendTerminalLine('<span style="color:var(--text-red)">Local folder selected, but AI returned no valid local actions. Ensure the model returns JSON actions and try again.</span>');
          if (data.actionErrors && data.actionErrors.length) {
            data.actionErrors.forEach(function (err) {
              appendTerminalLine('<span style="color:var(--text-red)">Agent action error: ' + escapeHtml(err) + '</span>');
            });
          }
        }
      } else if (data.files && data.files.length) {
        await loadFileTree();
        loadGitStatus();
        showToast('Applied ' + data.files.length + ' file change' + (data.files.length === 1 ? '' : 's'));
      } else if (state.aiMode === 'agent' && (!data.files || data.files.length === 0)) {
        appendTerminalLine('<span style="color:var(--text-yellow)">Agent mode completed with no file changes. This may indicate terminal-only actions or a content-only response.</span>');
      }

      if (data.actionErrors && data.actionErrors.length) {
        data.actionErrors.forEach(function (err) {
          appendTerminalLine('<span style="color:var(--text-red)">Agent action error: ' + escapeHtml(err) + '</span>');
        });
      }
      if (data.actionWarnings && data.actionWarnings.length) {
        data.actionWarnings.forEach(function (warning) {
          appendTerminalLine('<span style="color:var(--text-yellow)">Agent warning: ' + escapeHtml(warning) + '</span>');
        });
      }

      if (options.runTests && !state.localDirectoryHandle) {
        const testResult = await executeAgentRunTests();
        const failed = testResult && (testResult.error || testResult.code !== 0);
        if (failed && options.retryOnFailure && options.retryCount < 2 && state.aiMode === 'agent') {
          appendTerminalLine('<span style="color:var(--text-yellow)">Tests failed, asking the agent to fix the code...</span>');
          const failureText = (testResult.stderr || testResult.stdout || testResult.error || 'Unknown test failure').trim();
          const followUp = 'The previous agent changes were applied, but the test suite failed with the following output:\n```\n' + failureText + '\n```\nPlease provide a corrected set of actions only in JSON with the same format as before, focusing on fixing the failing tests while preserving the existing work.';
          state.aiMessages.push({ role: 'user', content: followUp });
          await sendToAI(followUp, { runTests: true, retryOnFailure: false, retryCount: options.retryCount + 1 });
        }
      }

      setTimeout(function () { setAIStatus('idle', 'Ready'); updateAIObjective('Waiting for instructions...'); }, 2500);
    } catch (err) {
      setAIStatus('error', 'Error: ' + err.message);
      updateAITerminalOutput(['<span style="color:var(--text-red)">Error: ' + err.message + '</span>', 'Falling back to simulation...']);
      typeAIMessage('**API Error**: ' + err.message + '\n\nFalling back to local simulation.', 'assistant');
      setTimeout(function () { simulateAIProgress(text); }, 1500);
    }
  }

  // ============================================================
  // SIMULATED AI (fallback)
  // ============================================================
  function simulateAIProgress(userMessage) {
    setAIStatus('thinking', 'Analyzing...');
    updateAIObjective('Understanding context...');
    updateAITool('analyze');
    var steps = [
      { delay: 600, status: 'thinking', text: 'Analyzing codebase...', objective: 'Analyzing structure...', tool: 'analyze', files: [] },
      { delay: 1400, status: 'thinking', text: 'Reading files...', objective: 'Reading project files...', tool: 'read_file', files: ['package.json'] },
      { delay: 2400, status: 'thinking', text: 'Planning...', objective: 'Planning implementation...', tool: 'plan', files: [] },
      { delay: 3500, status: 'working', text: 'Editing...', objective: 'Modifying files...', tool: 'edit_file', files: ['src/App.tsx'] },
      { delay: 4800, status: 'working', text: 'Validating...', objective: 'Running checks...', tool: 'npm_run', files: ['src/App.tsx'] },
    ];
    updateAITerminalOutput(['<span class="terminal-prompt">$</span> Running analysis...']);

    steps.forEach(function (step) {
      setTimeout(function () {
        setAIStatus(step.status, step.text);
        updateAIObjective(step.objective);
        updateAITool(step.tool);
      }, step.delay);
    });

    setTimeout(function () {
      setAIStatus('done', 'Done');
      updateAIObjective('Completed');
      updateAITool('completed');
      updateAITerminalOutput(['<span style="color:var(--text-green)">Completed</span>']);
      typeAIMessage("I've analyzed your request. In a real environment, I would implement the changes here. To use real AI, set up a Hugging Face token in settings and ensure the server is running.", 'assistant');
    }, 6200);
  }

  // ============================================================
  // AI PANEL SETUP
  // ============================================================
  function setupAI() {
    var sendBtn = document.getElementById('ai-chat-send');
    var chatInput = document.getElementById('ai-chat-input');
    var sidebarInput = document.getElementById('ai-input');
    var sidebarSend = document.getElementById('ai-send-btn');
    var aiClear = document.getElementById('ai-clear-btn');
    var continueBtn = document.getElementById('ai-continue-btn');

    function sendMessage() {
      var text = (chatInput ? chatInput.value.trim() : '') || (sidebarInput ? sidebarInput.value.trim() : '');
      if (!text) return;
      addAIMessage('user', text);
      if (chatInput) chatInput.value = '';
      if (sidebarInput) sidebarInput.value = '';
      sendToAI(text);
    }

    if (sendBtn) sendBtn.addEventListener('click', sendMessage);
    if (sidebarSend) sidebarSend.addEventListener('click', sendMessage);
    if (chatInput) chatInput.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } });
    if (sidebarInput) sidebarInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendMessage(); } });

    var chatModeBtn = document.getElementById('ai-mode-chat');
    var agentModeBtn = document.getElementById('ai-mode-agent');
    if (chatModeBtn) chatModeBtn.addEventListener('click', function () { setAIMode('chat'); });
    if (agentModeBtn) agentModeBtn.addEventListener('click', function () { setAIMode('agent'); });
    setAIMode(state.aiMode);
    updateAIIssueCount(0);

    if (aiClear) aiClear.addEventListener('click', function () {
      var conv = document.getElementById('ai-conversation');
      if (conv) conv.innerHTML = '<div class="ai-message system">...</div>';
      state.aiMessages = [];
      updateAIObjective('Waiting for instructions...');
      updateAITool('—');
      updateAIIssueCount(0);
      setAIStatus('idle', 'Ready');
      updateContinueButtonState();
    });

    var aiToggle = document.getElementById('ai-context-toggle');
    if (aiToggle) {
      aiToggle.addEventListener('click', function () {
        var panel = document.getElementById('panel-ai');
        if (!panel) return;
        panel.classList.toggle('context-collapsed');
        aiToggle.textContent = panel.classList.contains('context-collapsed') ? 'Show Info' : 'Collapse';
      });
    }

    if (continueBtn) {
      continueBtn.addEventListener('click', function () {
        var hasAssistant = state.aiMessages && state.aiMessages.some(function (m) { return m.role === 'assistant'; });
        if (!hasAssistant) {
          showToast('No AI response to continue.');
          return;
        }
        var prompt = 'Please continue from where you left off.';
        addAIMessage('user', prompt);
        sendToAI(prompt);
      });
    }

    // ensure button state initialized
    updateContinueButtonState();

    document.querySelectorAll('.ai-input-hints span').forEach(function (hint) {
      hint.addEventListener('click', function () { if (chatInput) { chatInput.value = hint.textContent + ' '; chatInput.focus(); } });
    });

    setupSettingsDialog();
  }

  // ============================================================
  // KEYBOARD SHORTCUTS
  // ============================================================
  function setupKeyboardShortcuts() {
    document.addEventListener('keydown', function (e) {
      var ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key === 's') { e.preventDefault();
        saveFile(); }
      if (ctrl && e.key === 'w') { e.preventDefault(); if (state.activeTab) closeTab(state.activeTab); }
      if (ctrl && e.key === '`') { e.preventDefault(); var p = document.getElementById('bottom-panel'); if (p) p.style.display = p.style.display === 'none' ? 'flex' : 'none'; }
      if (ctrl && e.key === 'b') { e.preventDefault(); var panels = document.querySelector('.sidebar-panels'); if (panels) panels.style.display = panels.style.display === 'none' ? 'flex' : 'none'; }
      if (ctrl && e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); if (state.openTabs.length > 0) { var idx = state.activeTab ? state.openTabs.indexOf(state.activeTab) : -1; var next = (idx + 1) % state.openTabs.length; switchTab(state.openTabs[next]); } }
      if (ctrl && e.shiftKey && e.key === 'E') { e.preventDefault(); var eb = document.querySelector('.activity-btn[data-panel="explorer"]'); if (eb) eb.click(); }
      if (ctrl && e.shiftKey && e.key === 'F') { e.preventDefault(); var sb = document.querySelector('.activity-btn[data-panel="search"]'); if (sb) sb.click(); }
      if (ctrl && e.shiftKey && e.key === 'G') { e.preventDefault(); var gb = document.querySelector('.activity-btn[data-panel="source-control"]'); if (gb) { gb.click();
          loadGitStatus(); } }
      if (ctrl && e.shiftKey && e.key === 'I') { e.preventDefault(); var ab = document.querySelector('.activity-btn[data-panel="ai"]'); if (ab) ab.click(); }
    });
  }

  // ============================================================
  // SETTINGS BUTTON
  // ============================================================
  function setupSettings() {
    document.getElementById('settings-btn')?.addEventListener('click', function () {
      if (window.openAISettingsDialog) return window.openAISettingsDialog();
      var dlg = document.getElementById('settings-dialog');
      if (dlg) dlg.style.display = 'flex';
    });
  }

  function setupEditorActions() {
    document.querySelectorAll('.editor-action').forEach(function (btn) {
      btn.addEventListener('click', function () { showToast('Feature coming soon'); });
    });
  }

  function setupPanelResizers() {
    var root = document.documentElement;
    var resizers = [
      { id: 'activity-resizer', axis: 'x', cssVar: '--activity-bar-width', min: 40, max: 80 },
      { id: 'sidebar-resizer', axis: 'x', cssVar: '--sidebar-width', min: 180, max: 420 },
      { id: 'right-resizer', axis: 'x', cssVar: '--right-panel-width', min: 220, max: 420 },
      { id: 'bottom-resizer', axis: 'y', cssVar: '--bottom-panel-height', min: 120, max: 360 },
    ];

    resizers.forEach(function (item) {
      var handle = document.getElementById(item.id);
      if (!handle) return;

      handle.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);

        var computed = getComputedStyle(root);
        var startSize = parseFloat(computed.getPropertyValue(item.cssVar)) || 0;
        var startX = e.clientX;
        var startY = e.clientY;

        function onMove(moveEvent) {
          var next = startSize;
          if (item.axis === 'x') {
            next = startSize + (moveEvent.clientX - startX);
          } else {
            next = startSize + (moveEvent.clientY - startY);
          }
          if (next < item.min) next = item.min;
          if (next > item.max) next = item.max;
          root.style.setProperty(item.cssVar, next + 'px');
        }

        function onUp() {
          document.removeEventListener('pointermove', onMove);
          document.removeEventListener('pointerup', onUp);
          handle.releasePointerCapture(e.pointerId);
          document.body.style.cursor = '';
        }

        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.body.style.cursor = item.axis === 'x' ? 'col-resize' : 'row-resize';
      });
    });
  }

  // ============================================================
  // INIT
  // ============================================================
  function init() {
    renderFileTree();
    setupFileTreeEvents();
    setupExplorerToolbar();
    setupPanelResizers();
    setupActivityBar();
    setupBottomPanel();
    setupTerminal();
    setupAI();
    setupSearch();
    setupKeyboardShortcuts();
    setupSettingsDialog();
    setupSettings();
    setupEditorActions();
    renderTabs();

    // Load file tree from server
    loadFileTree().then(function () { loadGitStatus(); });

    // Initialize Monaco
    if (document.querySelector('#editor-container')) {
      if (typeof require !== 'undefined' && require.config) {
        require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs' } });
        require(['vs/editor/editor.main'], function () { initMonaco(); });
        setTimeout(function () { if (!state.editor) initMonaco(); }, 8000);
      } else if (typeof monaco !== 'undefined') { initMonaco(); } else { initMonaco(); }
    }

    // Check backend health
    setTimeout(async function () {
      try {
        var resp = await fetch('/api/ai/status');
        var data = await resp.json();
        if (data.hfReachable === false) {
          state.backendAvailable = false;
          addAIMessage('system', '**API Unreachable**: ' + (data.hfError || 'Cannot connect to Hugging Face.') + '\n\nUsing offline simulation.');
          setAIStatus('error', 'Offline');
        } else {
          state.backendAvailable = true;
          state.availableModels = data.models.filter(function (m) { return m.available; });
          addAIMessage('system', 'Connected to AI. Ready to help you code!');
          setAIStatus('idle', 'Ready');
          updateModelBadge(data.suggestedModel);
        }
      } catch {
        state.backendAvailable = false;
        addAIMessage('system', 'AI server not detected. Run `node server/index.js` for AI features. Using simulation.');
        setAIStatus('idle', 'Simulation');
        state.availableModels = [
          { key: 'zephyr', id: 'HuggingFaceH4/zephyr-7b-beta', description: 'Best (needs token)', needsToken: true, available: true },
          { key: 'flan', id: 'google/flan-t5-large', description: 'Free', needsToken: false, available: true },
        ];
        updateModelBadge('flan');
      }
    }, 1500);

    if (state.githubToken) {
      verifyGitHubToken();
    }

    // Periodic tree refresh disabled to prevent collapsing explorer state
    // Users can manually refresh with the reload button if needed
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
