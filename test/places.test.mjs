import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Places } = require('../extension/core/places.js');

const check = (places, open, closed) => {
  for (const p of open) assert.equal(places.closed(p), null, p);
  for (const [p, why] of Object.entries(closed)) assert.equal(places.closed(p), why, p);
};

test('places: on Windows, apps\' data and sign-ins, the system, the temp folder, own data and network shares stay closed; the rest opens', () => {
  const win = new Places({
    platform: 'win32', home: 'C:\\Users\\me', tmp: 'C:\\Users\\me\\AppData\\Local\\Temp',
    env: { SystemRoot: 'C:\\WINDOWS', ProgramData: 'C:\\ProgramData' }, own: ['D:\\vscode\\data\\pocket-pilot'], appData: ['D:\\vscode\\data'],
  });
  check(win, [
    'C:\\', 'C:\\Users', 'C:\\Users\\me', 'C:\\Users\\me\\Downloads\\film.mp4', 'C:\\Users\\Public\\Documents',
    'C:\\Users\\me\\code\\web\\.env', 'C:\\Users\\me\\code\\Library\\x.js', 'C:\\Program Files\\App', 'C:\\Temp\\out.png', 'D:\\Projects\\x',
  ], {
    'C:\\Users\\me\\.ssh\\id_ed25519': 'app-data',
    'C:\\Users\\me\\.gitconfig': 'app-data',
    'C:\\Users\\me\\.copilot\\session-state': 'app-data',
    'C:\\Users\\me\\AppData': 'app-data',
    'c:\\users\\ME\\appdata\\Roaming\\Code': 'app-data',
    'C:\\Users\\other\\AppData\\Local\\x.db': 'app-data',
    'C:\\Users\\ME~1\\AppData\\Roaming': 'app-data',
    'C:\\Users\\me\\AppData\\Local\\Temp\\x.png': 'system',
    'C:\\Windows\\System32\\config\\SAM': 'system',
    'C:\\ProgramData\\ssh': 'system',
    'C:\\$Recycle.Bin\\S-1-5-21\\old.txt': 'system',
    'D:\\System Volume Information': 'system',
    'C:\\Windows.old\\Users\\me\\.ssh\\id_ed25519': 'system',
    'C:\\pagefile.sys': 'system',
    'D:\\vscode\\data\\User\\settings.json': 'app-data',
    'D:\\vscode\\data\\pocket-pilot\\devices.json': 'own',
    '\\\\server\\share\\x.txt': 'network',
    '//server/share/x.txt': 'network',
    '\\\\?\\C:\\Users\\me\\.ssh': 'network',
    'C:\\Users\\me\\AppData::$INDEX_ALLOCATION\\Local': 'invalid',
    'C:\\Users\\me\\Documents\\x.txt:hidden': 'invalid',
    'C:relative': 'invalid',
    '': 'invalid',
  });
  // Where each closed place starts, as the path has it.
  assert.deepEqual(win.closedPlace('c:\\users\\ME\\appdata\\Roaming\\Code'), { why: 'app-data', top: 'c:\\users\\ME\\appdata' });
  assert.deepEqual(win.closedPlace('C:\\Windows\\System32\\x'), { why: 'system', top: 'C:\\WINDOWS' });
  assert.deepEqual(win.closedPlace('D:\\$Recycle.Bin\\x'), { why: 'system', top: 'D:\\$Recycle.Bin' });
  assert.deepEqual(win.closedPlace('\\\\server\\share\\team\\x'), { why: 'network', top: '\\\\server\\share' });
  assert.equal(win.closedPlace('C:\\Users\\me\\Downloads'), null);
});

test('places: on a Mac and on Linux, the same, with their own system folders (and a Mac minds no case)', () => {
  const mac = new Places({ platform: 'darwin', home: '/Users/me', tmp: '/var/folders/xy/T', env: {} });
  check(mac, ['/', '/Users/me', '/Users/me/Movies/film.mov', '/Users/Shared/x', '/Volumes/USB/photos', '/Applications/App.app'], {
    '/Users/me/Library/Keychains/login.keychain-db': 'app-data',
    '/users/ME/library/Cookies': 'app-data',
    '/Users/me/.zsh_history': 'app-data',
    '/Users/other/.aws/credentials': 'app-data',
    '/Library/Keychains/System.keychain': 'system',
    '/private/etc/master.passwd': 'system',
    '/etc/hosts': 'system',
    '/tmp/x': 'system',
    '/System/Library': 'system',
  });
  assert.deepEqual(mac.closedPlace('/users/ME/library/Cookies'), { why: 'app-data', top: '/users/ME/library' });
  const linux = new Places({ platform: 'linux', home: '/home/me', tmp: '/tmp', env: {} });
  check(linux, ['/', '/home', '/home/me', '/home/me/Downloads/x.mp4', '/home/me/code/.env', '/mnt/usb/x', '/opt/app', '/srv/www'], {
    '/home/me/.ssh/id_rsa': 'app-data',
    '/home/me/.config/gh/hosts.yml': 'app-data',
    '/home/me/snap/firefox/common/.mozilla/firefox/x.default/logins.json': 'app-data',
    '/home/other/.aws/credentials': 'app-data',
    '/etc/shadow': 'system',
    '/proc/self/environ': 'system',
    '/tmp/krb5cc_1000': 'system',
    '/var/lib/x': 'system',
    '/root': 'system',
  });
  assert.equal(linux.closed('/home/me/LIBRARY/x'), 'app-data', 'Library, in any case');
  assert.equal(linux.closed('/HOME/me/.ssh'), null, 'but on Linux /HOME is another folder');
  // Fedora Silverblue keeps home folders in /var: the home folder opens, the rest of /var doesn't.
  const silverblue = new Places({ platform: 'linux', home: '/var/home/me', tmp: '/tmp', env: {} });
  check(silverblue, ['/var/home/me', '/var/home/me/Documents/report.pdf'], {
    '/var/home/me/.ssh/id_rsa': 'app-data',
    '/var/home/other/Documents': 'system',
    '/var/lib/x': 'system',
  });
});
