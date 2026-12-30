# Changelog

## 0.14.0

- **Save to iPhone works for large files.** With a 326 MB video, tapping it did nothing. iOS reads a shared file into the app's memory first, about three times over (978 MB for a video of that size, measured in Apple's iPhone simulator), and gives up on a large one. It then reports the same kind of error as when you close the share sheet, so the app took it for that and said nothing. Now:
  - A file over 100 MB opens on iOS's own page for files: tap **Open in…**, then **Save Video**. iOS copies the file from where the app keeps it, with no extra memory (measured too). ✕ (**Done** on iOS 18) brings you back to Pocket Pilot as you left it.
  - If the share sheet can't take a smaller file, the app says so, and the next tap goes that other way.
  - While iOS gets a file ready, the button shows it, and an impatient second tap doesn't count as a second try.
- **Save with Safari, for files of any size.** Before, files over 1 GB couldn't be saved at all. Now they have **Save with Safari** (or the browser you use): Safari opens a page that downloads the file from your computer and says what to tap next. Files over 100 MB on an iPhone offer it too, as a second way. If the connection drops, Safari goes on where it stopped. This needs the 0.14.0 extension or Copilot app plugin on your computer; an older one says so.
- **A file that was made again after it was listed opens.** Before, the app downloaded it to the end, took it for an old version, and showed **Download** again; a changed picture or text file loaded over and over. **Save** also never uses a file the app has let go of to make room: a file whose page is open is kept.
- **Security:**
  - The link for Safari is made only for a file the device may read, and only over its encrypted connection. It opens that one file, with a 256-bit key. The computer checks again at each use, also where the path really leads. The link ends 20 minutes after it was made if nobody used it, an hour after its last use, a day after it was made at the latest, and at once when you remove the device or Pocket Pilot restarts (a download that is running then starts over with a new link).
  - Unlike the chat, that download isn't end-to-end encrypted: Cloudflare carries it like any https download, and never keeps it. Saving from the app stays end-to-end encrypted.
  - Nothing sent this way opens as a page: every file is a download, and an HTML file is just a file.
- Tested:
  - In Apple's iPhone simulator (iOS 26.5 and 18.6), with Pocket Pilot on the Home Screen and a real relay: a 326 MB video saved from the app to Photos, all 326,000,000 bytes of it, and the app back as it was and connected again; a 1.3 GB video with a Swedish name through Safari; a download cut off at 100 MB, which Safari went on with, identical to the original.
  - Links that iOS opens in an app's own browser download nothing there (a blank page), so *Save with Safari* opens Safari itself.
  - In WebKit and Edge at iPhone size, against a real relay: a small file to the share sheet; cancelled; slow, with a second tap; refused by iOS, then the other way; a large file, byte for byte; the private link, a new one after a reconnect, its page, and one over 1 GB.
  - Unit tests: the whole file and parts of it, only of the same version; links that end; a removed device's running download; a file that changes while it's sent (cut off, never half old and half new); a path that leads elsewhere by now; the setting turned off meanwhile; a browser that leaves early; the relay stopping during a download; what iOS says for a cancelled and for a failed share; a file made again after it was listed.
  - Through a real Cloudflare tunnel: 120 MB byte for byte, with its length and its full name, going on in the middle, never from Cloudflare's cache.

## 0.13.1

- **Forking a long conversation no longer looks stuck.** VS Code first copies the whole conversation into the new chat. That took about half a minute for a session that keeps 425 MB on disk, and several seconds even for a small one while VS Code is busy. The phone waited for VS Code's answer, which can come much later, so it kept showing *Forking the conversation…* although the fork was already there. Now:
  - the fork opens as soon as VS Code lists it;
  - while it's made, it shows as a **Forking… 0:12** tab above the chat and under its session in the list. The sheet closes at once and the chat box isn't blocked, so you can keep working;
  - when it's ready, it opens by itself, unless you're using the chat box (something written, files, an edit of a waiting message, the microphone) or have something open: then a message says it's in the tabs, and nothing you were doing is lost. If you left the session, a message says the fork is ready;
  - if it isn't made, a message says why, and what you wrote for it is kept: **⋯ → Fork conversation** has it. A fork that hasn't appeared after 5 minutes says so: your computer may still be making it.
- **The fork's first message is written like any message.** It's the chat's own input: it grows with the text and goes full screen, takes photos and files and dictation, and picks the model and its options the new chat starts with. For a fork without a message, the model is set when the fork opens, unless it was used in VS Code meanwhile. What you write stays when you close the sheet.
- Tested:
  - Live on this computer's VS Code 1.151, while it was busy: the fork was in the session 7.5 seconds after the request, and the app had it at once. Then it was archived and deleted, with the copy of the session's data VS Code had made for it.
  - Unit tests: a fork VS Code answers late (it's there within a second anyway) or not at all; one fork of a session at a time; what was written is kept when a fork fails and cleared when it's made; the model picked for a fork without a message, and not forced on a fork already used in VS Code.
  - On an iPhone (WebKit), in Edge at iPhone size and on a desktop: the sheet's input (grows with the text, full screen, a file, the model and its options); Fork and send with a file; the Forking tab, and the fork opening by itself; `/fork` emptying the chat box at once; text or a file in the chat box meanwhile (the fork waits in its tab, and nothing is lost); a fork that isn't made (a message says so, no sheet comes up by itself, and the sheet has what you wrote); a model of its own; leaving the session while a fork is made.

## 0.13.0

- **Fork a conversation from your phone, and do two things at once.** VS Code 1.151 can fork a session's conversation into a new chat of the same session that knows everything said so far. Now you can do it from your phone too, also while the agent is busy:
  - Tap **⋯ → Fork conversation**, or type `/fork` in the chat box. Add what the new chat should do (in the sheet, or `/fork write the docs`) and it starts on it right away, with the chat's model and the files you attached.
  - The fork starts from the last finished answer: what the agent is doing right now isn't part of it. Both chats then work at the same time, in the same folder on your computer. Give them different tasks: two chats that change the same files can get in each other's way.
  - **Tabs at the top of the chat** show the session's chats, **Main chat** and its forks, each with what it's doing. **+** forks again. Switching tabs doesn't fill up Back: Back still leaves the session.
  - **The session list shows each fork under its session**, with its own status and unread dot. A tap opens it.
  - **A banner tells you when another chat of the session needs you**, with **Open**.
  - Each chat keeps its own draft. **⋯ → Archive this fork** puts a fork away, in VS Code too.
  - VS Code names a fork *Forked: …*, then gives it a title of its own a moment later.
  - The app offers forking only where your computer's agent can fork (VS Code 1.151 and later). The GitHub Copilot app's chats can't be forked from the phone yet.
- **Notifications say which chat.** A fork that finishes or needs you notifies on its own (*⑂ Fix the tests: …*), also while the main chat still works, and so does the main chat finishing while a fork works. A tap opens that chat. A session shows as working while any of its chats works, even when the host reports an old sub-agent's error.
- **A fork's requests stay in the fork.** Before, every other chat of a session counted as a sub-agent of the main one, so a fork's approvals and questions would have shown at the end of the main chat. Now each chat shows its own requests and its sub-agents'. A side question belongs to the chat it was asked in.
- **Security:**
  - A chat started from a device can't have folders, a workspace or an agent of its own; the app never asks for one. Before, a device could ask VS Code for a chat that works in a folder of its choice.
  - The first message sent with a new chat carries only the device's own notes and pictures, like any message from a device.
  - A new session from a device can't carry metadata, which can bring another conversation into it.
- Tested:
  - Live on this computer's VS Code 1.151 (protocol 1.1.0), with the app's own code, on a small idle session:
    - the fork was in the session about a second after the request, with the conversation (new turn ids, the same times), as a tab and under its session;
    - VS Code gave it a title of its own a second later;
    - archiving it took it out of the tabs and the list;
    - then it was deleted, with the copy of the session's data VS Code had made for it.
  - Unit tests:
    - which chat a sub-agent or a side question belongs to, also in sessions from before forks and with parents that point at each other;
    - the address of a new chat, in both shapes VS Code uses;
    - each chat's own requests, and another chat that waits;
    - a session that works while its fork does;
    - the request VS Code gets for a fork and for a fork with a first message; a refused fork; one that never appears;
    - sending to the chat that's shown; a fork removed on the computer;
    - notifications for the fork or the main chat, once each, and as before for a session with one chat; a session the host reports as failed (an old sub-agent) tells once, for the fork, when its fork finishes or fails, whichever view of the session comes first;
    - the relay refusing a chat with folders, a workspace or an agent of its own, and a session with metadata, and keeping only a first message's own attachments;
    - the demo's fork.
  - On an iPhone (WebKit), in Edge at iPhone size and on a desktop: the fork under its session; opening it (tabs, its own history); tabs that don't fill up Back; Fork conversation with a first message; `/fork`; another chat that needs you; Archive this fork; leaving while a fork is made (you stay where you went, and the app says where the fork is); nothing wider than the screen.

## 0.12.0

- **Go up from a session's folder to the rest of your computer.** In **Files → Folders**, the path now starts at the top of the drive (`C: › Users › you › Downloads › Repositories`), and the folder with the arrow next to it goes up a folder. Tap any folder in the path to jump there. Agents often save things outside the session's folder, in your Downloads or another project, and those now open like the session's folder: browse them, see a picture or a video, download and save. **Back to …** takes you back to the session's folder.
  - **Some places stay closed, whatever the way in:**
    - the folders that hold your apps' data and sign-ins: `.ssh`, `.aws`, `.copilot` and every other hidden file and folder right in a home folder, plus `AppData`, `Library` and `snap`, in your home folder and in other accounts';
    - the system's own folders and the temp folders: `Windows`, `ProgramData`, `Windows.old`, `$Recycle.Bin`, `/System`, `/etc`, `/tmp`…;
    - Pocket Pilot's and VS Code's own data;
    - network shares, which your computer never even looks at.

    They show with a lock, and a tap says why. A file in one of them still opens if the agent links to it in the chat, except Pocket Pilot's own data, which never opens. A link to one of these folders opens its list, not what's in it: **Recent** shows nothing from it either. Before, Recent listed the names of the files in it.
  - **A session's folder doesn't open them either.** Before, a session whose folder was your home folder opened everything in it, `.ssh` and `AppData` included. Now those stay closed there too. A session's folder inside one of them (a chat's own folder in `.copilot`) still opens, also while another session runs in your home folder.
  - **The same rules for the requests the agent host answers.** These are the pictures and files the chat shows from your computer, and the folder browser in **New session**. Both keep out of the closed places, and the folder browser no longer lists them. Pictures pasted into a chat still show. A new session from your phone can't start in a closed place, and the phone can't add a folder to a session. The computer passes on only addresses it has checked, and refuses ones written to be read differently, like an encoded `/`. A request the app never makes (`resourceResolve`) is now refused. In the Copilot app plugin, a message from the phone attaches only files the phone actually sent. Before, the note that says where such a file was saved could name any file on the computer, which then opened on the phone. A message from the phone now carries only its own notes and pictures: an attachment that names a file or a network share on the computer is dropped.
  - **Checked on your computer, for every request, also where a path really leads.** A shortcut or junction into a closed folder, Windows' short names (`C:\Users\ABC~1`) and other names for a folder lead nowhere they shouldn't. **Recent** never looks inside the closed places either.
  - Windows' old names in a home folder (`My Documents`, `Application Data`, `Start Menu`…) can't be listed (Windows refuses), so Files leaves them out, as Explorer does.
  - **On by default, and you can turn it off.** Your phone could already ask the agent to read any file. Browsing just makes it easier. To keep your devices to the session folders (and what agents link to), set **Pocket Pilot › Files: Browse** (`pocketPilot.files.browse`) to `sessions` in VS Code. In the Copilot app plugin, set `"files": "sessions"` under `settings` in `~/.pocket-pilot/copilot/state.json`. Up then says it's turned off.
