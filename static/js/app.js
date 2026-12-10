(function () {
  'use strict';

  var SP = window.SongloftPlugin || {};
  var CHUNK_BYTES = 6 * 1024 * 1024;
  var AUDIO_EXT = {
    mp3: 1, flac: 1, wav: 1, ape: 1, ogg: 1, oga: 1, opus: 1, m4a: 1, m4b: 1,
    aac: 1, wma: 1, dsf: 1, dff: 1, aif: 1, aiff: 1, alac: 1
  };

  var state = {
    items: [],
    selected: {},
    rootName: '',
    nextId: 0,
    uploading: false,
    cancelled: false,
    chunkBytes: CHUNK_BYTES,
    targetDir: '',
    server: {
      loading: false,
      path: '',
      folders: []
    }
  };

  function $(id) {
    return document.getElementById(id);
  }

  function computePluginBase() {
    var p = location.pathname || '/';
    p = p.replace(/\/index\.html?$/i, '');
    var idx = p.lastIndexOf('/static/');
    if (idx >= 0) p = p.slice(0, idx);
    else if (/\/static$/i.test(p)) p = p.replace(/\/static$/i, '');
    else p = p.replace(/\/+$/, '');
    return p;
  }

  var PLUGIN_BASE = computePluginBase();
  var SERVER_ROOT = PLUGIN_BASE.replace(/\/api\/v1\/jsplugin\/[^/]+$/i, '');

  function authToken() {
    try {
      if (typeof SP.getAuthToken === 'function') {
        var token = SP.getAuthToken();
        if (token) return token;
      }
    } catch (e) { /* ignore */ }
    try {
      var raw = localStorage.getItem('songloft-auth');
      if (raw) {
        var auth = JSON.parse(raw);
        if (auth && auth.accessToken) return auth.accessToken;
      }
    } catch (e) { /* ignore */ }
    try {
      return new URLSearchParams(location.search).get('access_token') || '';
    } catch (e) {
      return '';
    }
  }

  function buildHeaders(extra) {
    var headers = Object.assign({}, extra || {});
    var token = authToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return headers;
  }

  function request(url, opts) {
    opts = opts || {};
    return fetch(url, {
      method: opts.method || 'GET',
      headers: buildHeaders(opts.headers),
      body: opts.body,
      credentials: 'same-origin',
      cache: 'no-store'
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = text; }
        }
        if (!res.ok) {
          var msg = (data && (data.error || data.message)) || ('HTTP ' + res.status);
          var err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function pluginApi(path, opts) {
    return request(PLUGIN_BASE + path, opts);
  }

  function hostApi(path, opts) {
    return request(SERVER_ROOT + path, opts);
  }

  function postJson(body) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }

  // ===== 工具函数 =====

  function isAudio(name) {
    var m = /\.([^.]+)$/.exec(name || '');
    return !!m && Object.prototype.hasOwnProperty.call(AUDIO_EXT, m[1].toLowerCase());
  }

  function formatSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function relDirOf(rel) {
    var i = rel.lastIndexOf('/');
    return i >= 0 ? rel.slice(0, i) : '';
  }

  function joinDir(a, b) {
    var left = (a || '').replace(/^[\\/]+|[\\/]+$/g, '');
    var right = (b || '').replace(/^[\\/]+|[\\/]+$/g, '');
    if (!left) return right;
    if (!right) return left;
    return left + '/' + right;
  }

  function joinFsPath(root, rel) {
    var base = String(root || '').replace(/[\\/]+$/, '');
    var sub = String(rel || '').replace(/^[\\/]+/, '');
    if (!base) return sub;
    if (!sub) return base;
    return base + '/' + sub;
  }

  function basename(path) {
    var parts = String(path || '').split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function logTo(id, message, cls) {
    var box = $(id);
    if (!box) return;
    var line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = message;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function log(message, cls) {
    logTo('log', message, cls);
  }

  function serverLog(message, cls) {
    logTo('serverLog', message, cls);
  }

  function toast(message) {
    log(message, 'err');
  }

  function arrayBufferToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = '';
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      var end = Math.min(i + step, bytes.length);
      binary += String.fromCharCode.apply(null, bytes.subarray(i, end));
    }
    return btoa(binary);
  }

  // ===== 服务器 music:// 目录（单选上传路径） =====

  function musicText(path) {
    return path ? 'music://' + path : 'music://（根目录）';
  }

  function updateTargetLabels() {
    $('selectedPath').textContent = musicText(state.targetDir);
    $('targetLabel').textContent = musicText(state.targetDir);
  }

  function selectTarget(path) {
    if (state.uploading) return;
    state.targetDir = path || '';
    updateTargetLabels();
    renderFolderRows();
  }

  function renderBreadcrumb() {
    var el = $('serverBreadcrumb');
    el.textContent = '';

    var root = document.createElement('button');
    root.type = 'button';
    root.className = 'crumb' + (state.server.path ? '' : ' current');
    root.textContent = 'music://';
    root.addEventListener('click', function () {
      if (state.server.path) loadServerFolder('');
    });
    el.appendChild(root);

    var segments = String(state.server.path || '').split('/').filter(Boolean);
    var acc = [];
    segments.forEach(function (segment, index) {
      acc.push(segment);
      var isLast = index === segments.length - 1;
      var sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      el.appendChild(sep);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb' + (isLast ? ' current' : '');
      btn.textContent = segment;
      var target = acc.join('/');
      btn.addEventListener('click', function () {
        if (!isLast) loadServerFolder(target);
      });
      el.appendChild(btn);
    });
  }

  function makeFolderRow(folder) {
    var row = document.createElement('div');
    row.className = 'folder-row';

    var radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'uploadDir';
    radio.checked = state.targetDir === folder.path;
    radio.disabled = state.uploading;
    radio.addEventListener('change', function () { selectTarget(folder.path); });

    var icon = document.createElement('span');
    icon.className = 'folder-icon';
    icon.textContent = '📁';

    var name = document.createElement('span');
    name.className = 'folder-name';
    name.textContent = folder.name;

    row.appendChild(radio);
    row.appendChild(icon);
    row.appendChild(name);

    // 点击行（单选框除外）进入该目录；没有子文件夹时不做任何处理
    row.addEventListener('click', function (e) {
      if (e.target === radio || state.uploading) return;
      tryEnterFolder(folder.path);
    });

    return row;
  }

  function renderFolderRows() {
    var el = $('serverFolders');
    el.textContent = '';

    state.server.folders.forEach(function (folder) {
      el.appendChild(makeFolderRow(folder));
    });
  }

  /** 进入目录；若目标目录没有子文件夹则直接忽略（不跳转、不提示）。 */
  async function tryEnterFolder(path) {
    if (state.uploading || state.server.loading) return;
    state.server.loading = true;
    try {
      var data = await pluginApi('/api/browse?path=' + encodeURIComponent(path || ''));
      var folders = (data && data.folders) || [];
      if (!folders.length) return;
      state.server.path = (data && data.path) || '';
      state.server.folders = folders;
      renderBreadcrumb();
      renderFolderRows();
    } catch (e) {
      serverLog('读取服务器音乐目录失败：' + e.message, 'err');
    } finally {
      state.server.loading = false;
    }
  }

  async function loadServerFolder(path) {
    if (state.uploading || state.server.loading) return;
    state.server.loading = true;
    try {
      var data = await pluginApi('/api/browse?path=' + encodeURIComponent(path || ''));
      state.server.path = (data && data.path) || '';
      state.server.folders = (data && data.folders) || [];
      renderBreadcrumb();
      renderFolderRows();
    } catch (e) {
      serverLog('读取服务器音乐目录失败：' + e.message, 'err');
    } finally {
      state.server.loading = false;
    }
  }

  // ===== 本机文件收集 =====

  function computeRoot(items) {
    var root = '';
    for (var i = 0; i < items.length; i++) {
      var rel = items[i].rel || '';
      var seg = rel.indexOf('/') >= 0 ? rel.split('/')[0] : '';
      if (!seg) return '';
      if (!root) root = seg;
      else if (root !== seg) return '';
    }
    return root;
  }

  /** 追加本机歌曲到列表：保留已选文件，重复文件自动忽略。 */
  function setItems(list) {
    var known = {};
    state.items.forEach(function (item) { known[item.key] = true; });

    var added = 0;
    for (var i = 0; i < list.length; i++) {
      var file = list[i].file;
      var rel = String(list[i].rel || file.name || '').replace(/^[\\/]+/, '');
      if (!rel || !isAudio(rel) || !file.size) continue;

      var key = rel + '|' + file.size + '|' + (file.lastModified || 0);
      if (known[key]) continue;
      known[key] = true;

      var item = {
        id: 'f' + (++state.nextId),
        file: file,
        rel: rel,
        dir: relDirOf(rel),
        name: basename(rel),
        size: file.size,
        key: key
      };
      state.items.push(item);
      state.selected[item.id] = true;
      added++;
    }

    if (!added) {
      toast(state.items.length ? '所选歌曲已在列表中' : '没有找到支持的音频文件');
      return;
    }

    state.items.sort(function (a, b) { return a.rel.localeCompare(b.rel, 'zh-Hans-CN'); });
    state.rootName = computeRoot(state.items);

    renderLocal();
  }

  function renderLocal() {
    var listEl = $('fileList');
    listEl.textContent = '';
    listEl.classList.remove('hidden');

    var frag = document.createDocumentFragment();
    state.items.forEach(function (item) {
      var row = document.createElement('label');
      row.className = 'file-row';

      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!state.selected[item.id];
      cb.disabled = state.uploading;
      cb.addEventListener('change', function () {
        if (cb.checked) state.selected[item.id] = true;
        else delete state.selected[item.id];
        updateLocalSelection();
      });

      var nameWrap = document.createElement('div');
      nameWrap.className = 'file-name';
      var nameEl = document.createElement('span');
      nameEl.className = 'name';
      nameEl.textContent = item.name;
      nameWrap.appendChild(nameEl);

      var sizeEl = document.createElement('span');
      sizeEl.className = 'file-size';
      sizeEl.textContent = formatSize(item.size);

      row.appendChild(cb);
      row.appendChild(nameWrap);
      row.appendChild(sizeEl);
      frag.appendChild(row);
    });

    listEl.appendChild(frag);

    $('folderInfo').classList.remove('hidden');
    $('folderName').textContent = state.rootName || '已选择的文件';

    var totalBytes = state.items.reduce(function (sum, item) { return sum + item.size; }, 0);
    $('fileCount').textContent = state.items.length + ' 首';
    $('totalSize').textContent = formatSize(totalBytes);

    setProgress(0, '等待上传');
    updateLocalSelection();
  }

  function clearLocalSelection() {
    state.items = [];
    state.selected = {};
    state.rootName = '';
    $('fileList').textContent = '';
    $('fileList').classList.add('hidden');
    $('folderInfo').classList.add('hidden');
    $('fileCount').textContent = '0 首';
    $('totalSize').textContent = '0 B';
    $('selectedCount').textContent = '已选 0 首';
    $('selectAll').checked = false;
    $('uploadBtn').disabled = true;
  }

  function updateLocalSelection() {
    var selectedItems = state.items.filter(function (item) { return state.selected[item.id]; });
    $('selectedCount').textContent = '已选 ' + selectedItems.length + ' 首';
    $('selectAll').checked = selectedItems.length > 0 && selectedItems.length === state.items.length;
    $('uploadBtn').disabled = state.uploading || selectedItems.length === 0;
  }

  function traverseEntry(entry, prefix, out) {
    if (entry.isFile) {
      return new Promise(function (resolve) {
        entry.file(function (file) {
          if (isAudio(file.name)) out.push({ file: file, rel: prefix + file.name });
          resolve();
        }, function () { resolve(); });
      });
    }
    if (entry.isDirectory) {
      var reader = entry.createReader();
      return new Promise(function (resolve) {
        var all = [];
        function readBatch() {
          reader.readEntries(function (batch) {
            if (!batch.length) {
              var chain = Promise.resolve();
              all.forEach(function (child) {
                chain = chain.then(function () { return traverseEntry(child, prefix + entry.name + '/', out); });
              });
              chain.then(function () { resolve(); });
              return;
            }
            all = all.concat(Array.prototype.slice.call(batch));
            readBatch();
          }, function () { resolve(); });
        }
        readBatch();
      });
    }
    return Promise.resolve();
  }

  function collectDropped(dataTransfer) {
    var entries = [];
    var items = dataTransfer.items || [];
    for (var i = 0; i < items.length; i++) {
      var entry = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
    if (!entries.length) {
      var files = Array.prototype.slice.call(dataTransfer.files || []);
      return Promise.resolve(files.map(function (f) { return { file: f, rel: f.name }; }));
    }
    var out = [];
    var chain = Promise.resolve();
    entries.forEach(function (entry) {
      chain = chain.then(function () { return traverseEntry(entry, '', out); });
    });
    return chain.then(function () { return out; });
  }

  // ===== 本机上传 =====

  function setProgress(fraction, text) {
    var pct = Math.max(0, Math.min(1, fraction || 0));
    $('progressBar').style.width = (pct * 100).toFixed(1) + '%';
    $('progressPct').textContent = Math.round(pct * 100) + '%';
    if (text) $('progressText').textContent = text;
  }

  function applyFrozenState() {
    var frozen = state.uploading;
    $('serverRefreshBtn').disabled = frozen;
    $('selectAll').disabled = frozen;

    var nodes = document.querySelectorAll('#serverFolders input[type="radio"], #serverBreadcrumb button, #fileList input[type="checkbox"]');
    for (var i = 0; i < nodes.length; i++) nodes[i].disabled = frozen;
  }

  function toggleUploading(uploading) {
    state.uploading = uploading;
    $('uploadBtn').classList.toggle('hidden', uploading);
    $('cancelBtn').classList.toggle('hidden', !uploading);
    $('pickFilesBtn').disabled = uploading;
    applyFrozenState();
    if (!uploading) updateLocalSelection();
  }

  async function uploadOne(item, targetDir, onProgress) {
    var destDir = joinDir(targetDir, item.dir);
    var totalChunks = Math.max(1, Math.ceil(item.size / state.chunkBytes));

    var init = await pluginApi('/api/upload/init', postJson({
      fileName: item.name,
      size: item.size,
      targetDir: destDir
    }));

    for (var i = 0; i < totalChunks; i++) {
      if (state.cancelled) {
        try {
          await pluginApi('/api/upload/abort', postJson({
            uploadId: init.uploadId,
            chunkCount: i
          }));
        } catch (e) { /* ignore */ }
        throw new Error('已取消');
      }

      var start = i * state.chunkBytes;
      var end = Math.min(item.size, start + state.chunkBytes);
      var buffer = await item.file.slice(start, end).arrayBuffer();
      var base64 = arrayBufferToBase64(buffer);

      await pluginApi('/api/upload/chunk', postJson({
        uploadId: init.uploadId,
        index: i,
        data: base64
      }));

      if (onProgress) onProgress((i + 1) / totalChunks);
    }

    return pluginApi('/api/upload/complete', postJson({
      uploadId: init.uploadId,
      fileName: item.name,
      size: item.size,
      chunkCount: totalChunks,
      targetDir: destDir
    }));
  }

  async function resolveScanPath(targetDir) {
    if (!targetDir) return '';
    try {
      var setting = await hostApi('/api/v1/settings/music-path');
      var root = setting && setting.path;
      if (root) return joinFsPath(root, targetDir);
    } catch (e) { /* 老版本没有该接口时退化为相对路径 */ }
    return targetDir;
  }

  function startScan(paths) {
    var body = { reimport: false };
    if (paths && paths.length) body.paths = paths;
    return hostApi('/api/v1/scan', postJson(body));
  }

  async function waitFileStable(seconds) {
    for (var s = seconds; s > 0; s--) {
      setProgress(1, '等待文件稳定后扫描… ' + s + 's');
      await sleep(1000);
    }
  }

  async function scanAndWait(targetDir) {
    setProgress(1, '扫描入库中…');
    var scanPath = await resolveScanPath(targetDir);
    var paths = scanPath ? [scanPath] : [];

    try {
      await startScan(paths);
      log('  扫描任务已启动' + (scanPath ? '（仅扫描 ' + scanPath + '）' : ''), 'info');
    } catch (e) {
      if (e.status === 409) {
        log('  已有扫描任务在运行，等待其完成…', 'info');
      } else if (e.status === 400 && paths.length) {
        log('  服务器不支持按目录扫描，改为全库扫描…', 'info');
        try {
          await startScan([]);
        } catch (e2) {
          if (e2.status === 409) {
            log('  已有扫描任务在运行，等待其完成…', 'info');
          } else {
            log('  ! 启动扫描失败：' + e2.message + '（文件已上传，可在曲库设置中手动扫描）', 'err');
            return false;
          }
        }
      } else {
        log('  ! 启动扫描失败：' + e.message + '（文件已上传，可在曲库设置中手动扫描）', 'err');
        return false;
      }
    }

    var startedAt = Date.now();
    var sawActive = false;
    var lastStatus = '';

    while (Date.now() - startedAt < 20 * 60 * 1000) {
      await sleep(1200);
      var progress;
      try {
        progress = await hostApi('/api/v1/scan/progress');
      } catch (e) {
        continue;
      }
      var status = (progress && progress.status) || 'idle';

      if (status !== lastStatus) {
        lastStatus = status;
        if (status !== 'idle') {
          var detail = progress && progress.total_files
            ? '（' + (progress.scanned_files || 0) + '/' + progress.total_files + '）'
            : '';
          log('  扫描状态：' + status + detail, 'info');
        }
      }

      if (status === 'scanning' || status === 'importing' || status === 'creating_playlists' || status === 'cancelling') {
        sawActive = true;
      }
      if (status === 'completed' || (status === 'idle' && sawActive)) {
        log('  扫描完成，歌曲已进入曲库', 'ok');
        return true;
      }
      if (status === 'failed') {
        log('  ! 扫描失败：' + ((progress && progress.error) || '未知错误'), 'err');
        return false;
      }
      if (status === 'cancelled') {
        log('  ! 扫描已被取消', 'err');
        return false;
      }
    }

    log('  ! 等待扫描超时，请稍后在曲库中确认文件', 'err');
    return false;
  }

  async function startUpload() {
    var picked = state.items.filter(function (item) { return state.selected[item.id]; });
    if (!picked.length) {
      toast('请先选择要上传的歌曲');
      return;
    }

    var targetDir = state.targetDir || '';

    state.cancelled = false;
    toggleUploading(true);
    $('log').textContent = '';
    setProgress(0, '准备中…');

    var totalBytes = picked.reduce(function (sum, item) { return sum + item.size; }, 0);
    var doneBytes = 0;
    var ok = 0;
    var failed = 0;

    log('开始上传 ' + picked.length + ' 首歌曲（' + formatSize(totalBytes) + '）到 ' + musicText(targetDir), 'info');

    for (var i = 0; i < picked.length; i++) {
      if (state.cancelled) {
        log('已取消，剩余歌曲未上传', 'err');
        break;
      }
      var item = picked[i];
      log('[' + (i + 1) + '/' + picked.length + '] ' + item.rel + '（' + formatSize(item.size) + '）');

      try {
        var result = await (function (current) {
          return uploadOne(current, targetDir, function (fraction) {
            var overall = (doneBytes + current.size * fraction) / totalBytes;
            setProgress(overall, current.name + ' ' + Math.round(fraction * 100) + '%');
          });
        })(item);

        doneBytes += item.size;
        ok++;
        log('  ✓ 已保存到音乐目录：' + result.path, 'ok');
      } catch (e) {
        doneBytes += item.size;
        failed++;
        log('  ✗ ' + (e && e.message ? e.message : String(e)), 'err');
      }
      setProgress(doneBytes / totalBytes);
    }

    if (ok > 0) {
      log('文件已就位，等待 12 秒让文件稳定后扫描上传目录…', 'info');
      await waitFileStable(12);
      await scanAndWait(targetDir);
    }

    log('完成：成功 ' + ok + ' 首，失败 ' + failed + ' 首', failed ? 'err' : 'ok');
    setProgress(1, '上传结束');
    toggleUploading(false);

    if (ok > 0) clearLocalSelection();
  }

  // ===== 事件绑定 =====

  function bindEvents() {
    $('serverRefreshBtn').addEventListener('click', function () {
      loadServerFolder(state.server.path);
    });

    $('pickFilesBtn').addEventListener('click', function () { $('filesInput').click(); });

    $('filesInput').addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []);
      setItems(files.map(function (file) { return { file: file, rel: file.name }; }));
      e.target.value = '';
    });

    var dropZone = $('dropZone');
    ['dragenter', 'dragover'].forEach(function (name) {
      dropZone.addEventListener(name, function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add('dragging');
      });
    });
    ['dragleave', 'dragend'].forEach(function (name) {
      dropZone.addEventListener(name, function (e) {
        e.preventDefault();
        dropZone.classList.remove('dragging');
      });
    });
    dropZone.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragging');
      if (state.uploading) return;
      collectDropped(e.dataTransfer).then(setItems).catch(function () {
        toast('读取拖拽的文件失败');
      });
    });

    $('selectAll').addEventListener('change', function (e) {
      if (state.uploading) return;
      var checked = e.target.checked;
      state.selected = {};
      if (checked) state.items.forEach(function (item) { state.selected[item.id] = true; });
      renderLocal();
    });

    $('uploadBtn').addEventListener('click', startUpload);
    $('cancelBtn').addEventListener('click', function () {
      state.cancelled = true;
      log('正在取消…', 'err');
    });

    window.addEventListener('beforeunload', function (e) {
      if (state.uploading) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  async function init() {
    bindEvents();
    updateTargetLabels();
    updateLocalSelection();

    try {
      var info = await pluginApi('/api/info');
      if (info && info.maxChunkSize) state.chunkBytes = info.maxChunkSize;
    } catch (e) {
      serverLog('插件后端未就绪：' + e.message, 'err');
    }

    await loadServerFolder('');
  }

  document.addEventListener('DOMContentLoaded', init);
})();
