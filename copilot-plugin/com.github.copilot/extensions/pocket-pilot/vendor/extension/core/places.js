'use strict';
// Where a paired device may go when it browses this computer outside the session folders (Files: up
// from a session's folder, when that is allowed): wherever this account can read, except the places that
// hold apps' data and sign-ins, the system's own folders, the temp folders, Pocket Pilot's own data, and
// network shares. These look at the address alone (never the disk): the relay also checks where a path
// really leads (RelayServer._files), so a shortcut, a junction or another name for a folder can't get
// around them.
const fs = require('fs');
const os = require('os');
const path = require('path');

// In a home folder, and in every folder next to it (the other accounts'): its hidden files and folders
// (.ssh, .aws, .gitconfig, .copilot…), AppData, Library and snap (where Ubuntu's snap apps, like Firefox,
// keep their profiles) hold apps' data and sign-ins.
const APP_DATA = /^(appdata|library|snap)$/i;
// Right at the top of a Windows drive, besides the names starting with $ ($Recycle.Bin…). Windows.old keeps
// the previous Windows, with its home folders, for a while after an update.
const DRIVE_SYSTEM = new Set(['system volume information', 'recovery', 'config.msi', 'windows.old', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys']);

/** The system's own folders. */
function systemFolders(platform, env) {
  if (platform === 'win32') return [env.SystemRoot || env.windir || 'C:\\Windows', env.ProgramData || env.ALLUSERSPROFILE || 'C:\\ProgramData'];
  if (platform === 'darwin') return ['/System', '/Library', '/private', '/etc', '/var', '/tmp', '/cores', '/dev'];
  return ['/etc', '/proc', '/sys', '/dev', '/run', '/boot', '/root', '/var', '/tmp', '/snap', '/lost+found'];
}

class Places {
  /**
   * @param {object} [o]
   * @param {string} [o.home]  this account's home folder
   * @param {string[]} [o.own]  Pocket Pilot's own data ('own': never opened, whatever the way in)
   * @param {string[]} [o.appData]  more folders of apps' data (VS Code's), closed like AppData
   * @param {string} [o.tmp]  this account's temp folder
   * @param {string} [o.platform]
   * @param {object} [o.env]
   */
  constructor({ home = os.homedir(), own = [], appData = [], tmp = os.tmpdir(), platform = process.platform, env = process.env } = {}) {
    this.win = platform === 'win32';
    this.P = this.win ? path.win32 : path.posix;
    // Windows and a Mac don't mind the case of a name.
    this.caseless = this.win || platform === 'darwin';
    const real = (p) => {
      // Where it really is (a Windows short name like C:\Users\ABC~1, a link): counted under both names.
      if (platform !== process.platform) return [];
      try {
        return [fs.realpathSync.native(p)];
      } catch {
        return [];
      }
    };
    const both = (list) => list.filter(Boolean).flatMap((p) => [p, ...real(p)]).map((p) => this.P.resolve(p));
    const homes = [home, ...real(home)].map((h) => this.P.resolve(h));
    this.homes = [...new Set(homes)];
    this.accounts = [...new Set(homes.map((h) => this.P.dirname(h)))];
    this.system = systemFolders(platform, env).map((p) => this.P.resolve(p));
    // The temp folders: other apps' files, and sign-in tickets on Linux.
    this.temps = both([tmp]);
    this.own = both(own);
    this.appData = both(appData);
  }

  /** The parts of `p` under the folder `base` ([] for the folder itself), or null if it isn't in it. */
  _under(base, p) {
    const { P } = this;
    const rel = this.caseless ? P.relative(base.toLowerCase(), p.toLowerCase()) : P.relative(base, p);
    if (rel === '') return [];
    if (rel === '..' || rel.startsWith(`..${P.sep}`) || P.isAbsolute(rel)) return null;
    return rel.split(P.sep);
  }

  /**
   * Why `p` stays closed when browsing this computer ('network', 'system', 'app-data', 'own' for Pocket
   * Pilot's own data, or 'invalid'), or null when it may be opened.
   */
  closed(p) {
    return this.closedPlace(p)?.why ?? null;
  }

  /**
   * The closed place `p` is in: why (see closed) and its `top`, the folder where it starts (C:\Windows,
   * ~/.ssh, \\server\share); null when `p` may be opened.
   */
  closedPlace(p) {
    const { P } = this;
    if (typeof p !== 'string' || !p) return { why: 'invalid', top: String(p) };
    // \\server\share, and the device paths \\?\… and \\.\…: never looked at.
    if (this.win && /^[\\/]{2}/.test(p)) return { why: 'network', top: /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.exec(p)?.[0] || p };
    if (!P.isAbsolute(p)) return { why: 'invalid', top: p };
    const abs = P.resolve(p);
    const root = P.parse(abs).root;
    const rest = abs.slice(root.length);
    if (this.win) {
      // folder::$INDEX_ALLOCATION (a stream of a folder) is another name for that folder.
      if (rest.includes(':')) return { why: 'invalid', top: abs };
      const top = rest.split(P.sep)[0];
      if (top.startsWith('$') || DRIVE_SYSTEM.has(top.toLowerCase())) return { why: 'system', top: root + top };
    }
    const within = (list, why) => {
      const top = list.find((s) => this._under(s, abs));
      return top ? { why, top } : null;
    };
    const found = within(this.own, 'own') || within(this.appData, 'app-data') || within(this.temps, 'system');
    if (found) return found;
    for (const a of this.accounts) {
      const parts = this._under(a, abs);
      if (parts && parts.length >= 2 && (parts[1].startsWith('.') || APP_DATA.test(parts[1]))) {
        // In the case `p` has it (~/AppData, not ~/appdata): a Mac minds no case, but a path compare may.
        const segments = (x) => x.slice(P.parse(x).root.length).split(P.sep).filter(Boolean);
        return { why: 'app-data', top: P.join(root, ...segments(abs).slice(0, segments(a).length + 2)) };
      }
    }
    // This account's home folder is never a system folder, even inside one (/var/home on Fedora Silverblue).
    if (this.homes.some((h) => this._under(h, abs))) return null;
    return within(this.system, 'system');
  }
}

module.exports = { Places };
