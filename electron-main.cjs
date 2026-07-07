const { app, BrowserWindow, dialog, Menu, shell } = require('electron');

const getUpdateConfigFile = () => path.join(__dirname, 'update-config.json');

async function checkForUpdates(manual = true) {
  try {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(getUpdateConfigFile(), 'utf8')); } catch {}
    const updateUrl = String(cfg.updateUrl || '').trim();

    if (!/^https:\/\//i.test(updateUrl)) {
      if (manual) {
        dialog.showMessageBox({
          type: 'info',
          title: 'A.K. Payroll Updates',
          message: `A.K. Payroll ${app.getVersion()}`,
          detail: 'Automatic update checking is ready, but no secure update server has been configured yet. You can add one later without changing payroll data.',
          buttons: ['OK']
        });
      }
      return;
    }

    const response = await fetch(updateUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Update server returned ${response.status}`);
    const info = await response.json();
    const latest = String(info.version || '').trim();
    const downloadUrl = String(info.downloadUrl || '').trim();

    const currentParts = app.getVersion().split('.').map(n => parseInt(n,10)||0);
    const latestParts = latest.split('.').map(n => parseInt(n,10)||0);
    const newer = [0,1,2].some(i => (latestParts[i]||0) !== (currentParts[i]||0) &&
      (latestParts[i]||0) > (currentParts[i]||0) &&
      latestParts.slice(0,i).every((v,j)=>(v||0)===(currentParts[j]||0)));

    if (newer && /^https:\/\//i.test(downloadUrl)) {
      const r = await dialog.showMessageBox({
        type: 'info',
        title: 'A.K. Payroll Update Available',
        message: `Version ${latest} is available`,
        detail: `Installed version: ${app.getVersion()}\n\nYour payroll data is stored separately and is not deleted by the installer.`,
        buttons: ['Download Update', 'Later'],
        defaultId: 0,
        cancelId: 1
      });
      if (r.response === 0) await shell.openExternal(downloadUrl);
    } else {
      dialog.showMessageBox({
        type: 'info',
        title: 'A.K. Payroll Updates',
        message: 'You are up to date',
        detail: `Installed version: ${app.getVersion()}`,
        buttons: ['OK']
      });
    }
  } catch (err) {
    if (manual) dialog.showErrorBox('A.K. Payroll Update Check', `Could not check for updates.\n\n${err.message}`);
  }
}

function installAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [{ role: 'quit', label: 'Exit' }]
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Check for Updates...', click: () => checkForUpdates(true) },
        { type: 'separator' },
        { label: `About A.K. Payroll ${app.getVersion()}`, enabled: false }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const Database = require('better-sqlite3');

let serverProcess;
let mainWindow;
let dataDir;
let backupDir;
let changeBackupTimer = null;
let dbWatcher = null;
let backupInProgress = false;
let restoringBackup = false;
const PORT = 37841;
const RETAIN_BACKUPS = 30;

function waitForServer(url, timeoutMs = 60000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const req = http.get(url, res => { res.resume(); resolve(); });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) reject(new Error('Local server did not start in time'));
        else setTimeout(tryOnce, 300);
      });
      req.setTimeout(1000, () => req.destroy());
    };
    tryOnce();
  });
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function cleanupOldBackups() {
  if (!fs.existsSync(backupDir)) return;
  const files = fs.readdirSync(backupDir)
    .filter(x => /^OM-Enviro-Payroll-Backup-.*\.db$/i.test(x))
    .map(name => ({ name, t: fs.statSync(path.join(backupDir, name)).mtimeMs }))
    .sort((a,b) => b.t-a.t);
  for (const f of files.slice(RETAIN_BACKUPS)) {
    try { fs.unlinkSync(path.join(backupDir, f.name)); } catch (_) {}
  }
}

async function createBackup(reason = 'manual', quiet = false) {
  if (backupInProgress || restoringBackup) return null;
  backupInProgress = true;
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const source = path.join(dataDir, 'payroll.db');
    if (!fs.existsSync(source)) throw new Error('Payroll database was not found.');
    const target = path.join(backupDir, `OM-Enviro-Payroll-Backup-Latest.db`);
    const db = new Database(source, { readonly: true, fileMustExist: true });
    try { await db.backup(target); } finally { db.close(); }
    cleanupOldBackups();
    if (!quiet) dialog.showMessageBox(mainWindow, { type:'info', title:'Backup complete', message:'Payroll backup created successfully.', detail:target });
    return target;
  } catch (err) {
    if (!quiet) dialog.showErrorBox('Backup failed', err.message);
    return null;
  } finally {
    backupInProgress = false;
  }
}

function startChangeBackupWatcher() {
  // SQLite WAL mode writes changes to payroll.db-wal. Watch all database files and
  // create a consistent SQLite backup shortly after each burst of saved changes.
  dbWatcher = fs.watch(dataDir, (eventType, filename) => {
    const name = String(filename || '');
    if (restoringBackup || !/^payroll\.db(?:-wal|-shm)?$/i.test(name)) return;
    clearTimeout(changeBackupTimer);
    changeBackupTimer = setTimeout(() => createBackup('after-change', true), 1200);
  });
  dbWatcher.on('error', () => {});
}

async function restoreBackup() {
  const pick = await dialog.showOpenDialog(mainWindow, {
    title: 'Restore A.K. Payroll Backup',
    defaultPath: backupDir,
    properties: ['openFile'],
    filters: [{ name:'A.K. Payroll database backup', extensions:['db'] }]
  });
  if (pick.canceled || !pick.filePaths[0]) return;
  const chosen = pick.filePaths[0];
  const confirm = await dialog.showMessageBox(mainWindow, {
    type:'warning', buttons:['Cancel','Restore'], defaultId:0, cancelId:0,
    title:'Confirm restore',
    message:'Restore this backup?',
    detail:'Current payroll data will be backed up first, then replaced. The app will restart.'
  });
  if (confirm.response !== 1) return;
  try {
    await createBackup('before-restore', true);
    restoringBackup = true;
    if (serverProcess && !serverProcess.killed) { serverProcess.kill(); serverProcess = null; await new Promise(r=>setTimeout(r,700)); }
    const target = path.join(dataDir, 'payroll.db');
    for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(target + suffix); } catch (_) {} }
    fs.copyFileSync(chosen, target);
    app.relaunch();
    app.exit(0);
  } catch (err) { dialog.showErrorBox('Restore failed', err.message); }
}

function installMenu() {
  const template = [{
    label:'File', submenu:[
      { label:'Backup Now', accelerator:'CmdOrCtrl+Shift+B', click:()=>createBackup('manual') },
      { label:'Restore Backup…', click:restoreBackup },
      { label:'Open Backup Folder', click:()=>{ fs.mkdirSync(backupDir,{recursive:true}); shell.openPath(backupDir); } },
      { type:'separator' },
      { role:'quit' }
    ]
  }, { label:'View', submenu:[{role:'reload'},{role:'togglefullscreen'}] }];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  dataDir = path.join(app.getPath('userData'), 'data');
  backupDir = path.join(app.getPath('documents'), 'OM Enviro Payroll Backups');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  installMenu();
  const serverFile = path.join(app.getAppPath(), 'server.js');
  let serverLog = '';
  serverProcess = spawn(process.execPath, [serverFile], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE:'1', PORT:String(PORT), AK_PAYROLL_DATA_DIR:dataDir, JWT_SECRET:process.env.JWT_SECRET || 'ak-payroll-local-desktop-secret-change-v1' },
    stdio:['ignore','pipe','pipe'],
    windowsHide:true
  });
  const collect = chunk => {
    serverLog += chunk.toString();
    if (serverLog.length > 12000) serverLog = serverLog.slice(-12000);
  };
  serverProcess.stdout.on('data', collect);
  serverProcess.stderr.on('data', collect);
  serverProcess.on('error', err => collect(`\nSTART ERROR: ${err.stack || err.message}`));

  const earlyExit = new Promise((_, reject) => {
    serverProcess.once('exit', (code, signal) => {
      reject(new Error(`Local service exited before startup (code ${code}, signal ${signal || 'none'}).\n\n${serverLog || 'No server output was captured.'}`));
    });
  });

  try {
    await Promise.race([
      waitForServer(`http://127.0.0.1:${PORT}`, 60000),
      earlyExit
    ]);
  } catch (err) {
    const detail = `${err.message}\n\n${serverLog}`.trim();
    dialog.showErrorBox('OM Enviro Payroll - startup error', detail);
    app.quit();
    return;
  }

  mainWindow = new BrowserWindow({ width:1360, height:860, minWidth:900, minHeight:600, autoHideMenuBar:false, webPreferences:{ contextIsolation:true, nodeIntegration:false, sandbox:true } });
  await mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  // Keep a startup safety backup and automatically back up again just after
  // every saved database change (debounced so one user action creates one backup).
  setTimeout(()=>createBackup('startup', true), 5000);
  startChangeBackupWatcher();
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  clearTimeout(changeBackupTimer);
  if (dbWatcher) { try { dbWatcher.close(); } catch (_) {} }
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
});