- **Security: a folder you open can no longer change Pocket Pilot's security settings.** These settings now come only from your user settings:
  - the app address (`pwaUrl`) and the extra origins;
  - the tunnel, its address, the port and the path to `cloudflared`;
  - the passkey and approval settings;
  - auto-start, auto-reconnect and Files: Browse.

  Before, a repo's `.vscode/settings.json` could set them, even in Restricted Mode. A repo could point the pairing QR code at another app, or have Pocket Pilot start a program of its choice as `cloudflared`. VS Code now ignores them in workspace settings, and Settings Sync no longer copies them between computers. The notification settings and the uploads folder can still be set per folder.
- Tested:
  - Through the encrypted channel:
    - going up opens the folders above a session's folder, its neighbours and their files;
    - apps' data, sign-ins (another account's too), the temp folder and Pocket Pilot's own data stay closed, also through junctions that lead into them;
    - asking for a file that isn't there, behind such a junction, doesn't tell whether it exists;
    - through another name for an open folder (a junction to the home folder), its listing still locks what's closed, and Recent stays out of the closed places;
    - a file the agent links to through such a junction still opens;
    - a link to an app-data folder lists it, but nothing in it opens and Recent shows nothing from it;
    - Pocket Pilot's own data stays closed, even when the agent links to it;
    - a session in the home folder opens it, but not its `.ssh` or `AppData`, and a chat's folder in `.copilot` still opens next to it;
    - the agent host's file requests keep to the same rules: a closed file isn't read, even through a junction or with an encoded `/`; the New session folder browser leaves out `AppData` and `.ssh`; a picture pasted into a chat still shows;
    - a new session from the phone can't start in `.ssh` (also not through a junction), and a folder a device tries to add to a session isn't added;
    - in the Copilot app plugin, a message's note attaches a file the phone sent, but not a file it merely names; and a message keeps its notes and pictures but drops an attachment that names a file or a network share;
    - a session's own folder inside one of them still opens;
    - Recent skips them;
    - a network share is never looked at;
    - turning it off takes effect right away.
  - The rules, for Windows, a Mac and Linux, including `Windows.old`, Ubuntu's `~/snap` and home folders in `/var/home` (Fedora Silverblue).
  - On this PC, read-only: in the home folder, only `AppData` shows locked, and `.ssh`, `.copilot`, the temp folder (also by its short name), VS Code's settings and `Application Data` are refused. At `C:\`, `Windows`, `ProgramData`, `Recovery` and `System Volume Information` show locked.
  - On Windows: a drive by itself (`C:`) is its top folder, `Windows` shows locked, and a link that can't be listed (like `My Documents`) is left out.
  - On a simulated iPhone and in Edge (the demo): the whole path, Up, a locked `AppData` that says why, a picture in Downloads, the top of the drive without Up, and Back. With an older computer or browsing turned off, the path starts at the session's folder and Up there says why.
- **Updating:** going up needs the new version on your computer. In VS Code, click **Update** in the Pocket Pilot panel, then **Restart Extensions** where VS Code asks. In the GitHub Copilot app, update the plugin on the Plugins page. The phone app updates itself; with an older computer, Up says to update it.

## 0.11.0

- **Send any file from your phone: songs, voice memos, videos and more.** The paper clip in the chat box (and **Add photos or files** in New session) used to offer only pictures, PDFs and a few text formats, so on an iPhone an MP3 or a video was greyed out. Now you can pick any file: from **Photo Library** (photos and videos), **Take Photo or Video**, or **Choose Files** (everything in the Files app).
  - **Up to 2 GB, in pieces.** Before, a file went in one go and could be at most 20 MB, too small for most videos. Now a file goes in pieces, and the chat box shows how far each file got (`42%`). Several files go one after the other. Send waits until every file is there (Enter on a computer too).
  - **Goes on after a dropped connection.** If the connection drops (or you switch apps and iOS pauses Pocket Pilot), the file waits for the connection and goes on where it stopped. A computer that restarted meanwhile gets it from the start. In New session the sheet stays open meanwhile, with your message and its files, and the session opens once they're there.
  - **✕ stops a file** on its way, and your computer removes what arrived of it. So does leaving the chat, and removing the device on your computer. In New session, **Stop** stops the files and opens the new session with your message in its chat box.
  - The file is saved in the session's folder (`.pocket-pilot/uploads`), as before. While it arrives it's a hidden `.part` file, and it gets its name only once all of it is there. If Pocket Pilot ends in the middle (the GitHub Copilot app closed the chat that runs it, say), what arrived is removed then, or the next time a file goes to that folder. The agent gets its path, so it can play, cut or convert it with its tools. Names in any language stay as they are (`Låt för kören.mp3`). Before, letters like å became `_`. Two files with the same name never overwrite each other, even when they arrive at the same moment.
  - In the GitHub Copilot app, the agent also gets the file as an attachment. The app reads pictures and documents, and gives the agent only the path of audio, video and other binary files.
  - With an older Pocket Pilot on your computer, files still go whole, up to 20 MB. A larger file says to update Pocket Pilot on your computer.
- Tested:
  - Live through Cloudflare: 12 MB arrived byte for byte in 3 seconds, with the connection cut at 4 MB and the file going on after the reconnect.
  - Through the encrypted channel: an MP3 cut off mid-file arrived byte for byte, a stopped file and the files of a removed device left nothing behind, and an older app's whole file still arrives.
  - On a simulated iPhone and in Edge: both pickers take any file, an MP3 and an MP4 show their progress one after the other, ✕ stops a file, and an older computer's limit is explained. In New session, a dropped connection keeps the sheet and its progress, and Stop opens the session with the message. On a computer, Enter waits for a file on its way.
- **Updating:** sending files larger than 20 MB needs the new version on your computer. In VS Code, click **Update** in the Pocket Pilot panel, then **Restart Extensions** where VS Code asks. In the GitHub Copilot app, update the plugin on the Plugins page. The phone app updates itself, and picking any file works with every version.

## 0.10.0

