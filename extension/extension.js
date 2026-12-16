'use strict';
const vscode = require('vscode');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { RelayServer } = require('./core/relay');
const { DeviceStore } = require('./core/store');
const identityLib = require('./core/identity');
const agentHost = require('./core/agentHost');
const { cmpVersion } = agentHost;
const { SessionMonitor } = require('./core/monitor');
const { isSessionAttachment, isInFolder, sessionIdOf } = require('./core/attachments');
const { PersistentTunnel } = require('./core/tunnel');
const { PreviewManager } = require('./core/preview');
const { GistRendezvous } = require('./core/rendezvous');
const { SharedState } = require('./shared');
const push = require('./core/push');
const { Leader } = require('./leader');
const { SidebarProvider, renderQrSvg } = require('./sidebar');

const STATE_ENABLED = 'pocketPilot.enabled';
const STATE_CLOUDFLARED_OK = 'pocketPilot.cloudflaredConsent';
const STATE_RDV_ASKED = 'pocketPilot.rendezvousAsked';
const STATE_UPDATE_NOTIFIED = 'pocketPilot.updateNotified';
const STATE_INTRODUCED = 'pocketPilot.introduced';
const PUSH_SUBJECT = 'mailto:pocket-pilot@users.noreply.github.com';
const EXTENSION_ID = 'mithawala.pocket-pilot';
// VS Code's "Install Extension VSIX": it installs and then offers Restart Extensions, which starts the
// new version (a plain extension host restart keeps running the version VS Code started with).
const INSTALL_VSIX_COMMAND = 'workbench.extensions.command.installFromVSIX';
const REPO = 'mithawala/pocket-pilot';
const DEFAULT_PWA_URL = 'https://mithawala.github.io/pocket-pilot/app/';

/** The app URL to put in pairing links, with a trailing slash; the product page's address means the app. */
function normalizePwaUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (!url.endsWith('/')) url += '/';
  return /^https:\/\/mithawala\.github\.io\/pocket-pilot\/$/i.test(url) ? DEFAULT_PWA_URL : url;
}