- **The pages your sessions run open on your phone.** When an agent starts a page on your computer and links to it in the chat (a dev server at `http://localhost:5173`, a review page at `http://127.0.0.1:5182`), tap the link. Your computer opens a private link to the page, which takes a few seconds the first time. Then tap **Open page**: the page opens in your browser and works as it does on your computer, with its own requests, uploads and live reload.
  - **Only for you.** Each page gets its own Cloudflare quick tunnel address, and nothing gets through without a key that your phone receives end-to-end encrypted. A key opens the page once, in the browser you tap it in, and the app gets a new one after every tap. Other websites can link to the page but can't use it from their own pages.
  - **Not end-to-end encrypted like your chats.** Cloudflare carries the page like any https website. The app says so the first time.
  - **Only what an agent links to.** Pocket Pilot opens only the pages an agent mentions in a chat (not what you type), and never Pocket Pilot itself, the agent host or a debugger.
  - A page closes after 30 minutes without use. Keeping its link ready in the app doesn't count as use, and a page that was closed isn't opened again until you tap its link. The Pocket Pilot panel in VS Code lists the open pages, with ✕ to close one. At most 4 are open at a time.
  - Removing a device ends its access to pages at once, including connections it has open (a live-reload or terminal socket).
  - It needs the quick tunnel (the default). A page that calls another address on your computer (an API on another port) can't reach it from your phone.
- **Fixed: tunnels left running.** When `cloudflared` didn't answer in time, often right after the computer woke up, Pocket Pilot opened a new tunnel but left the old one running. On one computer, 26 had built up over two weeks, using 1.1 GB of memory together. Now the old one is ended first. The ones already running end when you restart your computer.
- Tested:
  - Live through Cloudflare on a simulated iPhone: a page opened 7 to 11 seconds after the tap. Its own requests and its WebSocket worked, and it stayed open after a reload. A real review page loaded completely, with its 74 photos and videos. Without the key nothing got through, and a post from another site was refused. Tapping the link again kept the same tunnel. When a page's `cloudflared` ended, the page closed and no new one started. Every tunnel stopped when the pages closed.
  - On a simulated iPhone and in Edge: the sheet, the first-time explanation, a new key after each tap, **Open it again** for a page closed meanwhile, and the reasons shown when a page can't open.
- **Updating:** pages need the new version on your computer. In VS Code, click **Update** in the Pocket Pilot panel, then **Restart Extensions** where VS Code asks. In the GitHub Copilot app, update the plugin on the Plugins page. The phone app updates itself.

## 0.9.1

- **When VS Code's agent runs out of memory, the phone no longer makes it worse.** VS Code runs every agent session in one background process, its agent host, and sends a conversation all at once when it's opened. A very long conversation (hundreds of megabytes, mostly screenshots) can make it run out of memory and stop. VS Code then starts it again, and after 5 crashes in a row it gives up. On one computer it crashed 11 times in just over an hour, on VS Code 1.145.2 and 1.145.3 alike.
  - A conversation that was opening when the agent host stopped isn't opened again by itself: its chat says why, with **Try again**. Before, the phone asked for it again after every reconnect and could stop the agent host again each time.
  - When VS Code has given up, the banner says the agent host isn't running (not "Computer offline") and offers **Restart**. Your computer then runs VS Code's *Developer: Restart Local Agent Host* and connects the phone once it's up. It only does this when the agent host isn't running.
  - While the agent host isn't running, the phone asks again less and less often (up to every 30 seconds), not every 2 seconds.
  - A dropped connection no longer shows "Could not open chat: transport closed" or "Could not load sessions: client shut down". What was open opens again when the connection is back.
  - Notifications don't load a whole conversation to show its last sentence when VS Code keeps more than 100 MB for that session. They say "Finished." instead.
  - The Pocket Pilot log notes which conversations were opening when the agent host stopped.
- **Updating:** the phone app updates itself, and with it come Try again, the slower retries and the end of those errors. **Restart** and the lighter notifications need the new extension: click **Update** in the Pocket Pilot panel, then **Restart Extensions** where VS Code asks.

## 0.9.0

- **Links in the chat open in the app.** Tap a file or folder the agent links to:
  - A file opens on its page: pictures and text show right away, and anything can be downloaded and saved to your phone.
  - A folder opens with what's inside it. Tap a picture, then tap it again to see it full screen and swipe through the folder's other pictures.
  - Links written as `C:/…`, `C:\…`, `file:///…`, or relative to the session's folder (`docs/notes.md`) all work, and so do reference-style links (`[1]: C:/…`). Before, only `file:` links could be tapped, and only inside the session's folder. A local picture the agent embeds (`![shot](C:/…)`) becomes a link to it; the same text inside code stays as written.
- **Also outside the session's folder, but only what the agent linked.** A link opens even outside the session's folder, as long as the agent linked it in a chat your phone was shown. The computer notes those links as the chat passes through it, and remembers them across restarts. Everything else outside your session folders stays closed.
  - A link never opens your home folder or a whole drive. A link to a folder that holds your apps' data and sign-ins (`.ssh`, `AppData`, `Library`, …) shows its list but doesn't open what's inside; a link to one file in there does open it.
  - These are checked where a link really leads: a shortcut in a linked folder can't lead anywhere else, and another name for your home folder (a junction, or a Windows short name like `C:\Users\ABC~1`) is still your home folder.
  - Network shares (`\\server\share`) never open through a link, and the computer doesn't contact them to check.
  - Only what the agent wrote counts. Not what your phone or VS Code sends, and not what VS Code shows back from your own messages: it answers `/rename <title>` and runs `!<command>` itself, so nothing in a `!` turn counts, nor a link copied from your message. The phone ends tool calls only as plain-text failures (when it skips a sign-in).
- **Folders list files by name.** Screenshots numbered 1–5 come in that order. Recent still shows the newest first.
- A link that opens nothing here (an e-mail address, a heading) no longer looks like one.
- Tested:
  - Live against VS Code 1.145: the *CAIP SE Manager App* chat loaded as on a phone, and its link to `caip-se-manager-1.17.0-highlights` in Downloads opened with its 5 screenshots. One downloaded byte for byte. A file next to the folder that was never linked, and the home folder, stayed closed.
  - On a simulated iPhone and in Edge: folder and file links (also with backslashes), a picture full screen and the next one swiped to, relative and reference-style links, web links in a new tab, and the reason shown for a link that can't open.
- **Updating:** links outside the session's folder need the new version on your computer. In VS Code, click **Update** in the Pocket Pilot panel, then **Restart Extensions** where VS Code asks. In the GitHub Copilot app, update the plugin on the Plugins page. The phone app updates itself.

## 0.8.1

- **Restart extensions starts the new version.** In the VS Code panel, Restart extensions restarted the extensions but kept running the version you had, so the panel offered it again after every restart. VS Code switches to an installed update only with its own Restart Extensions; a plain restart of the extension host starts the version it started with.
  - **Update** now installs the way VS Code's "Install Extension VSIX" does. VS Code then shows *Please restart extensions to enable it* with a **Restart Extensions** button, and one click starts the new version.
  - With an update already installed, the panel's **Restart extensions…** opens Pocket Pilot's page in the Extensions view, where VS Code shows that button.
- **Updating:** in VS Code, open the Extensions view and click **Restart Extensions** on Pocket Pilot (the panel's button in the version you run can't start it). Your agent sessions keep running.

## 0.8.0

- **Your session's files on your phone.** In a chat, tap **⋯** and then **Files**:
  - **Recent** lists the newest files anywhere in the session's folder, so a video the agent just rendered comes first.
  - **Folders** goes folder by folder: folders first, then files, newest first.
  - Tap a file to see it. Pictures and text open by themselves. A video, or anything else, downloads when you tap **Download**, with its progress, and then plays.
  - **Save to iPhone** opens the share sheet: *Save Video* or *Save Image* puts it in Photos, and *Save to Files* keeps anything. On a computer, **Save** downloads it.
- A file the agent links to in the chat opens the same way, so you can save it too.
- Downloads come in pieces, a few at a time, so the chat keeps flowing in between. iOS drops the connection when the app goes to the background; the download goes on where it stopped once the app is back. A file that changes on your computer while it downloads starts over. Files up to 1 GB.
- Only the files in your session folders can be listed and downloaded, checked on your computer for every request. A link in a session folder that leads somewhere else does not open.
- Tested:
  - On a simulated iPhone (Safari's engine) and in Edge: Recent, Folders, a picture full screen, a README, the downloaded 40-second film playing, and the share sheet getting the film byte for byte.
  - Live against VS Code 1.145: a session folder of about 4,000 folders searched for its newest files in 2 to 4 seconds, and a 29 MB render downloaded byte for byte in under 2 seconds, also through a Cloudflare tunnel. Files outside the session folders were refused.
- **Updating:** this needs the new version on your computer. In VS Code, click **Update** in the Pocket Pilot panel, then **Restart extensions**; your agent sessions keep running. In the GitHub Copilot app, update the plugin on the Plugins page. The phone app updates itself, and until your computer is updated, Files says so.

## 0.7.21

- **Review shows what's waiting, also in sub-agents.** The phone said *4 requests are waiting for you*, but Review did nothing. The requests were in a sub-agent: a chat the agent starts for part of its work, which the phone doesn't open. In the case reported, a research sub-agent had waited all night for a sign-in to GitHub's MCP server, and the agent with it. The sub-agents' requests now show at the end of the chat, under the sub-agent's name, and Review goes to them. You answer approvals and questions there like the agent's own.
- **Continue without signing in.** An MCP server such as GitHub's can ask you to sign in in the middle of a task, and only your computer can do that. The sign-in card says so and offers **Continue without signing in**: the calls waiting for it are skipped, as VS Code's Cancel does, and the agent goes on without that server. This works for a sign-in in the chat itself too, where the card used to say to stop the agent.
- A sign-in counts once, however many calls wait for it: that chat now says *The agent is waiting for you* rather than *4 requests*.
- If Review has nothing to show, it says where the request is.
- Tested live against VS Code 1.144: a sub-agent's GitHub search waited for a sign-in, and its shell command for approval. Skipping the sign-in and approving the command with the phone app's code let the sub-agent finish, and the agent replied 17 seconds after the start.
- **Updating:** the phone app updates itself, and that's all this needs.

## 0.7.20

- **A steering message that doesn't get through can be sent now.** VS Code 1.144 holds back steering in some turns: a message stays under *Steering* until the agent finishes the turn, then runs as the next message, like a queued one. This happens when the turn itself was started by an earlier steering message, for example one sent while the agent waited for your answer. The bug is in VS Code's agent host, which VS Code's own chat window uses too, not in Pocket Pilot. When a steering message has waited 20 seconds, the phone now says the agent hasn't picked it up yet and offers **Stop and send**. This stops the current turn and sends the message as a new one, so the agent gets it right away. Normal steering keeps working as before, and you can still wait for the turn to end.
- Tested live against VS Code 1.144:
  - A steering message sent during a turn that steering had started waited 47 seconds, until that turn ended.
  - With Stop and send, it ran 0.2 seconds later, once.
  - In the new turn, the next steering message reached the agent at once, and the agent followed it.
- **Updating:** the phone app updates itself, and that's all this needs.

## 0.7.19

- **Steering and queued messages show once, and Remove works.** VS Code 1.144 keeps every waiting message in one list, steering included, and the steering one again on its own for older apps. The phone showed a steering message twice: as *Steering* and again as *Queued*. Remove and *Send Immediately* on that second copy did nothing, and *Send Immediately* sent the same steering again as a new copy. The phone now lists each waiting message once with its real kind: steering first, then the queue, like VS Code. Remove, Edit and *Send Immediately* work.
- Tested live against VS Code 1.144: a steering message sent while the agent ran a command reached it at once (VS Code shows it as a turn of its own), and a queued message ran after it.
- A chat may still hold two copies of a steering message from before: remove the extra one with ×.
- **Updating:** the phone app updates itself, and that's all this needs.

## 0.7.18

- **The effort level shows once, and the one you tap sticks.** VS Code 1.144 lists a model's effort level twice: as `thinkingLevel`, which it uses itself, and again as `reasoningEffort` for other apps. It sends apps like Pocket Pilot only the second one. The phone showed both as *Effort Level*, and the first one always fell back to its default, so a tap there didn't seem to stick (*Medium 1M Max*). The phone now shows each option once, reads it the way VS Code does, and sets both names. The same goes for the Auto model's *Optimize for* option (`tier` and `autoTier`).
- Picking a model on the phone no longer sets the second copy to its first choice (*Low*) instead of the default.
- Tested live against VS Code 1.144: Medium → High → Low came back as tapped, and the message ran with Low.
- **Updating:** the phone app updates itself, and that's all this needs.

## 0.7.17

- **Pocket Pilot finds VS Code again after an update.** After VS Code restarted to update (to 1.144), the phone showed no sessions and the extension logged *Agent host monitor: connect ENOENT* every 30 seconds. VS Code had left behind the address of its previous agent host, from a run before the update, and Pocket Pilot kept connecting there. On Windows, the old process number can stay taken long after the process has ended, so the entry looked alive. Pocket Pilot now checks that an agent host's pipe (or socket) is really there, and picks the most recently started one. This could happen after any VS Code restart that didn't end cleanly, not only with 1.144, which works as before (Agent Host Protocol 1.1.0).
- **"Needs your input" and error notifications reach iPhones.** Apple's push service refused them (*BadWebPushTopic*, in the extension's log): it doesn't accept a topic like *input* or *error*. Only *finished* notifications got through. Each notification now has a valid topic per session, for VS Code and for the Copilot app plugin. While your phone is offline, a newer notification about the same session replaces the older one, and notifications about other sessions are kept. Before, a newer notification replaced any older one of the same kind.
- The README says which VS Code versions work: 1.133 and later, not just the latest.
- **Updating:** update the VS Code extension: click **Update** in the Pocket Pilot panel, then **Restart extensions**. Your agent sessions keep running. Update the Copilot app plugin on the app's Plugins page. The phone app needs nothing.

## 0.7.16