function settings() {
  const c = vscode.workspace.getConfiguration('pocketPilot');
  return {
    autoStart: c.get('autoStart', true),
    pwaUrl: normalizePwaUrl(c.get('pwaUrl', DEFAULT_PWA_URL)),
    extraAllowedOrigins: c.get('extraAllowedOrigins', []) || [],
    tunnelMode: c.get('tunnel.mode', 'quick'),
    customUrl: String(c.get('tunnel.customUrl', '') || '').trim().replace(/\/+$/, ''),
    cloudflaredPath: String(c.get('tunnel.cloudflaredPath', '') || '').trim(),
    port: Number(c.get('port', 0)) || 0,
    requireApproval: c.get('security.requireApproval', true),
    passkey: c.get('security.passkey', 'required'),
    allowTotp: c.get('security.authenticatorApp', true) !== false,
    passkeyGraceHours: Number(c.get('security.passkeyGraceHours', 12)),
    pairingCodeMinutes: Math.min(60, Math.max(1, Number(c.get('security.pairingCodeMinutes', 10)) || 10)),
    rendezvous: c.get('rendezvous.enabled', true),
    notifyInput: c.get('notifications.inputNeeded', true),
    notifyDone: c.get('notifications.finished', true),
    notifyErrors: c.get('notifications.errors', true),
    skipWhileActive: c.get('notifications.skipWhileActive', true),
    uploadsFolder: String(c.get('uploads.folder', '.pocket-pilot/uploads') || '.pocket-pilot/uploads'),
    filesBrowse: c.get('files.browse', 'computer') === 'sessions' ? 'sessions' : 'computer',
  };
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

class PocketPilotService {
  constructor(context) {
    this.ctx = context;
    this.log = vscode.window.createOutputChannel('Pocket Pilot', { log: true });
    this.storageDir = context.globalStorageUri.fsPath;
    fs.mkdirSync(this.storageDir, { recursive: true });
    this.userData = agentHost.userDataFromGlobalStorage(this.storageDir);
    this.state = 'stopped';
    this.error = null;
    this.relay = null;
    this.publicUrl = null;
    this.tunnelReachable = false;
    this.pairing = null;
    this.standby = null;
    this.lastNotified = new Map();
    this.store = new DeviceStore(path.join(this.storageDir, 'devices.json'), { watch: true });
    this.leader = new Leader(this.storageDir, vscode.workspace.name || 'VS Code');
    this.shared = new SharedState(this.storageDir);
    this.mirror = null;
    this._mirrorAt = 0;
    this._published = 0;
    this._asking = new Set();
    this._changed = new vscode.EventEmitter();
    this.onDidChange = this._changed.event;
    this._changeTimer = null;
    this._disposables = [];
  }

  logLine(level, msg) {
    const fn = { info: 'info', warn: 'warn', error: 'error', debug: 'debug' }[level] || 'info';
    this.log[fn](msg);
  }

  changed() {
    clearTimeout(this._changeTimer);
    this._changeTimer = setTimeout(() => {
      this._changed.fire();
      this._updateStatusBar();
      if (this.state === 'running') this._publishMirror();
    }, 60);
  }

  async init() {
    const ctx = this.ctx;
    this.sidebar = new SidebarProvider(this, ctx.extensionUri);
    ctx.subscriptions.push(vscode.window.registerWebviewViewProvider('pocketPilot.panel', this.sidebar, { webviewOptions: { retainContextWhenHidden: true } }));
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    this.statusBar.command = 'pocketPilot.focus';
    ctx.subscriptions.push(this.statusBar, this.log, this._changed);

    const cmd = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, (...a) => Promise.resolve(fn(...a)).catch((err) => this._showError(err))));
    cmd('pocketPilot.start', () => this.start({ interactive: true }));
    cmd('pocketPilot.stop', () => this.stop());
    cmd('pocketPilot.pair', () => this.showPairing());
    cmd('pocketPilot.focus', () => vscode.commands.executeCommand('pocketPilot.panel.focus'));
    cmd('pocketPilot.copyPairingLink', () => this.copyPairingLink());
    cmd('pocketPilot.restartTunnel', () => this.restartTunnel());
    cmd('pocketPilot.removeDevice', (id) => this.removeDevice(id));
    cmd('pocketPilot.removeAllDevices', () => this.removeAllDevices());
    cmd('pocketPilot.resetIdentity', () => this.resetIdentity());
    cmd('pocketPilot.signInRendezvous', () => this.enableRendezvous());
    cmd('pocketPilot.takeOver', () => this.takeOver());
    cmd('pocketPilot.openLocalPwa', () => this.openLocalPwa());
    cmd('pocketPilot.showLogs', () => this.log.show());
    cmd('pocketPilot.checkForUpdates', () => this.checkForUpdate({ quiet: false }));
    cmd('pocketPilot.installUpdate', () => this.installUpdate());
    const updateCheck = () => this.checkForUpdate().catch((err) => this.logLine('warn', `Update check failed: ${err.message}`));
    this._updateTimers = [setTimeout(updateCheck, 20000), setInterval(updateCheck, 12 * 3600 * 1000)];
    for (const t of this._updateTimers) t.unref?.();
    cmd('pocketPilot.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:mithawala.pocket-pilot'));

    ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('pocketPilot')) this._onConfigChanged(e);
    }));
    // vscode://mithawala.pocket-pilot/open | /start | /pair | /stop (open shows the panel)
    ctx.subscriptions.push(vscode.window.registerUriHandler({
      handleUri: (uri) => {
        const action = uri.path.replace(/^\/+/, '');
        const run = { start: () => this.start({ interactive: true }), pair: () => this.showPairing(), stop: () => this.stop() }[action];
        Promise.resolve(run ? run() : vscode.commands.executeCommand('pocketPilot.panel.focus')).catch((err) => this._showError(err));
      },
    }));
    this.store.on('change', () => this.changed());
    // Devices removed here or in another VS Code window lose their live connections at once.
    this.store.on('removed', (ids) => {
      for (const id of ids) this.relay?.revokeDevice(id);
    });

    // Host keys are loaded (or created) only by the window that wins leadership, in start():
    // several windows activating at once must never race to create different identities.
    this.identity = null;
    this.rendezvous = null;
    this.monitor = new SessionMonitor({ getEndpoint: () => this.endpoint(), storeSize: (uri) => this._sessionStoreSize(uri), log: (l, m) => this.logLine(l, m) });
    this.monitor.on('sessions', () => this.changed());
    this.monitor.on('status', () => this.changed());
    this.monitor.on('effective', ({ uri, status }) => this.relay?.pushSummaryChange(uri, { status }));
    this.monitor.on('transition', (t) => this._notify(t).catch((err) => this.logLine('warn', `Notification failed: ${err.message}`)));
    // The quick tunnel keeps running when VS Code restarts or another window takes over, so its address
    // (and every paired device's connection) survives; Stop and New tunnel end it.
    this.tunnel = new PersistentTunnel({ storageDir: this.storageDir, log: (l, m) => this.logLine(l, m), configuredPath: () => settings().cloudflaredPath });
    this.tunnel.on('state', () => this.changed());
    this.tunnel.on('url', (url) => this._onPublicUrl(url));

    this.logLine('info', `Pocket Pilot ready; agent host: ${agentHost.describeEndpoint(this.endpoint())}`);
    this._updateStatusBar();
    // Every window follows the one that runs Pocket Pilot (and takes over when it closes).
    this._sharedTimer = setInterval(() => this._pollShared(), 1500);
    this._sharedTimer.unref?.();
    ctx.subscriptions.push(vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) this._checkApprovals();
    }));
    const holder = this.leader.holder();
    if (holder && holder.pid !== process.pid) this._pollShared();
    else if ((ctx.globalState.get(STATE_ENABLED, false) || this.shared.enabled()) && settings().autoStart) {
      this.start({ interactive: false }).catch((err) => this.logLine('warn', `Auto-start failed: ${err.message}`));
    }
    // Right after installing, open the panel once: not everyone spots the new icon in the Activity Bar.
    if (!ctx.globalState.get(STATE_INTRODUCED, false)) {
      ctx.globalState.update(STATE_INTRODUCED, true);
      if (!this.store.list().length && !ctx.globalState.get(STATE_ENABLED, false)) {
        const t = setTimeout(() => Promise.resolve(vscode.commands.executeCommand('pocketPilot.panel.focus')).catch(() => {}), 1500);
        t.unref?.();
      }
    }
  }

  /** Loads the persistent host secrets. Only called while holding the leader lock. */
  async _loadSecrets() {
    const secrets = this.ctx.secrets;
    this.identity = await identityLib.loadHostIdentity(secrets, os.hostname());
    this.vapid = await identityLib.loadVapid(secrets);
    const rdvKey = await identityLib.loadRendezvousKey(secrets);
    this.rendezvous = new GistRendezvous({
      getToken: (interactive) => this._githubToken(['gist'], interactive),
      stateFile: path.join(this.storageDir, 'rendezvous.json'),
      hostId: this.identity.hostId,
      key: rdvKey,
      legacyInUse: () => this.store.list().some((d) => !d.rdv2),
      log: (l, m) => this.logLine(l, m),
    });
    this.logLine('info', `Host "${this.identity.name}" fingerprint ${identityLib.fingerprintText(this.identity.fingerprint)}`);
  }

  endpoint() {
    return agentHost.selectEndpoint(this.userData);
  }

  /** What VS Code keeps on disk for a session (its history and the files its edits changed), or null. */
  _sessionStoreSize(sessionUri) {
    const id = sessionIdOf(sessionUri);
    if (!id || !this.userData) return null;
    const db = path.join(this.userData, 'agentSessionData', id, 'session.db');
    let total = null;
    for (const f of [db, `${db}-wal`]) {
      try {
        total = (total || 0) + fs.statSync(f).size;
      } catch {
        /* not there */
      }
    }
    return total;
  }

  /** Restarts VS Code's agent host after it stopped (VS Code gives up after it crashes 5 times in a row). */
  async _restartAgentHost() {
    this.logLine('info', 'A device asked to restart the VS Code agent host');
    await vscode.commands.executeCommand('workbench.action.chat.restartLocalAgentHost');
  }

  // ------------------------------------------------------------------ lifecycle

  async start({ interactive = true } = {}) {
    if (this.state === 'running' || this.state === 'starting') {
      if (interactive) this.showPairing();
      return;
    }
    const lead = this.leader.acquire();
    if (!lead.ok) {
      // Another window runs Pocket Pilot: this one mirrors it (same QR code, phones and buttons).
      this.state = 'standby';
      this.standby = lead.holder;
      this._pollShared();
      this.changed();
      if (interactive) await this.showPairing();
      return;
    }
    this.state = 'starting';
    this.error = null;
    this.standby = null;
    this.changed();
    try {
      if (!this.endpoint()) this.logLine('warn', 'The VS Code agent host endpoint was not found yet; phones will see sessions once it starts.');
      await this._loadSecrets();
      await this._startRelay();
      this.monitor.start();
      await this._startTunnel(interactive);
      await this._checkPwaUrl();
      this._pwaTimer = setInterval(() => {
        if (this.pwaFallback) this._checkPwaUrl();
      }, 10 * 60 * 1000);
      this.state = 'running';
      await this.ctx.globalState.update(STATE_ENABLED, true);
      this.shared.setEnabled(true);
      vscode.commands.executeCommand('setContext', 'pocketPilot.running', true);
      this._leaderTimer = setInterval(() => this._checkTakeover(), 3000);
      if (interactive && settings().rendezvous) this._maybeAskRendezvous();
      await this.newPairingCode();
      this.logLine('info', `Remote access is on (${this.publicUrl || `local port ${this.relay.port}`})`);
    } catch (err) {
      this.state = 'error';
      this.error = err.message;
      this.logLine('error', `Start failed: ${err.message}`);
      await this._teardown();
      this.leader.release();
      if (interactive) this._showError(err);
    }
    this.changed();
  }

  async stop({ remember = true, handOverTo = null } = {}) {
    if (this.state === 'standby') {
      // Stopping from any window stops Pocket Pilot everywhere.
      this.shared.setEnabled(false);
      this.shared.request('stop');
      return;
    }
    // Before letting go of the lock: otherwise another window could see "enabled" with no leader and restart it.
    if (remember) this.shared.setEnabled(false);
    // Handing over to another window keeps the tunnel (and its address) for that window.
    await this._teardown({ keepTunnel: !!handOverTo });
    this.state = 'stopped';
    if (handOverTo) this.leader.handOver(handOverTo);
    else this.leader.release();
    if (remember) await this.ctx.globalState.update(STATE_ENABLED, false);
    vscode.commands.executeCommand('setContext', 'pocketPilot.running', false);
    this.logLine('info', 'Remote access stopped');
    this.changed();
  }

  /** keepTunnel: leave cloudflared running for whichever window or VS Code session runs Pocket Pilot next. */
  async _teardown({ keepTunnel = false } = {}) {
    clearInterval(this._leaderTimer);
    clearInterval(this._pwaTimer);
    clearTimeout(this._pairingTimer);
    this.shared.clearMirror();
    this.pairing = null;
    const relay = this.relay;
    this.relay = null;
    const previews = this.previews;
    this.previews = null;
    this.publicUrl = null;
    this.tunnelReachable = false;
    await Promise.allSettled([relay?.close(), this.tunnel?.stop({ keep: keepTunnel }), previews?.closeAll()]);
    this.monitor?.stop();
  }

  async dispose() {
    clearInterval(this._sharedTimer);
    for (const t of this._updateTimers || []) clearTimeout(t);
    this.store.unwatch();
    // The window is closing or reloading, or VS Code quits: remote access resumes at the same address.
    await this._teardown({ keepTunnel: true });
    this.leader.release();
  }

  /** Keeps this window in step with the one that runs Pocket Pilot (runs every 1.5 s in every window). */
  _pollShared() {
    this._checkApprovals();
    if (this.state === 'running') {
      this._processRequests();
      if (Date.now() - this._published > 5000) this._publishMirror();
      return;
    }
    if (this.state === 'starting' || this._takingOver) return;
    const holder = this.leader.holder();
    if (holder && holder.pid !== process.pid) {
      if (this.state !== 'standby' || this.standby?.pid !== holder.pid) {
        this.state = 'standby';
        this.standby = holder;
        vscode.commands.executeCommand('setContext', 'pocketPilot.running', true);
        this.changed();
      }
      const m = this.shared.readMirror();
      const at = m?.pid === holder.pid ? m.at : 0;
      if (at !== this._mirrorAt) {
        this._mirrorAt = at;
        this.mirror = at ? m : null;
        this.changed();
      }
      return;
    }
    if (this.state === 'standby') {
      // The window that ran Pocket Pilot is gone (closed) or stopped it for everyone.
      this.state = 'stopped';
      this.standby = null;
      this.mirror = null;
      this._mirrorAt = 0;
      vscode.commands.executeCommand('setContext', 'pocketPilot.running', false);
      this.changed();
      if (this.shared.enabled() && settings().autoStart) {
        this.logLine('info', 'The Pocket Pilot window closed; taking over here');
        this.start({ interactive: false }).catch((err) => this.logLine('warn', `Take over failed: ${err.message}`));
      }
    }
  }

  _publishMirror() {
    this._published = Date.now();
    this.shared.writeMirror({ pid: process.pid, label: this.leader.label, at: this._published, view: this._ownViewState() });
  }

  /** Buttons pressed in other windows' panels. */
  _processRequests() {
    for (const r of this.shared.takeRequests()) {
      const run = {
        newCode: () => this.newPairingCode(),
        restartTunnel: () => this.restartTunnel(),
        stop: () => this.stop(),
        enableRendezvous: () => this.enableRendezvous({ silent: true }),
        closePreview: () => this.closePreview(r.args?.key),
      }[r.action];
      if (run) Promise.resolve(run()).catch((err) => this.logLine('warn', `${r.action} from another window failed: ${err.message}`));
    }
  }

  _checkTakeover() {
    const to = this.leader.pendingTakeover();
    if (to) {
      this.leader.clearTakeover();
      this.logLine('info', `Another window (${to.label || `pid ${to.pid}`}) took over Pocket Pilot`);
      this.stop({ remember: false, handOverTo: to }).then(() => {
        this.state = 'standby';
        this.standby = { pid: to.pid, label: to.label || 'another window' };
        this.changed();
      });
    }
  }

  async takeOver() {
    if (this.state !== 'standby') return this.start({ interactive: true });
    this._takingOver = true;
    try {
      this.leader.requestTakeover();
      // The running window stops and hands its lock to this one.
      for (let i = 0; i < 20; i++) {
        const h = this.leader.holder();
        if (!h || h.pid === process.pid) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      this.state = 'stopped';
      this.mirror = null;
      await this.start({ interactive: true });
    } finally {
      this._takingOver = false;
    }
  }

  async _startRelay() {
    const pwaDir = path.join(this.ctx.extensionUri.fsPath, 'pwa');
    // The pages sessions run (a dev server, a review page), each opened on a device through a quick tunnel of its own.
    this.previews = settings().tunnelMode === 'quick' ? new PreviewManager({ storageDir: path.join(this.storageDir, 'previews'), findBinary: () => this.tunnel.findBinary(), log: (l, m) => this.logLine(l, m) }) : null;
    this.previews?.on('change', () => this.changed());
    this.relay = new RelayServer({
      identity: this.identity,
      store: this.store,
      getAgentEndpoint: () => this.endpoint(),
      restartAgentHost: () => this._restartAgentHost(),
      previews: this.previews,
      approveDevice: (info) => this._approve(info),
      allowedOrigins: () => this.allowedOrigins(),
      policy: () => {
        const s = settings();
        return { requireApproval: s.requireApproval, passkey: s.passkey, passkeyGraceHours: s.passkeyGraceHours, allowTotp: s.allowTotp };
      },
      welcomeExtras: (device) => ({ vapidPublicKey: this.vapid.publicKey, rendezvous: this._rendezvousFor(device), pwaUrl: settings().pwaUrl || null }),
      isReadAllowed: (uri) => this._isReadAllowed(uri),
      linkedPathsFile: path.join(this.storageDir, 'linked-paths.json'),
      // Files: up from a session's folder to the rest of this PC (setting); never into Pocket Pilot's own data,
      // and VS Code's is closed like other apps' data.
      browseComputer: () => settings().filesBrowse === 'computer',
      closedPaths: [this.storageDir],
      appDataPaths: [this.userData],
      sessionFolders: () => this._sessionFolders(),
      isAttachment: (uri) => this._isAttachment(uri),
      adjustSummary: (s) => this.monitor.adjustSummary(s),
      uploadFolder: (req) => this._uploadFolder(req),
      pwaDir: fs.existsSync(pwaDir) ? pwaDir : undefined,
      tunnelRedirect: () => (settings().pwaUrl && !this.pwaFallback ? settings().pwaUrl : null),
      log: (l, m) => this.logLine(l, m),
    });
    this.relay.on('connections', () => this.changed());
    this.relay.on('paired', (d) => {
      vscode.window.showInformationMessage(`Pocket Pilot: "${d.name}" is paired${d.passkey ? ' and protected by a passkey' : d.totp ? ' and protected by an authenticator app' : ''}.`);
      this.changed();
    });
    this.relay.on('pairing-token-used', () => setTimeout(() => this.newPairingCode(), 1500));
    this.relay.on('push-test', (id) => this._sendTestPush(id));
    this.relay.on('device-removed', () => {
      this.rendezvous?.retireLegacy().catch(() => {});
      this.changed();
    });
    // The same local port as last time: a still-running tunnel forwards there.
    const fixed = settings().port;
    const port = fixed || (settings().tunnelMode === 'quick' && (await this.tunnel.adoptablePort())) || this._lastRelayPort();
    await this.relay.listen(port, '127.0.0.1').catch((err) => {
      if (fixed) throw err;
      return this.relay.listen(0, '127.0.0.1');
    });
    try {
      fs.writeFileSync(path.join(this.storageDir, 'relay.json'), JSON.stringify({ port: this.relay.port }));
    } catch {
      /* best effort */
    }
  }

  _lastRelayPort() {
    try {
      return Number(JSON.parse(fs.readFileSync(path.join(this.storageDir, 'relay.json'), 'utf8')).port) || 0;
    } catch {
      return 0;
    }
  }

  /** Where a connecting device finds this PC after an address change; a device told about the shared gist no longer needs the old one. */
  _rendezvousFor(device) {
    if (!settings().rendezvous) return null;
    const info = this.rendezvous.info();
    if (info && this.rendezvous.shared && device && !device.rdv2) {
      this.store.update(device.id, { rdv2: true });
      this.rendezvous.retireLegacy().catch(() => {});
    }
    return info;
  }

  async _startTunnel(interactive) {
    const s = settings();
    if (s.tunnelMode === 'none') {
      this.publicUrl = null;
      return;
    }
    if (s.tunnelMode === 'custom') {
      if (!/^https:\/\/[^\s/]+/.test(s.customUrl)) throw new Error('Set "pocketPilot.tunnel.customUrl" to your public https:// URL, or switch the tunnel mode back to "quick".');
      this._onPublicUrl(s.customUrl);
      return;
    }
    let bin = this.tunnel.findBinary();
    if (!bin) {
      if (!this.ctx.globalState.get(STATE_CLOUDFLARED_OK, false)) {
        if (!interactive) throw new Error('cloudflared is not installed yet — start Pocket Pilot from the sidebar once.');
        const ok = await vscode.window.showInformationMessage(
          'Pocket Pilot uses the free Cloudflare quick tunnel so your phone, tablet or other computer can reach this PC from anywhere. Download the official cloudflared binary (about 55 MB) from github.com/cloudflare/cloudflared?',
          { modal: true, detail: 'The download is verified against the SHA-256 digest GitHub publishes. All traffic through the tunnel is end-to-end encrypted: Cloudflare cannot read it.' },
          'Download',
        );
        if (ok !== 'Download') throw new Error('cloudflared is needed for remote access (download declined).');
        await this.ctx.globalState.update(STATE_CLOUDFLARED_OK, true);
      }
      bin = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Pocket Pilot' }, (p) => this.tunnel.download((m) => p.report({ message: m })));
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Pocket Pilot: opening tunnel…' }, () => this.tunnel.start(this.relay.port, bin));
  }

  async restartTunnel() {
    if (this.state === 'standby') return this.shared.request('restartTunnel');
    if (this.state !== 'running') return this.start({ interactive: true });
    if (settings().tunnelMode !== 'quick') return;
    this.tunnelReachable = false;
    this.publicUrl = null;
    this.pairing = null;
    this.changed();
    await this.tunnel.restart();
  }

  /** Closes a page open on devices (its tunnel ends), also from another window's panel. */
  async closePreview(key) {
    if (typeof key !== 'string') return undefined;
    if (this.state === 'standby') return this.shared.request('closePreview', { key });
    return this.previews?.close(key);
  }

  _onPublicUrl(url) {
    this.publicUrl = url;
    this.tunnelReachable = false;
    if (settings().rendezvous) this.rendezvous.publishWithRetry(url).then(() => this.changed());
    if (this.state === 'running') this.newPairingCode();
    this._checkReachable(url);
    this.changed();
  }

  /** Until the relay answers through the tunnel: checked again until it does, or the address changes. */
  _checkReachable(url) {
    if (settings().tunnelMode !== 'quick') {
      this.tunnelReachable = true;
      return;
    }
    this.tunnel.waitReachable().then(() => {
      if (this.publicUrl !== url) return;
      this.tunnelReachable = true;
      this.changed();
      this._announceAddress(url).catch((err) => this.logLine('warn', `Telling devices the new address failed: ${err.message}`));
    }).catch((err) => {
      if (this.publicUrl !== url) return;
      this.logLine('warn', `${err.message}; checking again in 30s`);
      setTimeout(() => this._checkReachable(url), 30000).unref?.();
    });
  }

  /**
   * A newly opened tunnel has a new address, which devices find through the auto-reconnect gist. Without
   * it, the devices this PC sends notifications to get the address in one (end-to-end encrypted) and
   * connect there (rememberAddress in the app's sw.js). A tunnel kept from before keeps its address.
   */
  async _announceAddress(url) {
    const rdv = this.rendezvous;
    if (this.tunnel.kept || this._announced === url || (settings().rendezvous && rdv?.status === 'ready' && rdv.lastUrl === url)) return;
    this._announced = url;
    const devices = this.store.list().filter((d) => d.push);
    if (!devices.length) return;
    this.logLine('info', `New address, and no auto-reconnect gist: telling ${devices.length} device(s) by notification`);
    await this._pushTo(devices, {
      v: 1, kind: 'address', url, title: '🔄 Pocket Pilot', body: `${this.identity.name} has a new address. This device connects there now.`,
      hostId: this.identity.hostId, tag: `${this.identity.hostId}:address`, ts: Date.now(),
    }, { urgency: 'normal', ttl: 86400 });
  }

  async _onConfigChanged(e) {
    this.changed();
    if (this.state !== 'running') return;
    const restartKeys = ['pocketPilot.tunnel', 'pocketPilot.port'];
    if (restartKeys.some((k) => e.affectsConfiguration(k))) {
      const pick = await vscode.window.showInformationMessage('Pocket Pilot: restart remote access to apply the new tunnel settings?', 'Restart');
      if (pick) {
        await this.stop({ remember: false });
        await this.start({ interactive: true });
      }
    } else if (e.affectsConfiguration('pocketPilot.pwaUrl') || e.affectsConfiguration('pocketPilot.security.pairingCodeMinutes')) {
      await this._checkPwaUrl();
      await this.newPairingCode();
    } else if (e.affectsConfiguration('pocketPilot.rendezvous.enabled') && settings().rendezvous && this.publicUrl) {
      this.rendezvous.publish(this.publicUrl, { interactive: true }).then(() => this.changed());
    }
  }

  // ------------------------------------------------------------------ pairing

  allowedOrigins() {
    const s = settings();
    const out = new Set();
    const add = (u) => {
      try {
        out.add(new URL(u).origin);
      } catch {
        /* ignore invalid */
      }
    };
    if (s.pwaUrl) add(s.pwaUrl);
    for (const o of s.extraAllowedOrigins) add(o);
    if (this.relay) {
      out.add(`http://127.0.0.1:${this.relay.port}`);
      out.add(`http://localhost:${this.relay.port}`);
    }
    if (this.publicUrl && (!s.pwaUrl || this.pwaFallback)) add(this.publicUrl);
    return [...out];
  }

  /**
   * True when a self-hosted app URL is not reachable yet (not published): pairing links then use the copy
   * the relay serves through the tunnel. The hosted app is always used, even if this PC can't reach it
   * right now: the phone loads it, not the PC.
   */
  async _checkPwaUrl() {
    const url = settings().pwaUrl;
    if (!url || url === DEFAULT_PWA_URL) {
      this.pwaFallback = false;
      return;
    }
    let ok = false;
    try {
      const res = await fetch(new URL('manifest.webmanifest', url), { cache: 'no-store', redirect: 'follow' });
      ok = res.ok;
    } catch {
      ok = false;
    }
    const was = this.pwaFallback;
    this.pwaFallback = !ok;
    if (this.pwaFallback && !was) this.logLine('warn', `The Pocket Pilot app is not reachable at ${url} yet; pairing links use the copy served through the tunnel until it is published.`);
    if (was && !this.pwaFallback) {
      this.logLine('info', `The Pocket Pilot app is live at ${url}`);
      await this.newPairingCode();
    }
    this.changed();
  }

  async newPairingCode() {
    if (this.state === 'standby') return this.shared.request('newCode');
    clearTimeout(this._pairingTimer);
    if (!this.relay || this.state === 'stopped') return;
    const s = settings();
    const connectUrl = this.publicUrl || (s.tunnelMode === 'none' ? `http://127.0.0.1:${this.relay.port}` : null);
    if (!connectUrl) {
      this.pairing = null;
      this.changed();
      return;
    }
    const sc = await identityLib.loadSecureChannel();
    const ttl = s.pairingCodeMinutes * 60 * 1000;
    const t = await this.relay.createPairingToken(ttl);
    const fragment = sc.encodePairingFragment({ url: connectUrl, token: t.token, hostFingerprint: this.identity.fingerprint, name: this.identity.name });
    const page = (s.pwaUrl && s.tunnelMode !== 'none' && !this.pwaFallback ? s.pwaUrl : `${connectUrl}/`).replace(/#.*$/, '');
    const link = `${page}#${fragment}`;
    this.pairing = { link, expiresAt: t.expiresAt, svg: renderQrSvg(link) };
    this._pairingTimer = setTimeout(() => this.newPairingCode(), ttl);
    this.changed();
  }

  async showPairing() {
    if (this.state === 'standby') {
      this.shared.request('newCode');
      await vscode.commands.executeCommand('pocketPilot.panel.focus');
      return;
    }
    if (this.state !== 'running') return this.start({ interactive: true });
    await this.newPairingCode();
    await vscode.commands.executeCommand('pocketPilot.panel.focus');
  }

  async copyPairingLink() {
    const pairing = this.state === 'standby' ? this.mirror?.view?.pairing : (this.pairing || (await this.newPairingCode(), this.pairing));
    if (!pairing?.link) throw new Error('Remote access is not running.');
    await vscode.env.clipboard.writeText(pairing.link);
    vscode.window.showInformationMessage('Pairing link copied. It works once and expires soon — open it only on your own device.');
  }

  /**
   * A phone asks to pair. The question appears in whichever VS Code window you are using (the first
   * focused window claims it); if no window is focused, this window asks.
   */
  async _approve(info) {
    const id = this.shared.postApproval(info);
    const claimBy = Date.now() + 4000;
    const until = Date.now() + 175000;
    this._checkApprovals();
    try {
      while (Date.now() < until) {
        const a = this.shared.readAnswer(id);
        if (a) return !!a.allow;
        if (Date.now() > claimBy && this.shared.claim(id)) {
          const allow = await this._askApproval(info);
          this.shared.answer(id, allow);
          return allow;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    } finally {
      this.shared.clearApproval(id);
    }
  }

  _checkApprovals() {
    if (!vscode.window.state.focused) return;
    for (const p of this.shared.pendingApprovals()) {
      if (this._asking.has(p.id) || !this.shared.claim(p.id)) continue;
      this._asking.add(p.id);
      this._askApproval(p.info)
        .then((allow) => this.shared.answer(p.id, allow))
        .catch(() => this.shared.answer(p.id, false))
        .finally(() => this._asking.delete(p.id));
    }
  }

  async _askApproval(info) {
    const where = [info.platform, info.ip && `from ${info.ip}`].filter(Boolean).join(' · ');
    const choice = info.reset
      ? await vscode.window.showWarningMessage(
        `Let "${info.name}" set up Face ID or an authenticator app again?`,
        { modal: true, detail: `${where}\n\nThis paired device can't use its passkey or authenticator app anymore, for example because the app that kept the passkey was turned off. Only allow this if you asked for it on the device yourself just now; otherwise remove the device in the Pocket Pilot panel.` },
        'Allow',
      )
      : await vscode.window.showWarningMessage(
        `Allow "${info.name}" to control your agent sessions?`,
        { modal: true, detail: `${where}\n\nThe device will be able to read your sessions, chat with the agents and approve their tool calls. Only allow this if you just scanned the QR code (or opened the pairing link) yourself.` },
        'Allow',
      );
    this.logLine('info', `${info.reset ? 'Setup' : 'Pairing'} request from "${info.name}" (${where}): ${choice === 'Allow' ? 'allowed' : 'declined'}`);
    return choice === 'Allow';
  }

  // ------------------------------------------------------------------ devices

  async removeDevice(id) {
    if (!id) {
      const devices = this.store.list();
      if (!devices.length) return vscode.window.showInformationMessage('No devices are paired.');
      const pick = await vscode.window.showQuickPick(devices.map((d) => ({ label: d.name, description: d.platform, detail: `Paired ${new Date(d.createdAt).toLocaleString()}`, id: d.id })), { placeHolder: 'Remove which device?' });
      if (!pick) return;
      id = pick.id;
    }
    const d = this.store.get(id);
    if (!d) return;
    const ok = await vscode.window.showWarningMessage(`Remove "${d.name}"? It will be disconnected immediately and must be paired again.`, { modal: true }, 'Remove');
    if (ok !== 'Remove') return;
    this.store.remove(id);
    this.relay?.revokeDevice(id);
    this.logLine('info', `Removed device "${d.name}"`);
  }

  async removeAllDevices() {
    const n = this.store.list().length;
    if (!n) return;
    const ok = await vscode.window.showWarningMessage(`Remove all ${n} paired device(s)?`, { modal: true }, 'Remove all');
    if (ok !== 'Remove all') return;
    for (const d of this.store.list()) this.relay?.revokeDevice(d.id);
    this.store.clear();
  }

  async resetIdentity() {
    if (this.state === 'standby') throw new Error('Pocket Pilot runs in another VS Code window — reset it there (or move it to this window first).');
    const ok = await vscode.window.showWarningMessage('Reset the Pocket Pilot identity of this PC?', { modal: true, detail: 'All paired devices are removed and must scan a new QR code. Use this if you think a device or pairing code was compromised.' }, 'Reset');
    if (ok !== 'Reset') return;
    const wasRunning = this.state === 'running';
    await this.stop({ remember: false });
    this.store.clear();
    // This PC's file in the auto-reconnect gist belongs to the old identity: no device can use it.
    await this.rendezvous?.remove().catch(() => {});
    try {
      fs.rmSync(path.join(this.storageDir, 'rendezvous.json'), { force: true });
    } catch {
      /* ignore */
    }
    await identityLib.resetIdentity(this.ctx.secrets);
    this.identity = null;
    this.rendezvous = null;
    if (wasRunning) await this.start({ interactive: true });
    vscode.window.showInformationMessage('Pocket Pilot identity reset. Pair your devices again.');
  }

  // ------------------------------------------------------------------ GitHub auth (auto-reconnect gist only)

  async _githubToken(scopes, interactive, { pickAccount = false } = {}) {
    try {
      const opts = interactive ? { createIfNone: true, ...(pickAccount ? { clearSessionPreference: true } : {}) } : { silent: true };
      const s = await vscode.authentication.getSession('github', scopes, opts);
      return s ? s.accessToken : null;
    } catch (err) {
      if (interactive) this.logLine('warn', `GitHub sign-in (${scopes.join(' ')}) failed: ${err.message}`);
      return null;
    }
  }

  async enableRendezvous({ silent = false } = {}) {
    if (this.state === 'standby') {
      // Sign in here (VS Code shares the account with every window), then let the running window publish.
      const token = await this._githubToken(['gist'], true, { pickAccount: true });
      if (token) this.shared.request('enableRendezvous');
      return;
    }
    if (!this.rendezvous || this.state !== 'running') throw new Error('Start remote access first.');
    // Let the user pick (or add) the account: work accounts (Enterprise Managed Users) cannot create gists.
    const token = await this._githubToken(['gist'], !silent, { pickAccount: !silent });
    const ok = token && this.publicUrl ? await this.rendezvous.publish(this.publicUrl).catch(() => false) : !!token;
    if (!ok) vscode.window.showWarningMessage(`Auto-reconnect is not active: ${this.rendezvous.lastError || 'GitHub sign-in was cancelled.'}`, 'Try another account').then((p) => p && this.enableRendezvous());
    else vscode.window.showInformationMessage('Auto-reconnect is on. Paired devices get the gist details the next time they connect.');
    this.changed();
  }

  async _maybeAskRendezvous() {
    if (this.rendezvous.info() || this.ctx.globalState.get(STATE_RDV_ASKED, false)) return;
    await this.ctx.globalState.update(STATE_RDV_ASKED, true);
    const token = await this._githubToken(['gist'], false);
    if (token) return;
    const pick = await vscode.window.showInformationMessage(
      'Let your devices reconnect automatically after VS Code restarts? Pocket Pilot keeps the (changing) tunnel address in a secret GitHub gist, end-to-end encrypted so only your paired devices can read it.',
      'Enable (sign in to GitHub)',
      'Not now',
    );
    if (pick && pick.startsWith('Enable')) await this.enableRendezvous();
  }

  // ------------------------------------------------------------------ files

  _sessionDir(sessionUri) {
    const s = this.monitor.sessions.get(sessionUri);
    const dir = s?.workingDirectories?.[0];
    if (!dir) return null;
    try {
      return vscode.Uri.parse(dir).fsPath;
    } catch {
      return null;
    }
  }

  _isReadAllowed(uri) {
    let p;
    try {
      const u = vscode.Uri.parse(String(uri));
      if (u.scheme !== 'file') return false;
      p = u.fsPath;
    } catch {
      return false;
    }
    // Pictures and files pasted into a chat, so the phone can show them.
    if (isSessionAttachment(p, this.userData, this.monitor.sessions.keys())) return true;
    return this._sessionFolders().some((d) => isInFolder(p, d));
  }

  /** The session folders, as local paths. */
  _sessionFolders() {
    return this.monitor.workingDirectories().map((d) => {
      try {
        return vscode.Uri.parse(d).fsPath;
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  /** Whether a file was pasted into a chat (VS Code keeps those in its own data). */
  _isAttachment(uri) {
    try {
      const u = vscode.Uri.parse(String(uri));
      return u.scheme === 'file' && isSessionAttachment(u.fsPath, this.userData, this.monitor.sessions.keys());
    } catch {
      return false;
    }
  }

  /** Where files sent from a device for a session go: its folder's uploads folder (setting), made if needed. */
  _uploadFolder({ session }) {
    const base = this._sessionDir(session) || path.join(os.homedir(), 'Pocket Pilot');
    const rel = settings().uploadsFolder.replace(/^[\\/]+/, '');
    const folder = path.resolve(base, rel);
    if (!isInside(folder, base)) throw new Error('Invalid uploads folder setting');
    fs.mkdirSync(folder, { recursive: true });
    const top = path.join(base, rel.split(/[\\/]/)[0]);
    if (top.endsWith('.pocket-pilot') && !fs.existsSync(path.join(top, '.gitignore'))) fs.writeFileSync(path.join(top, '.gitignore'), '*\n');
    return folder;
  }

  /** Opens the app in this PC's browser with a one-time pairing link (you approve it like any device). */
  async openLocalPwa() {
    const pairing = this.state === 'standby' ? this.mirror?.view?.pairing : (this.pairing || (await this.newPairingCode(), this.pairing));
    if (!pairing?.link) throw new Error(this.state === 'stopped' ? 'Start remote access first.' : "The pairing code isn't ready yet. Try again in a moment.");
    // As a string, so the "#pair=…" part isn't re-encoded on the way to the browser.
    await vscode.env.openExternal(pairing.link);
  }

  // ------------------------------------------------------------------ notifications

  async _notify({ kind, session, chat }) {
    const s = settings();
    if ((kind === 'input' && !s.notifyInput) || (kind === 'done' && !s.notifyDone) || (kind === 'error' && !s.notifyErrors)) return;
    const winState = vscode.window.state;
    if (s.skipWhileActive && (winState.active ?? winState.focused)) return;
    // A fork of the session notifies on its own (its own key and tag), the main chat as the session.
    const named = this.monitor.forkOf(session.resource, chat);
    const key = `${kind}:${session.resource}${named ? `:${named.chat}` : ''}`;
    if (Date.now() - (this.lastNotified.get(key) || 0) < 15000) return;
    this.lastNotified.set(key, Date.now());
    const devices = this.store.list().filter((d) => d.push && !(this.relay && this.relay.isDeviceVisible(d.id)));
    if (!devices.length) return;
    const detail = kind === 'input' ? await this.monitor.describeInput(session.resource, chat) : kind === 'done' ? await this.monitor.describeDone(session.resource, chat) : { text: named ? 'This chat stopped with an error.' : 'The session stopped with an error.' };
    const fork = kind === 'input' ? this.monitor.forkOf(session.resource, detail.thread) : named;
    const icon = { input: '🔔', done: '✅', error: '⚠️' }[kind];
    const payload = {
      v: 1,
      kind,
      title: `${icon} ${session.title || 'Agent session'}`,
      body: fork ? `⑂ ${fork.title || 'Fork'}: ${detail.text}` : detail.text,
      session: session.resource,
      ...(fork ? { chat: fork.chat } : {}),
      hostId: this.identity.hostId,
      tag: `${this.identity.hostId}:${session.resource}${fork ? `:${fork.chat}` : ''}`,
      ts: Date.now(),
    };
    await this._pushTo(devices, payload, kind === 'input' ? { urgency: 'high', ttl: 3600 } : { urgency: 'normal', ttl: 900 });
  }

  async _pushTo(devices, payload, opts) {
    for (const d of devices) {
      const r = await push.sendPush(d.push, payload, { privateJwk: this.vapid.privateJwk, subject: PUSH_SUBJECT, topic: payload.tag || payload.kind, ...opts });
      if (r.ok) this.logLine('info', `Push "${payload.title}" -> ${d.name}`);
      else {
        this.logLine('warn', `Push to ${d.name} failed (${r.status}): ${r.error || ''}`);
        if (r.gone) this.store.update(d.id, { push: null });
      }
    }
  }

  async _sendTestPush(deviceId) {
    const d = this.store.get(deviceId);
    if (!d?.push) return;
    await this._pushTo([d], { v: 1, kind: 'test', title: '🚀 Pocket Pilot', body: `Notifications from ${this.identity.name} work.`, hostId: this.identity.hostId, tag: `${this.identity.hostId}:test`, ts: Date.now() }, { urgency: 'high', ttl: 300 });
  }

  // ------------------------------------------------------------------ view state

  /** What the panel shows: this window's own state, or the running window's (mirrored). */
  viewState() {
    if (this.state === 'standby' && this.mirror?.view) {
      return { ...this.mirror.view, state: 'running', mirror: { label: this.standby?.label || this.mirror.label || 'another window' }, update: this.update || null, release: this._releaseState() };
    }
    return { ...this._ownViewState(), update: this.update || null, release: this._releaseState() };
  }

  _ownViewState() {
    const s = settings();
    const online = new Map((this.relay ? this.relay.activeConnections() : []).map((c) => [c.deviceId, c]));
    return {
      state: this.state,
      // The version serving remote access: windows that mirror this one show it if theirs differs.
      hostVersion: this.ctx.extension.packageJSON.version,
      error: this.error,
      standby: this.standby ? { label: this.standby.label } : null,
      hostName: this.identity?.name,
      fingerprint: this.identity ? identityLib.fingerprintText(this.identity.fingerprint) : '',
      localUrl: this.relay ? `http://127.0.0.1:${this.relay.port}/` : null,
      tunnel: { mode: s.tunnelMode, state: this.tunnel?.state, url: this.publicUrl, reachable: this.tunnelReachable && this.tunnel?.state !== 'error', error: this.tunnel?.error },
      agentHost: { connected: !!this.monitor?.connected, found: !!this.endpoint(), counts: this.monitor ? this.monitor.counts() : null },
      rendezvous: { enabled: s.rendezvous, status: this.rendezvous?.status, error: this.rendezvous?.lastError },
      pairing: this.pairing ? { link: this.pairing.link, svg: this.pairing.svg, expiresAt: this.pairing.expiresAt } : null,
      // Pages open on devices (preview.js): each has a tunnel of its own until it's closed.
      previews: this.previews ? this.previews.list().map((p) => ({ key: p.key, address: p.address, lastUsed: p.lastUsed, devices: p.devices })) : [],
      devices: this.store.list().map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt,
        online: online.has(d.id),
        visible: !!online.get(d.id)?.visible,
        passkey: !!d.passkey,
        totp: !!d.totp,
        push: !!d.push,
      })),
      settings: { passkey: s.passkey, allowTotp: s.allowTotp, requireApproval: s.requireApproval, pwaUrl: s.pwaUrl, pwaFallback: !!this.pwaFallback },
    };
  }

  _updateStatusBar() {
    const sb = this.statusBar;
    if (!sb) return;
    const mirrored = this.state === 'standby' && this.mirror?.view;
    if (this.state === 'running' || mirrored) {
      const n = mirrored ? (this.mirror.view.devices || []).filter((d) => d.online).length : this.relay ? this.relay.activeConnections().length : 0;
      sb.text = `$(device-mobile) ${n || ''}`.trim();
      sb.tooltip = `Pocket Pilot: remote access on${mirrored ? ` (hosted by ${this.standby?.label || 'another window'})` : ''}${n ? ` · ${n} device(s) connected` : ''}`;
      sb.backgroundColor = undefined;
      sb.show();
    } else if (this.state === 'error') {
      sb.text = '$(device-mobile) $(warning)';
      sb.tooltip = `Pocket Pilot: ${this.error}`;
      sb.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      sb.show();
    } else {
      sb.hide();
    }
  }

  _showError(err) {
    this.logLine('error', err?.stack || String(err));
    vscode.window.showErrorMessage(`Pocket Pilot: ${err?.message || err}`, 'Show logs').then((p) => p && this.log.show());
  }

  // ------------------------------------------------------------------ updates

  /** This extension's entry in VS Code's extensions.json: how it was installed and which version is on disk. */
  _installedEntry() {
    const file = path.join(path.dirname(this.ctx.extensionPath), 'extensions.json');
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (this._entryCache?.mtime !== mtime) {
        const list = JSON.parse(fs.readFileSync(file, 'utf8'));
        const e = list.find((x) => x.identifier?.id?.toLowerCase() === EXTENSION_ID);
        this._entryCache = { mtime, source: e?.metadata?.source || 'unknown', version: e?.version || null };
      }
      return this._entryCache;
    } catch {
      return { source: 'unknown', version: null };
    }
  }

  /** How VS Code installed this extension: 'gallery' (Marketplace: VS Code updates it) or 'vsix'. */
  _installSource() {
    return this._installedEntry().source;
  }

  /** A newer version already installed (by Update, VS Code or another window) that runs after a restart. */
  _pendingVersion() {
    const current = this.ctx.extension.packageJSON.version;
    const pending = [this._installedEntry().version, this._justInstalled].filter((v) => v && cmpVersion(v, current) > 0);
    return pending.sort((a, b) => cmpVersion(b, a))[0] || null;
  }

  /** The version line and update banner of the panel. */
  _releaseState() {
    const pending = this._pendingVersion();
    const available = this.update && !(pending && cmpVersion(pending, this.update.version) >= 0) ? this.update.version : null;
    const check = this._updateCheck || {};
    return {
      current: this.ctx.extension.packageJSON.version,
      source: this._installSource(),
      available,
      pending,
      installing: this._installing || null,
      installError: this._installError || null,
      checking: check.status === 'checking',
      checkedAt: check.at || null,
      checkError: check.status === 'error' ? check.error : null,
    };
  }

  /** The latest release on GitHub: { version, notes, vsix }. */
  async _latestRelease() {
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pocket-pilot' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const rel = await res.json();
      const asset = (rel.assets || []).find((a) => a.name === 'pocket-pilot.vsix');
      return { version: String(rel.tag_name || '').replace(/^v/, ''), notes: rel.html_url, vsix: asset?.browser_download_url || null };
    } catch (err) {
      // Without a token GitHub's API answers 60 requests an hour per address, which a shared office
      // network can use up. The releases page redirects to the latest release without that limit.
      const res = await fetch(`https://github.com/${REPO}/releases/latest`, { redirect: 'manual', headers: { 'User-Agent': 'pocket-pilot' }, signal: AbortSignal.timeout(15000) }).catch(() => null);
      const tag = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/tag\/(v\d+\.\d+\.\d+)$/.exec(res?.headers.get('location') || '')?.[1];
      if (!tag) throw err;
      return { version: tag.slice(1), notes: `https://github.com/${REPO}/releases/tag/${tag}`, vsix: `https://github.com/${REPO}/releases/download/${tag}/pocket-pilot.vsix` };
    }
  }

  /**
   * VS Code pins VSIX installs and never updates them: look for new releases on GitHub instead.
   * `quiet`: a background check (a notification once per new version); `fromPanel`: the panel shows the result.
   */
  async checkForUpdate({ quiet = true, fromPanel = false } = {}) {
    if (this._installSource() === 'gallery' || this._updateCheck?.status === 'checking') return;
    const current = this.ctx.extension.packageJSON.version;
    const loud = !quiet && !fromPanel;
    this._updateCheck = { status: 'checking', at: this._updateCheck?.at || null };
    this.changed();
    let rel;
    try {
      rel = await this._latestRelease();
    } catch (err) {
      this._updateCheck = { status: 'error', at: Date.now(), error: err.message };
      this.changed();
      if (loud) vscode.window.showWarningMessage(`Pocket Pilot: could not check for updates (${err.message}).`);
      return;
    }
    this._updateCheck = { status: 'done', at: Date.now() };
    if (!rel.version || !rel.vsix || cmpVersion(rel.version, current) <= 0) {
      this.update = null;
      this.changed();
      if (loud) vscode.window.showInformationMessage(`Pocket Pilot ${current} is the latest version.`);
      return;
    }
    this.update = rel;
    this.changed();
    const pending = this._pendingVersion();
    if (fromPanel || (pending && cmpVersion(pending, rel.version) >= 0)) return;
    if (this.ctx.globalState.get(STATE_UPDATE_NOTIFIED) === rel.version && quiet) return;
    await this.ctx.globalState.update(STATE_UPDATE_NOTIFIED, rel.version);
    const pick = await vscode.window.showInformationMessage(`Pocket Pilot ${rel.version} is available (you have ${current}).`, 'Update', 'What\'s new');
    if (pick === 'Update') await this.installUpdate();
    else if (pick) vscode.env.openExternal(vscode.Uri.parse(rel.notes));
  }

  /** Downloads the latest release from GitHub and installs it; it runs after Restart extensions. */
  async installUpdate({ fromPanel = false } = {}) {
    if (this._installing) return;
    if (!this.update) {
      await this.checkForUpdate({ quiet: false, fromPanel });
      if (!this.update) return;
    }
    const { version, vsix } = this.update;
    if (!/^https:\/\/github\.com\//.test(vsix)) throw new Error('Unexpected download location');
    const dir = path.join(this.storageDir, 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `pocket-pilot-${version}.vsix`);
    const install = async () => {
      const res = await fetch(vsix, { headers: { 'User-Agent': 'pocket-pilot' }, redirect: 'follow', signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1000 || buf.length > 100 * 1024 * 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('The download is not a VSIX package');
      fs.writeFileSync(file, buf);
      vscodeOffersRestart = await this._installVsix(file);
    };
    let vscodeOffersRestart = false;
    this._installing = version;
    this._installError = null;
    this.changed();
    try {
      if (fromPanel) await install();
      else await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Updating Pocket Pilot to ${version}…` }, install);
      this._justInstalled = version;
      this.logLine('info', `Installed Pocket Pilot ${version}; it runs after the extensions restart`);
    } catch (err) {
      this._installError = err.message;
      this.logLine('warn', `Update to ${version} failed: ${err.message}`);
      throw err;
    } finally {
      this._installing = null;
      this.changed();
    }
    if (fromPanel || vscodeOffersRestart) return;
    const pick = await vscode.window.showInformationMessage(`Pocket Pilot ${version} is installed. Restart extensions to use it.`, 'Restart extensions');
    if (pick) await this.restartExtensions();
  }

  /**
   * Installs a VSIX the way VS Code's own "Install Extension VSIX" does: VS Code then offers Restart
   * Extensions, which starts the new version. Resolves to whether VS Code made that offer (older
   * versions install without it).
   */
  async _installVsix(file) {
    const uri = vscode.Uri.file(file);
    const known = await Promise.resolve(vscode.commands.getCommands?.(true)).catch(() => null);
    if (known?.includes(INSTALL_VSIX_COMMAND)) {
      await vscode.commands.executeCommand(INSTALL_VSIX_COMMAND, [uri]);
      return true;
    }
    await vscode.commands.executeCommand('workbench.extensions.installExtension', uri);
    return false;
  }

  /**
   * Starts an installed update. Restarting the extension host runs the version VS Code started with:
   * only VS Code's own Restart Extensions switches to an installed update. With one waiting, this opens
   * Pocket Pilot's page in the Extensions view, where VS Code shows that button.
   */
  async restartExtensions() {
    const pending = this._pendingVersion();
    if (!pending) return vscode.commands.executeCommand('workbench.action.restartExtensionHost');
    await vscode.commands.executeCommand('extension.open', EXTENSION_ID);
    vscode.window.showInformationMessage(`To start Pocket Pilot ${pending}, click Restart Extensions on its page. Your agent sessions keep running.`);
  }
}

let service;

async function activate(context) {
  service = new PocketPilotService(context);
  await service.init();
  return { service };
}

async function deactivate() {
  if (service) await service.dispose();
}

module.exports = { activate, deactivate, PocketPilotService };