- **The phone shows the mode a chat really runs in.** VS Code 1.143 sets the agent mode and tool approvals per chat. A chat set to Autopilot in VS Code still showed *Interactive* on the phone, which is its session's setting. So it wasn't clear why the agent answered its own questions (*You weren't available, so I chose…*): in Autopilot, VS Code answers them for you. The phone now shows each chat's own mode and approvals, and follows changes made in VS Code. Changing them on the phone changes them for that chat, like the pickers in VS Code. Before, a change from the phone went to the session, and a chat with its own setting kept it.
- Pocket Pilot speaks version 1.1.0 of the Agent Host Protocol with VS Code 1.143 (the version that added per-chat settings), and the versions before it with earlier releases.
- When VS Code's experimental **Auto Reply** setting (`chat.autoReply`) is on, the phone's Mode sheet says that the agent answers its own questions in every mode.
- Tested live against VS Code 1.143 with the phone app's code:
  - In Interactive, the agent's question waited until the phone answered it, and the agent got the answer.
  - In Autopilot, VS Code answered it by itself.
- **Updating:** the phone app updates itself, and that's all this needs.

## 0.7.15

- **The VS Code panel shows your version and updates in a click.** The bottom of the Pocket Pilot panel shows the version you run and whether it's the latest, for example *Pocket Pilot 0.7.15 · up to date · Check again*. **Check again** asks GitHub right away. A newer release shows at the top of the panel with **Update** and **What's new**. The panel follows the update while it downloads and installs, and says why if it fails.
- **Restart extensions instead of reloading the window.** Once an update is installed, the panel offers **Restart extensions**. Only the extensions of that VS Code window restart: VS Code's agent host keeps your agent sessions running, the tunnel keeps its address, and your devices reconnect by themselves. The panel also offers it when VS Code (or another window) installed a newer version that this window doesn't run yet.
- **Update checks work on busy networks.** GitHub's API answers only 60 requests an hour per address without a sign-in, which an office network can use up. Pocket Pilot then finds the latest release through the GitHub releases page instead.
- A window that mirrors remote access shows the version that serves it, if that's not its own.
- Installed from the Marketplace, the panel shows the version, and VS Code keeps it up to date as before.
- **Updating:** 0.7.14 and earlier find this release on GitHub too (within 12 hours, or right away with *Pocket Pilot: Check for Updates*) and offer **Update**, but then ask you to reload the window. Instead, you can run **Developer: Restart Extension Host**. From 0.7.15 on, the panel offers **Restart extensions** itself.

## 0.7.14

- **Very long chats open on the phone.** A chat with thousands of tool calls can grow past 150 MB, mostly tool output and screenshots. The phone app couldn't open one: it showed *Could not open chat: transport closed*, reconnected and tried again in a loop, downloading the whole chat each time. Now:
  - **The computer sends what the phone shows.** Finished tool calls keep up to 6,000 characters of output (all the phone shows) in the last ten turns, and a 300-character preview in older turns of a long chat. Screenshots and other binary tool output stay on the computer. Answers, your messages, running tool calls and approvals are never trimmed. A real 154 MB chat now arrives as 40 MB, 6.5 MB over the network instead of 72 MB.
  - **The phone copes with what's left.** It trims a reply over 64 MB while it arrives (every string over 64 KB), so even a computer that hasn't updated yet can send such a chat. A reply still too large fails on its own with *Couldn't open this conversation* and **Try again**, instead of breaking the connection. Opening the chat again also tries again.
  - While a large chat loads, the screen shows how many megabytes have arrived, and nothing else times out meanwhile.
- **Sessions load when VS Code is slow.** VS Code sometimes takes minutes to list the sessions, and the phone gave up after 45 seconds (*Could not load sessions: Request "listSessions" timed out after 45000ms*). It now keeps asking, and says it's waiting.
- **Updating:** the phone app updates itself, and that's enough to open long chats. Update the VS Code extension and the Copilot app plugin to get the smaller downloads. In VS Code, the new version takes over after **Developer: Restart Extension Host** or a window reload.

## 0.7.13

- **Works with VS Code 1.141.** VS Code 1.141 speaks a newer version of the Agent Host Protocol (0.10.0) and accepts no other, so the phone app couldn't load your sessions (*Could not load sessions: RPC error -32005 … server accepts ^0.10.0*). Pocket Pilot's notifications from VS Code stopped too. Pocket Pilot now uses version 1.0.0 of the protocol library, which understands everything 0.10.0 adds (such as per-chat read state). It offers 0.10.0 together with 1.0.0 and the versions earlier VS Code releases speak, so it works with VS Code 1.141, the releases before it and the next ones (tested against VS Code 1.141 itself: it negotiates 0.10.0).
- The versions Pocket Pilot offers are kept in one place for the phone app and the VS Code extension's notifications (`pwa/js/core/protocol.js`).
- **Updating:** the phone app updates itself, and that's what brings your sessions back. Update the VS Code extension too (from the Marketplace, or **Update** when VS Code offers it) to get its notifications back. The Copilot app plugin works with the new phone app as it is, and gets the new library with **Update**.

## 0.7.12

- **Phone app updates no longer mix two versions.** After 0.7.11, Rename could fail on a phone with *app.renameHost is not a function*. The phone had loaded part of the new release and part of the previous one: each app file was fetched separately, and right after a release a cache (the browser's, or a CDN edge's) could still serve an old one. The app now downloads a release in full before switching to it, and asks for every file under the release's own name, so no cache can hand it an old one. It then runs only that release's files. If any file fails to download, it keeps the previous release until the next try.
- **Scan the QR code again to reconnect, without pairing again.** If a computer gets a new address and your phone can't find it, scan the computer's QR code (in the app, **Scan the QR code**). A code from a computer the phone is paired with now only updates its address: no approval on the computer, no new passkey, no second device in the list. After a few failed tries, the *Computer offline* banner offers **Scan** when the computer has no auto-reconnect. A device removed on the computer pairs again as before.
- **Auto-reconnect without GitHub, for devices with notifications on.** When a computer opens a tunnel at a new address and can't keep it in the auto-reconnect gist, it sends the address in a notification to the devices that take its notifications. The notification is end-to-end encrypted and sent the same way as the others. The phone stores the address and connects there, even if the app is closed. It only accepts an address from the computer it takes notifications from, and the connection still checks the computer's key.
- **The GitHub Copilot app gives a new address when it restarts.** On Windows the app ends the tunnel when it quits, so a restart opens a new tunnel. Closing or deleting the chat that runs remote access still keeps the address (tested against the real Copilot runtime). Your devices follow through auto-reconnect, a notification or a scan, as above.
- **The Copilot app's Pocket Pilot panel**:
  - The fingerprint now shows under the QR code. Pairing asked you to compare it, but it wasn't there.
  - With auto-reconnect off, the panel says why and how to turn it on (sign in to the GitHub CLI with a personal account), with a **Check again** button.
  - Pocket Pilot also checks again every few minutes, so signing in later turns auto-reconnect on without a restart.
- `scripts/tunnel-recovery-check.mjs` also checks that a device with notifications on is sent the new address.
- **Update Pocket Pilot on your computer** to send addresses in notifications and get the panel changes: the VS Code extension from the Marketplace, and the Copilot app plugin with **Update** on the app's Plugins page. The phone app updates itself.

## 0.7.11

- **Rename your computers in the phone app.** Tap the computer's name at the top, then the pencil next to it, or go to **Settings → Your computers → Rename**. The name is kept on this device only. Leave it empty, or tap **Use the default name**, to go back. If you pair the same computer again, it keeps its name.
- **VS Code and the GitHub Copilot app tell apart.** A computer paired from both used to show up twice under the same name. Its default name now says which app it is, like *CPC-amith-XGHZ8 · VS Code* and *CPC-amith-XGHZ8 · Copilot app*, and a Mac's name loses its *.local*. Under a name you gave it, the switcher and Settings still show which computer and app it is.
- **The phone app says "computer" instead of "PC"**, because Pocket Pilot runs on Macs too: *Your computers*, *Manage computers*, *Connecting securely to your computer…*, and so on.
- Only the phone app changed, and it updates by itself. Nothing changed on the computer.

## 0.7.10

- **Remote access comes back by itself after the PC was offline or asleep.** A Cloudflare quick tunnel can lose its connection when your PC drops off Wi-Fi or goes to sleep, and not get it back. cloudflared then keeps running and reporting its address, but nothing reaches the PC there. Pocket Pilot only checked that cloudflared was running, so your devices kept retrying an address that no longer worked, and restarting the app reused the same tunnel. Pocket Pilot now also checks that the tunnel is connected to Cloudflare:
  - A tunnel that loses its connection gets about two minutes to come back with its address.
  - If it doesn't, Pocket Pilot opens a new tunnel once the PC is online again and ends the old one. The auto-reconnect gist gets the new address, so your devices find it by themselves.
  - A tunnel that stops while the PC is offline, or that can't open when remote access starts, keeps being tried until the PC is back online.

  This works the same in VS Code and the GitHub Copilot app.
- **The Pocket Pilot panel no longer stays on "Remote access starting…".** After a new address, the panel waited until the PC could reach itself through Cloudflare, and gave up after 90 seconds. Some PCs can't reach their own address while your devices can, because of a DNS answer cached too early, a VPN or a network filter. The panel then never showed a QR code, even with a device connected. It now keeps checking, and a tunnel that has been connected to Cloudflare for 30 seconds counts as reachable.
- While the tunnel has no connection, the panel, the VS Code sidebar and `/pocket-pilot status` say it's reconnecting instead of showing it online.
- A failed update of the auto-reconnect gist (right after the network came back, say) is tried again.
- **Docs:** in the GitHub Copilot app everything is in the Pocket Pilot panel (`/pocket-pilot` in any chat), and **Customize → Extensions** only has its on/off switch. Auto-reconnect there uses the GitHub CLI's sign-in without asking. The FAQ explains what to do when your phone keeps retrying.
- `node scripts/tunnel-recovery-check.mjs` checks the recovery against Cloudflare: a cloudflared without a connection is replaced and the hub comes back online at a new address.
- **Update Pocket Pilot on your PC:** the VS Code extension from the Marketplace, and the Copilot app plugin with **Update** on the app's Plugins page. The phone app needs nothing.

## 0.7.9

- **Photos and files when you start a session.** **New session** now has **Add photos or files**, and you can paste a screenshot or drop files on the text, as in a chat. They go to your PC as soon as the session exists, and its first message carries them. The model sees pictures directly. Other files are saved on your PC and the agent reads them from there, which can ask you first, like any file it reads. With the GitHub Copilot app they're saved in the project's `.pocket-pilot/uploads` folder; with VS Code in `~/Pocket Pilot/.pocket-pilot/uploads`, because VS Code only tells which folder a new session is in once its first message arrives. If a file doesn't reach your PC, the session opens with your message in its chat box, so you can attach the file again and send.
- **Write full screen.** The button at the top right of New session's text box makes it fill the screen, to write and read back a long task. **Done** goes back to the rest of the form. In a chat, the same button appears once your message runs over a line: the chat box then takes the whole screen, with Send, attachments and the model at hand. Press it again (or Escape on a computer) to go back; sending also brings the chat back.
- **Answer in your own words.** When the agent asks a question that also takes an answer of your own, the card has a box for it under the choices. Typing there replaces the choice, and the agent gets your words, as from VS Code.
- **A photo on its own reaches the GitHub Copilot app.** A message with only photos or files, and no text, was turned away there (*Type a message first*). The phone now adds a few words, like *Take a look at this picture.*
- A picture the browser can't convert (HEIC in some browsers, SVG) is sent as it is, under its own name and type, instead of as a JPEG it wasn't. It no longer goes to the model inline, where models can't read it; the agent reads the file instead.
- Only the phone app changed, and it updates by itself. Nothing changed on the PC.

## 0.7.8

- **Pocket Pilot is on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mithawala.pocket-pilot)**, and no longer marked as Preview. Install it there (or run `code --install-extension mithawala.pocket-pilot`) and VS Code keeps it up to date. If you installed the `.vsix` file, VS Code doesn't update it by itself: in the Extensions view, open Pocket Pilot's gear menu and check **Auto Update** once, and VS Code updates it from the Marketplace from then on.
- The listing describes Pocket Pilot as working with your GitHub Copilot agent sessions. Nothing else changed.

## 0.7.7

- **`/pocket-pilot` works in the GitHub Copilot app.** With 0.7.6 the app listed it, but running it said *Skill /pocket-pilot is not ready to run. Try again.*, in new and existing chats alike. The app only runs skills and built-in commands from its menu; it doesn't show the commands a plugin's extension registers. Pocket Pilot also registered a `/pocket-pilot` command of its own, and a command with the skill's name hides the skill, so the app couldn't find it. Pocket Pilot now leaves `/pocket-pilot` to the skill, everywhere: the agent reads it and runs the `pocket_pilot` tool, which opens the panel with the QR code, reports the status (`/pocket-pilot status`) or turns remote access off (`/pocket-pilot off`). In the CLI, the QR code also shows in the chat, as before.
- The first chat after installing or updating Pocket Pilot has `/pocket-pilot` right away, instead of only the next new chat.

## 0.7.6

- **`/pocket-pilot` is back in the slash menu of the GitHub Copilot app and CLI.** Since 0.7.1 the menu of a new chat didn't offer it. The menu lists skills from the start, but Pocket Pilot's own commands only once it has loaded in the chat, and 0.7.1 had to take Pocket Pilot's skill out of the plugin: VS Code keeps the `skills` folder of every installed Copilot plugin open, and on Windows the app then can't update the plugin. Pocket Pilot now keeps that skill in your own skills folder, `~/.copilot/skills/pocket-pilot`, where it doesn't get in the way of updates. It's written when a chat first loads Pocket Pilot 0.7.6, so after updating, open a chat once, then start a new one (or restart the app). As soon as Pocket Pilot has loaded in a chat, `/pocket-pilot` still runs it directly; before that, the skill has the agent do it.
- Pocket Pilot keeps the skill up to date with each version. To keep your own version of it, delete its first line; Pocket Pilot then leaves it alone. VS Code reads the same folder, so it lists `/pocket-pilot` too and points you to the Pocket Pilot panel there. If you uninstall the plugin, delete the folder.
- **The agent can turn remote access off**: asking it to turn Pocket Pilot off now works like `/pocket-pilot off`.

## 0.7.5

- **The chat bar sits at the bottom of the iPhone app.** The band under it came from how the app was drawn: under a translucent status bar, with `viewport-fit=cover`. Since iOS 26.5, a Home Screen web app gets a view as tall as the screen minus the status bar (WebKit bug 301994). Drawn under a translucent status bar, that view starts at the top of the screen and stops a status bar's height short of the bottom. The app now uses an opaque status bar and no `viewport-fit=cover`, so its view starts below the status bar and reaches the bottom of the screen. iOS then keeps it clear of the home indicator, and the chat bar sits right above it. The status bar is solid black now instead of showing the app's top bar through it. After the update, close the app in the app switcher and open it again: iOS applies this when it starts the app.
- The screen test page from 0.7.4 is gone; it isn't needed any more.

## 0.7.4

- **Less empty space at the bottom of the iPhone app.** Since iOS 26.5, iOS leaves a strip as tall as the status bar (62pt on recent iPhones) at the bottom of Home Screen web apps. The strip is outside the page, so the app can't draw there (WebKit bug 301994, which Apple confirmed again in the iOS 27 beta). On top of that strip, the app kept 34pt of empty room for the home indicator, which it no longer reaches. It now checks how far down it really reaches and only keeps the room it needs, so the message box sits 34pt lower. While you type, it sits right on the keyboard, without the home indicator's room above it. Rotating the phone to landscape and back is reported to bring the whole screen back until the app is closed.
- The fix from 0.7.0 was for an older bug (iOS 17 and 18, where the app came back short after the keyboard) and never helped with this one. It now only runs when that older bug happens. It also sizes the app by the screen while it measures again, which is what the known workaround for that bug needs.
- A small Home Screen test page, `mithawala.github.io/pocket-pilot/lab/screen/`, shows whether a web app gets the whole screen. It tests whether the app would get the whole screen without its `apple-*` meta tags.

## 0.7.3

- **A long queued message no longer covers the chat on iPhone.** Queued and steering messages now show two lines. On iPhone they showed in full: Safari ignored the app's line limit, so *Show less* made a message longer instead of shorter, and it could fill the whole chat. **Show all** now opens a message in a box that scrolls by itself and takes at most about a quarter of the screen; **Show less** closes it and goes back to the start. The list of waiting messages scrolls too and never takes more than 40% of the screen, so you can always see what the agent is doing. *Show all* appears whenever a message doesn't fit in two lines, and editing one keeps it and its **Save** button in view.
- Only the phone app changed, and it updates by itself. Nothing changed on the PC.

## 0.7.2

- **Start new sessions from your phone with the GitHub Copilot app too.** **New session** now works when your phone is paired with the Copilot app or CLI: pick a folder on your PC (recent ones, or browse), the model, mode and approvals, and say what to do. The app itself only opens a chat from outside after someone clicks *Allow* on the PC, so Pocket Pilot runs these sessions in the background on your PC instead. It uses a Copilot runtime of its own, the same one the app uses, with your sign-in, models, tools and plugins. You follow and control them from your phone like any chat: replies, approvals, questions, model and mode. They keep going when the chat that runs remote access is closed, and come back after an update. They don't open in the app window.
- With an older Pocket Pilot on the PC, the phone still says to start chats in the app, and that updating Pocket Pilot on the PC lets you start them from the phone.

## 0.7.1

- **Auto in the GitHub Copilot app.** The model list on the phone now starts with **Auto** (Optimize for: Efficiency, Balance or Intelligence), like the app and VS Code. Picking it on the phone switches the chat to Auto, and Auto picked in the app shows as *Auto · Balance* instead of a bare "auto".
- **Updating the Copilot app plugin works while VS Code and the app are open.** On Windows the app's **Update** failed with *Failed to install plugin: Access is denied (os error 5)*. That message comes from the app: Windows wouldn't let it move the plugin's folder because VS Code keeps the `skills` folder of every installed Copilot plugin open. Pocket Pilot no longer has a `skills` folder (its `pocket_pilot` tool and `/pocket-pilot` command do the same job), so the app can update it at any time. Updating from 0.7.0 or older still needs VS Code closed once, or that `skills` folder deleted.
- **A new version takes over by itself.** After an update, the next chat running the new version takes remote access over from the old one on the same tunnel address. Paired devices reconnect within seconds, and the app doesn't need a restart.
- **The Pocket Pilot panel says when there's an update** and how to install it, and so does `/pocket-pilot status`.

## 0.7.0

- **Pictures in chats.** Screenshots pasted into a chat on your PC, in VS Code or the GitHub Copilot app, now show in the conversation on your phone, and so do the photos you send from it. Tap one to see it full screen: pinch or double-tap to zoom, swipe to the next one, and swipe down, tap **×** or press Escape to close. Queued and steering messages show their pictures instead of just "2 attachments", and so does a photo waiting to be sent. A picture the agent links to opens as a picture too. The phone needs Pocket Pilot 0.7 on your PC to read a chat's pictures; with an older version it says so.
- **The app fills the screen on iPhone again.** Once the keyboard had been open, iOS could keep a Home Screen app short of the screen, with a dark band at the bottom, until the app was closed. The app now notices and makes iOS measure the screen again, without losing your place in the list.

## 0.6.7

- **Credits for all third-party code.** The new `THIRD-PARTY-NOTICES.md` lists every bundled library with its license, credits the icon sets the app and the product page use (Feather, Lucide and the GitHub mark from Octicons), and includes their license texts. It ships with the extension, the GitHub Copilot app plugin and the product page. The QR code library now comes with its MIT license file too. Pocket Pilot's own license is unchanged.

## 0.6.6

- **The GitHub Copilot app plugin is ready for the Awesome Copilot marketplace** (the one the Copilot app and CLI include by default). Its manifest now marks it as a canvas plugin and points to a preview image (`assets/preview.png`: the Pocket Pilot panel next to the phone app), which the marketplace shows in its canvas gallery. The license is written the way SPDX expects for licenses outside its list (`LicenseRef-PolyForm-Shield-1.0.0`); nothing about the license itself changed.
- **The plugin's README explains the security model and how Pocket Pilot differs from Copilot's built-in `/remote`.**

## 0.6.5

- **Every sheet in the app says how to leave it.** Sheets now have a header with **Done** (or **Cancel** where closing backs out, like *New session*), and it stays in view while the list scrolls. You can also swipe a sheet down to close it, from the handle or the title at any time, or from the list once it's scrolled to the top; a short pull springs back. Tapping outside still works, and Escape now closes only the top sheet when one opens over another (the model list over *New session*). Sheets with a single choice, like the model list, mode and approvals, still close as soon as you pick.

## 0.6.4

- **Turning remote access off and on in the GitHub Copilot app panel.** After **Turn off remote access**, the panel kept showing *Tunnel online*, the code buttons and the same button. The panel now shows the state at the top (*Remote access on* in green, *Remote access off* in grey, like the Pocket Pilot panel in VS Code). When it's off, a card says so and offers **Turn on remote access**, which starts it again right there; the panel stays open and shows the new QR code, and you can still remove paired devices meanwhile. It also follows along when remote access is turned off or on from a chat (`/pocket-pilot off`, `/pocket-pilot`), and moves to another chat's panel when that chat takes over.

## 0.6.3

- **Choose Face ID or an authenticator app before pairing.** The passkey sheet used to open by itself, and on an iPhone it offers every app that is turned on for passwords, Microsoft Authenticator included, which can only keep passkeys for work accounts and then says it failed. Now the pairing screen asks first: **Face ID or fingerprint** (a passkey, with a note to save it in Passwords) or **A code from an authenticator app** (Microsoft Authenticator, Google Authenticator or similar). The authenticator app is set up before the phone connects, so switching apps can't break the pairing.
- **Clear steps for Microsoft and Google Authenticator.** On a phone you now copy the setup key and add it in the app, with the exact steps (Microsoft Authenticator: **+** → **Other (Google, Facebook, etc.)** → **Or enter code manually**). The *Add to authenticator app* button went: on an iPhone every authenticator link opens Apple Passwords, never Microsoft or Google Authenticator. It's still there as *Or use Apple Passwords*. On a computer, the phone's app scans a QR code. If a passkey still fails, **Use an authenticator app** comes first.
- **The phone app switches to new releases by itself.** It used to keep running the release it had loaded until it was fully closed and opened twice, so on iPhones, which keep apps and tabs suspended, fixes could take days to arrive. Now opening the app (a pairing link included) always starts the newest release, and an open app moves to a new release when it comes back to the screen, never in the middle of pairing, a confirmation or a message you are typing. The version shows on the start and pairing screens.
- If your PC runs Pocket Pilot older than 0.6, the app says that authenticator codes need an update on the PC.

## 0.6.2

- **The README shows where Pocket Pilot is instead of a button.** VS Code's extension page only allows web links, so the *Open Pocket Pilot in VS Code* button had to go through a web page and back to VS Code. It's gone, along with that page on the product site. The top of the README now shows the robot icon in the Activity Bar, on the far left of VS Code. The panel still opens by itself right after you install the extension.

## 0.6.1

- **A passkey that stopped working no longer locks a device out.** If the passkey was saved in an app you have since turned off or removed (Microsoft Authenticator, 1Password…), the phone can't find it anymore and used to stay stuck until you paired it again. Now *Confirm it's you* explains what happened and offers **Set up this device again**: click **Allow** on your PC, then save a new passkey or use an authenticator app. The device stays paired. The code prompt offers the same when the authenticator app is gone. Setting up again always needs a yes on the PC, even when pairing doesn't.
- **Face ID after a tap when the browser needs one.** iPhones before iOS 17.4 only show the passkey sheet right after a tap, so the automatic Face ID prompt could fail without a word. The app now falls back to a **Use Face ID or fingerprint** button, and to **Save a passkey** while pairing.
- **Chrome and Edge on iPhone.** Edge on iPhone was taken for Safari; the app now names the browser correctly in its advice and in your list of paired devices. Home Screen apps added from Chrome or Edge work like ones added from Safari, and the product page and README say so.

## 0.6.0

- **Authenticator apps as an alternative to passkeys.** A device can now confirm it's you with 6-digit codes from Google Authenticator, Microsoft Authenticator, the Passwords app, 1Password or any other authenticator app, instead of Face ID or a fingerprint. Pick it when pairing (*No Face ID or passkey? Use an authenticator app*), or when saving the passkey fails. The phone makes the setup key and sends it end-to-end encrypted; add it to your app by link, QR code or by hand, and enter a code to confirm. Your PC then asks for a code every 12 hours by default. A code works only once, and wrong codes lock the device for 15 minutes, doubling up to a day. The setting *Pocket Pilot › Security: Authenticator App* turns it off (passkeys only). The GitHub Copilot app plugin supports it too.
- **When a passkey can't be saved, pairing keeps going.** Microsoft Authenticator only keeps passkeys for Microsoft work and school accounts, and Google Authenticator keeps none, so picking one of them made pairing fail and used up the QR code. Now the app explains what happened and where passkeys can go (the Passwords app, Google Password Manager, 1Password, Bitwarden), and offers **Try again** in the same pairing or **Use an authenticator app instead**. If a pairing does fail, the app says whether a new QR code is needed and opens the scanner.
- **Easier to find in VS Code.** The extension page starts with an **Open Pocket Pilot in VS Code** button (through a small page on the product site, because extension pages only allow web links) and shows where the robot icon sits in the Activity Bar. The Pocket Pilot panel also opens by itself the first time the extension runs.

## 0.5.1

- **The "Get notified" card can be closed.** The card at the top of the sessions list (in a phone browser it explains the Home Screen app, elsewhere it offers *Enable notifications*) now has a close button, for everyone happy to use Pocket Pilot in the browser. Once closed it stays hidden on that device, and Settings still has notifications.

## 0.5.0

- **New license: PolyForm Shield 1.0.0.** Pocket Pilot stays free for everyone, including at work, and its source code stays public on GitHub to read, audit and improve. What changes: nobody may offer a product that competes with it, such as a copy, a rebrand or a paid version. The product page now says *source-available* instead of *open source*. Versions up to 0.4.3 remain under the MIT License.
- **The app keeps its full height on iPhone.** After the on-screen keyboard closed, iOS sometimes didn't tell the page, which left the chat and the input box high on the screen with an empty band below until a reload. The app now takes the whole screen whenever nothing is being typed, and measures again when focus moves, the app comes back from the background or Safari restores the page. Editing a queued message no longer zooms the page in.
- **"Waiting for you" only while the agent really waits for you.**
  - While a request is open (an approval, a question, or an MCP server that needs a sign-in on your PC), the chat no longer shows *Working…* under it. The sign-in card names the server and says what to do: *Sign in to github-mcp-server on your PC. The agent is paused until you do.*
  - The latest signal wins: once the agent writes or thinks again after a request, or tools of the same MCP server run again after a sign-in, the request counts as done even if the PC never said so. The banner, the *Needs you* label and the card go away.
- **iPhone and iPad: add Pocket Pilot to the Home Screen before pairing.** iOS keeps the Home Screen app apart from Safari, so a pairing made in Safari didn't carry over to the app added afterwards. A pairing link (or the app) opened in Safari now starts with *Add Pocket Pilot to your Home Screen first* and three steps; pairing in Safari is still possible. The Home Screen app explains how to pair it if you paired in Safari first, and your PC lists the two apart (*iPhone (Safari)* and *iPhone · Home Screen app*). The Pocket Pilot panels, the product page and the README say to add the app to the Home Screen first.

## 0.4.3

- **Pairing steps talk about your device, not an iPhone.** The Pocket Pilot panel in VS Code and in the GitHub Copilot app now reads *On your device, open mithawala.github.io/pocket-pilot/app — add it to your Home Screen first to get notifications*, and you confirm *with Face ID, your fingerprint or Windows Hello*. On an iPhone, the app itself still shows the exact *Share → Add to Home Screen* steps.

## 0.4.2

- **The Pocket Pilot panel tells you where the app is**, in VS Code and in the GitHub Copilot app. Pairing is now three numbered steps: open **mithawala.github.io/pocket-pilot/app** on your device (with a tip to add it to the iPhone Home Screen first), scan the QR code in the app or with the camera, and click **Allow** on the PC.
- **Open in browser** (formerly *Open app here*) opens the app in this PC's browser with a one-time pairing link, so a computer pairs like any other device (you approve it in VS Code). Pairing links that a browser or VS Code percent-encoded (`#pair%3D…`) now work too.
- **App settings:** *Developed by Asif Mithawala* and a link to the product page and help; the note about removing a device now points to the Pocket Pilot panel in VS Code or the GitHub Copilot app.
- **Product page:**
  - a **Try the live demo** button in the hero;
  - VS Code and the GitHub Copilot app are equal choices all the way down (menu, final buttons, comparison and FAQ answers);
  - a friendlier security headline (*Private by design*);
  - the FAQ in two columns;
  - no pricing section (Pocket Pilot is free and open source, as the page already says);
  - *Developed by Asif Mithawala* in the footer.

## 0.4.1

- **The tunnel keeps its address when VS Code restarts.** `cloudflared` now keeps running when a window reloads, VS Code quits or another window takes over, and the next start listens on the same local port, so the address stays the same and paired devices reconnect within seconds. It changes only after a reboot, **New tunnel** or **Stop** (Stop ends it). The panel shows the tunnel as *Online ✓* instead of its address, which is only the PC's end of the connection: devices always open the app at `mithawala.github.io/pocket-pilot/app/`.
- **One auto-reconnect gist for all your PCs.** Instead of a gist per PC, one secret gist (*Pocket Pilot · encrypted addresses of your PCs*) holds a small encrypted file per PC; each PC only writes its own file, so two PCs never overwrite each other. A PC's old gist is deleted once every paired device has learned the new place, and resetting a PC's identity removes its file. The test tools never publish to your GitHub account any more.
- **Pairing links always open the hosted app.** An old *Pwa Url* setting pointing at the product page made the extension believe the app wasn't published and serve it through the tunnel instead (with the warning *"re-pair after VS Code restarts"*). The product page's address, and one without a trailing slash, now mean the app, and the hosted app is never replaced by the tunnel copy.

## 0.4.0

- **GitHub Copilot app: closing or deleting a chat no longer matters.** Remote access used to live in the chat you ran `/pocket-pilot` in: when that chat closed, another chat took over with a *new* tunnel address, so phones without auto-reconnect lost the PC. Now the Cloudflare tunnel runs on its own and the chat that takes over listens on the same local port, so the address stays the same and devices reconnect by themselves within seconds (tested end to end: the chat is deleted, another chat takes over, the phone reconnects without pairing again). It also survives app restarts. `/pocket-pilot off` (or **Turn off** in the panel) ends the tunnel, even when no chat is open.
- **Pocket Pilot panel in the GitHub Copilot app.** `/pocket-pilot` opens the pairing page as a panel (canvas) next to the chat — QR code, pending approvals, paired devices with **Remove**, and a new **Turn off remote access** button — instead of a browser tab. The CLI still opens the browser and prints the QR code.
- **Why the plugin couldn't be uninstalled or updated, and what to do.** On Windows, VS Code's agent host watches every installed Copilot plugin's folder while it runs, and the Copilot CLI and app move a plugin's folder to update or uninstall it, which Windows then refuses (*Access is denied, os error 5*) — for any plugin, not just Pocket Pilot. Quit VS Code and the app first; the README, the product page and the `/pocket-pilot` update note say so. Pocket Pilot's own processes (its extension, the hub and `cloudflared`) never keep one of the plugin's folders in use.
- **Queued and steering messages** show in full (wrapped, clamped to three lines with *Show all*), and like in VS Code you can **Edit** them in place (tap the text), **Send Immediately** or **Remove** them.
- **Paste screenshots**: Ctrl+V / ⌘V of an image in the chat input attaches it (as *Pasted image*), and files dropped on the input are attached too.
- **Working sessions no longer show "Error"** in the app even with an older PC extension: the app corrects the status of sessions it has open itself (the 0.3 extension already corrects every session on the PC).
- **Product page:** the GitHub Copilot app is a first-class choice — two equal *Get it for* cards in the hero, a hero that switches between VS Code and the Copilot app (with the new panel), *Get started* tabs for VS Code and the Copilot app, and FAQ answers about closing chats, the *Extensions* listing and uninstalling.
- `scripts/publish.ps1 -SiteOnly` publishes just the product page and the app.

## 0.3.0

- **Model, thinking level and context size stay in sync with the PC — both ways.** The phone's selection is the chat's shared draft (`chat/draftChanged`), the same state VS Code's model picker uses: pick a model on the phone and VS Code's picker follows; change it in VS Code and the phone follows. With the GitHub Copilot app plugin the phone switches the runtime's model (the app's picker follows) and model changes made in the app show on the phone. The list of models always comes live from the PC (VS Code's agent host, or the Copilot runtime).
- **Fewer failed model switches.** The phone no longer asks for a different model than the one the PC is on, which could make the agent host switch models (and time out: "session.setModel timed out"). Failed turns now offer **Try again**.
- **Model picker like VS Code's.** Tapping a model selects it right away; a separate chip (e.g. "Max 1M") holds the model's thinking level and context size, with the defaults marked and a note that changing them mid-session resets the prompt cache. Mode and tool approvals moved under the input box, like VS Code ("Interactive · Manual permissions").
- **Steer by default, queue on demand.** While the agent works, Send (Enter) steers it; the ▾ menu next to Send offers **Add to Queue** (Alt+Enter) and **Stop and Send** — the same choices as VS Code. Stop and Send works like VS Code's: it stops the agent, then sends your message as a new turn (VS Code's agent host doesn't start queued messages after a stop).
- **Dictation.** A microphone button in the input uses your browser's speech recognition (Chrome, Edge, Safari). Sending while it listens no longer puts the words back into the input.
- **Correct session status.** A session that is working no longer shows "Error" because an older sub-agent failed: the extension reports the main chat's real state to the phone (and uses it for notifications, so "finished" notifications arrive again for such sessions).
- **No more GitHub sign-in prompts.** Pocket Pilot no longer pushes a GitHub token to VS Code's agent host. The agent host's sign-in is shared by every client, so a token from Pocket Pilot (another account, say) replaced VS Code's own and VS Code then asked you to sign in to GitHub again. VS Code keeps the agent host signed in by itself; starting remote access no longer asks for your GitHub account at all (only the optional auto-reconnect gist does). The live test no longer injects a test token into the running VS Code either.
- **Pair any device.** "Pair another device" and "Paired devices": tablets and other computers pair like phones (scan the QR code, or open the copied pairing link on a computer), and computers show a 💻 icon.
- **Every VS Code window shows remote access.** Windows that don't run Pocket Pilot mirror the one that does — QR code, tunnel, sessions, paired devices — and their buttons (new code, new tunnel, stop, auto-reconnect) act on it. A device's pairing request is shown in the window you're using. Stopping in any window stops it everywhere (it no longer restarts in another window), and **Move it to this window** hands over directly, so no third window can grab it in between.
- **Updates.** Installs from a VSIX (which VS Code never updates) check GitHub for new releases and offer a one-click **Update**; *Pocket Pilot: Check for Updates* checks on demand. Marketplace installs are updated by VS Code. The Copilot app plugin tells you in `/pocket-pilot` when `copilot plugin update pocket-pilot@pocket-pilot` has a newer version.
- Agent replies show the Pocket Pilot robot. Favicons and icons are versioned so browsers pick up new icons. The publisher is Asif Mithawala.
- Copilot app plugin: the models get the same thinking level, context size and Auto "Optimize for" options as in VS Code (also for the chat you ran `/pocket-pilot` in); steering messages from the app or the phone stay in the running turn.

## 0.2.0

- **GitHub Copilot app & CLI plugin.** Pocket Pilot now also works with the GitHub Copilot desktop app and the Copilot CLI: `copilot plugin marketplace add mithawala/pocket-pilot`, `copilot plugin install pocket-pilot@pocket-pilot`, then `/pocket-pilot` in a chat. The phone sees every chat with its full history and live replies, and can chat, queue and steer, approve or deny tool calls, answer questions, approve plans, switch model, mode and approvals, stop the agent and send files — with the same end-to-end encryption, quick tunnel, pairing approval, passkeys, push notifications and encrypted auto-reconnect as the VS Code extension. The plugin's extension runs in each session; one session hosts a hub that translates the runtime's events into the Agent Host Protocol. Pairing opens a local page with the QR code, approvals and paired phones (with Remove). `node scripts/e2e-copilot.mjs` tests it end to end against the real Copilot runtime.
- **Group sessions by folder.** The sessions list has Recent and Folders tabs; Folders groups sessions under their project folder like VS Code's Agents window, with collapsible headers, needs-input / working badges and `+added −removed` line counts on each session (also shown in Recent).
- The phone app knows whether a PC runs VS Code or the GitHub Copilot app, and words its hints accordingly; pairing screens now cover both.
- Messages that mentioned VS Code during pairing now say "on your PC".
- The relay answers malformed request targets with `400 Bad Request` instead of throwing.

## 0.1.0

- First release: VS Code extension (relay, Cloudflare quick tunnel, session monitor, Web Push, encrypted gist rendezvous, sidebar with QR pairing and device management) and the Pocket Pilot PWA (sessions, live chat, tool approvals, questions, new sessions, attachments, notifications, passkeys).
- Model picker with each model's own options (thinking level, context size), per session and for new sessions; mode (Interactive / Plan / Autopilot) and approval switches.
- Product page at https://mithawala.github.io/pocket-pilot/ with a live demo (`/app/?demo`); the phone app moved to `/app/`.
- VS Code look and feel: Atom One Dark theme by default (One Light and System optional), VS Code-style chat input (text on top; attach, mode, model and approvals pickers underneath; send/stop at the right), agent-sessions list with status icons and time groups, compact tool progress rows, VS Code confirmation buttons, question cards with options, syntax highlighting (highlight.js) for code blocks and file previews.
- The chat input is pinned to the bottom of the screen and stays above the on-screen keyboard (visual viewport sizing); the conversation follows new output unless you scroll up.
- Desktop layout: on wide windows the sessions list is a VS Code-style sidebar and the chat fills the main area; pickers and dialogs open as centred quick picks, and the chat input is focused when a session opens.
- The extension page and Marketplace listing render the README correctly: images are PNG/JPEG with absolute URLs (the packager rewrites relative links like `vsce`), and the text diagram is now an image. Marked as Preview, with gallery banner colours.
- New icon: the visor bot climbing out of a jeans pocket (app, Home Screen, maskable and favicon variants, notification badge, Marketplace icon, sidebar logo and a matching outline glyph for the activity bar). `scripts/make-icons.mjs` renders every size from one SVG design with headless Edge/Chrome.
- Product page and README: FAQ entry and a side-by-side comparison with Copilot's built-in remote control (`/remote`), with sources.
