const fs = require('fs');
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');
const session = require('express-session');
const fca = require('ws3-fca');

const app = express();
const PORT = process.env.PORT || 3000;

// Use /tmp on cloud platforms if writable, fallback to current dir
const DATA_DIR = fs.existsSync('/tmp') ? '/tmp' : __dirname;
const dataPath = (file) => path.join(DATA_DIR, file);

// Middleware & session
app.use(bodyParser.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'darkstar-secret-key',
  resave: false,
  saveUninitialized: true
}));

// Data store files & variables
let botConfig = {
  adminID: String(process.env.ADMIN_ID || '').trim(),
  prefix: String(process.env.BOT_PREFIX || '!').trim() || '!'
};
let lockedGroups = {};
let lockedNicknames = {};
let bannedUsers = [];
let groupRules = {};
let mutedGroups = new Set();
const startTime = Date.now();
let apiInstance = null;

// Load persistent data
function loadData() {
  try {
    if (fs.existsSync(dataPath('groupLocks.json'))) {
      lockedGroups = JSON.parse(fs.readFileSync(dataPath('groupLocks.json'), 'utf8'));
    }
    if (fs.existsSync(dataPath('nicknameLocks.json'))) {
      lockedNicknames = JSON.parse(fs.readFileSync(dataPath('nicknameLocks.json'), 'utf8'));
    }
    if (fs.existsSync(dataPath('bannedUsers.json'))) {
      bannedUsers = JSON.parse(fs.readFileSync(dataPath('bannedUsers.json'), 'utf8'));
    }
    if (fs.existsSync(dataPath('groupRules.json'))) {
      groupRules = JSON.parse(fs.readFileSync(dataPath('groupRules.json'), 'utf8'));
    }
    if (fs.existsSync(dataPath('botConfig.json'))) {
      const cfg = JSON.parse(fs.readFileSync(dataPath('botConfig.json'), 'utf8'));
      botConfig = {
        adminID: cfg.adminID || botConfig.adminID || '',
        prefix: cfg.prefix || botConfig.prefix || '!'
      };
    }
  } catch (err) {
    console.error('⚠️ Error loading saved data:', err.message);
  }
}

// Save persistent data
function saveData() {
  try {
    fs.writeFileSync(dataPath('groupLocks.json'), JSON.stringify(lockedGroups, null, 2));
    fs.writeFileSync(dataPath('nicknameLocks.json'), JSON.stringify(lockedNicknames, null, 2));
    fs.writeFileSync(dataPath('bannedUsers.json'), JSON.stringify(bannedUsers, null, 2));
    fs.writeFileSync(dataPath('groupRules.json'), JSON.stringify(groupRules, null, 2));
    fs.writeFileSync(dataPath('botConfig.json'), JSON.stringify(botConfig, null, 2));
  } catch (err) {
    console.error('⚠️ Error saving data:', err.message);
  }
}

// Resolve appstate from file first, then APPSTATE_JSON env var
function getAppState() {
  const filePath = dataPath('appstate.json');

  if (fs.existsSync(filePath)) {
    try {
      const parsedFromFile = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsedFromFile) && parsedFromFile.length > 0) {
        return parsedFromFile;
      }
    } catch (err) {
      console.error('⚠️ Invalid appstate.json on disk, checking APPSTATE_JSON env:', err.message);
    }
  }

  if (process.env.APPSTATE_JSON) {
    try {
      const parsedFromEnv = JSON.parse(process.env.APPSTATE_JSON);
      if (Array.isArray(parsedFromEnv) && parsedFromEnv.length > 0) {
        try {
          fs.writeFileSync(filePath, JSON.stringify(parsedFromEnv, null, 2));
        } catch {}
        console.log('🔑 Loaded appstate from APPSTATE_JSON environment variable.');
        return parsedFromEnv;
      }
      throw new Error('APPSTATE_JSON must be a non-empty array');
    } catch (err) {
      console.error('❌ Failed to parse APPSTATE_JSON env variable:', err.message);
    }
  }

  return null;
}

// Authentication middleware
function checkAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  res.redirect('/login');
}

// Login page
app.get('/login', (req, res) => {
  res.send(`
  <html><head><title>Login - DARKSTAR TOOL</title>
  <style>
  body{display:flex;justify-content:center;align-items:center;height:100vh;background:#121212;color:#0ff;font-family:sans-serif;}
  .login-box{background:#000a;padding:40px 60px;border-radius:12px;box-shadow:0 0 15px #0ff;}
  input[type=password]{width:100%;padding:12px;border-radius:8px;border:none;background:#111;color:#0ff;margin-bottom:20px;}
  button{width:100%;padding:12px;border:none;border-radius:8px;background:#f06;color:#fff;font-size:18px;cursor:pointer;}
  button:hover{background:#f39;}
  </style>
  </head><body>
  <form class="login-box" method="POST" action="/login">
    <h2 style="text-align:center;color:#f06;margin-bottom:30px;">DARKSTAR LOGIN</h2>
    <input type="password" name="pass" placeholder="Enter Password" required />
    <button type="submit">Login</button>
  </form>
  </body></html>
  `);
});

// Login POST
app.post('/login', (req, res) => {
  const pass = req.body.pass;
  const adminPass = process.env.PANEL_PASSWORD || 'admin123';
  if (pass === adminPass) {
    req.session.authenticated = true;
    res.redirect('/');
  } else {
    res.send(`<p style="color:red;text-align:center;margin-top:50px;">❌ Wrong password!<br><a href="/login">Try again</a></p>`);
  }
});

// Main dashboard
app.get('/', checkAuth, (req, res) => {
  const lockDisplay = Object.entries(lockedGroups).map(([id, name]) => `<b>Group ${id}:</b> ${name}`).join('<br>') || 'None';
  const nickDisplay = Object.entries(lockedNicknames).map(([id, name]) => `<b>Thread ${id}:</b> ${name}`).join('<br>') || 'None';
  const rulesDisplay = Object.entries(groupRules).map(([id, rules]) => `<b>Group ${id} Rules:</b> ${rules}`).join('<br>') || 'None';
  const muteDisplay = [...mutedGroups].map(id => `<b>Muted Group:</b> ${id}`).join('<br>') || 'None';
  const uptime = Math.floor((Date.now() - startTime) / 1000);

  res.send(`
  <html><head><title>DARKSTAR TOOL PANEL</title>
  <style>
    body {background:#000;color:#0ff;font-family:'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;padding:20px;max-width:700px;margin:auto;}
    h1 {color:#f06;text-align:center;text-shadow:0 0 10px #f06;}
    form input, form textarea {
      width: 95%; padding: 10px; margin: 10px 0; border-radius: 8px; border: 2px solid #0ff;
      background: #111; color: #0ff; font-size: 16px; font-family: monospace; resize: vertical;
    }
    button {
      padding: 12px 30px; background: #f06; border: none; color: white; border-radius: 10px;
      cursor: pointer; font-size: 18px; margin-top: 10px; box-shadow: 0 0 12px #f06aa;
      transition: background-color 0.3s ease;
    }
    button:hover { background: #f39; }
    .box {
      border: 2px solid #0ff; padding: 15px 20px; margin: 15px 0; border-radius: 12px;
      background: #111; box-shadow: 0 0 15px #00ffffaa;
    }
    footer {text-align:center;color:#555;margin-top:40px;font-size:14px;}
    a.stop-btn {
      display:inline-block; margin-top:15px; padding:10px 25px; background:#aa0000;
      border-radius:10px; text-decoration:none; color:white; font-weight:bold;
      box-shadow: 0 0 10px #aa0000aa; transition: background-color 0.3s ease;
    }
    a.stop-btn:hover {background:#ff0000;}
  </style>
  </head><body>
    <h1>🔥 DARKSTAR TOOL PANEL 🔥</h1>
    <form method="POST" action="/configure">
      <div class="box">
        <label><b>Admin Facebook ID:</b></label><br>
        <input name="adminID" placeholder="Admin Facebook ID" value="${botConfig.adminID || ''}" required>
      </div>
      <div class="box">
        <label><b>Command Prefix:</b></label><br>
        <input name="prefix" placeholder="Command Prefix" maxlength="3" value="${botConfig.prefix || '!'}" required>
      </div>
      <div class="box">
        <label><b>Appstate JSON Array:</b></label><br>
        <textarea name="appstate" rows="10" placeholder="Paste your appstate JSON array here..." required></textarea>
      </div>
      <button type="submit">🚀 Start / Restart Bot</button>
    </form>

    <div class="box">
      <h3>🔐 Current Locks & Status</h3>
      <b>Group Name Locks:</b><br>${lockDisplay}<br><br>
      <b>Nickname Locks:</b><br>${nickDisplay}<br><br>
      <b>Group Rules:</b><br>${rulesDisplay}<br><br>
      <b>Muted Groups:</b><br>${muteDisplay}<br><br>
      <b>Bot Uptime:</b> ${uptime} seconds
      <br><br>
      <a href="/stop" class="stop-btn">🛑 Stop Bot</a>
    </div>
    <footer>👨‍💻 Code by Alex Khan</footer>
  </body></html>`);
});

// Configure bot & start
app.post('/configure', checkAuth, (req, res) => {
  const adminID = String(req.body.adminID || '').trim();
  const prefix = String(req.body.prefix || '!').trim() || '!';
  const appstate = req.body.appstate;

  try {
    const parsed = JSON.parse(appstate);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('Appstate must be a non-empty array');
    }

    botConfig = { adminID, prefix };
    saveData();
    fs.writeFileSync(dataPath('appstate.json'), JSON.stringify(parsed, null, 2));
    startBot();

    res.send('<h2 style="color:lime;text-align:center;">✅ Bot started/restarted. Check your console logs.<br><a href="/">Go Back</a></h2>');
  } catch (e) {
    res.send(`<h2 style="color:red;text-align:center;">❌ Invalid appstate JSON: ${e.message}<br><a href="/">Go Back</a></h2>`);
  }
});

// Stop bot
app.get('/stop', checkAuth, (req, res) => {
  res.send('<h2 style="color:#f00;text-align:center;">🔴 Stopping bot...</h2>');
  setTimeout(() => process.exit(0), 500);
});

function sendWelcome(api, threadID, addedParticipant) {
  const userID = typeof addedParticipant === 'object'
    ? (addedParticipant.userFbId || addedParticipant.id || '')
    : addedParticipant;
  if (!userID) return;

  const msg = `👋 Welcome to the group, @${userID}! Please read the rules and enjoy!`;
  api.sendMessage(msg, threadID, err => {
    if (err) console.error('Welcome message error:', err);
  });
}

async function lockAllNicknames(api, threadID, lockedNick) {
  api.getThreadInfo(threadID, async (err, info) => {
    if (err || !info || !Array.isArray(info.participantIDs)) return;
    for (const userID of info.participantIDs) {
      api.changeNickname(lockedNick, threadID, userID, nickErr => {
        if (nickErr) console.error(`Nickname set failed for ${userID}:`, nickErr);
      });
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  });
}

function startBot() {
  if (apiInstance) {
    try { apiInstance.logout(); } catch {}
    apiInstance = null;
  }

  const appState = getAppState();
  if (!appState) {
    return console.error('❌ No valid appstate found in file or APPSTATE_JSON env variable.');
  }

  fca.login(appState, (err, api) => {
    if (err) return console.error('❌ Login failed:', err);

    apiInstance = api;
    api.setOptions({ listenEvents: true });

    const currentUserID = api.getCurrentUserID();
    api.getUserInfo(currentUserID, (infoErr, info) => {
      if (!infoErr && info && info[currentUserID]) {
        console.log(`🤖 Logged in as: ${info[currentUserID].name}`);
      }
    });

    api.listenMqtt((listenErr, event) => {
      if (listenErr) return console.error('❌ Listen error:', listenErr);
      if (!event) return;

      const threadID = String(event.threadID || '');
      const senderID = String(event.senderID || '');

      if (bannedUsers.includes(senderID)) return;

      if (event.type === 'message' && event.body) {
        const msg = event.body.trim();

        if (mutedGroups.has(threadID) && senderID !== botConfig.adminID) return;

        if (msg.startsWith(botConfig.prefix)) {
          const args = msg.slice(botConfig.prefix.length).trim().split(/\s+/);
          const command = (args[0] || '').toLowerCase();
          const isAdmin = senderID === botConfig.adminID;

          switch (command) {
            case 'ping':
              api.sendMessage('✅ Pong!', threadID);
              break;
            case 'uptime': {
              const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
              api.sendMessage(`⏱️ Bot uptime: ${uptimeSec} seconds`, threadID);
              break;
            }
            case 'help':
              api.sendMessage(
                `🔧 Commands:
${botConfig.prefix}ping
${botConfig.prefix}uptime
${botConfig.prefix}help
${botConfig.prefix}nicknamelock on <name>
${botConfig.prefix}nicknamelock off
${botConfig.prefix}grouplock on <name>
${botConfig.prefix}grouplock off
${botConfig.prefix}ban <userID>
${botConfig.prefix}unban <userID>
${botConfig.prefix}mute on/off
${botConfig.prefix}rules <text>
${botConfig.prefix}showrules`,
                threadID
              );
              break;
            case 'nicknamelock':
              if (!isAdmin) return api.sendMessage('❌ Sirf admin use kar sakta hai.', threadID);
              if (args[1] === 'on') {
                const nickName = args.slice(2).join(' ');
                if (!nickName) return api.sendMessage('⚠️ Usage: nicknamelock on <nickname>', threadID);
                lockedNicknames[threadID] = nickName;
                saveData();
                lockAllNicknames(api, threadID, nickName);
                api.sendMessage(`✅ Nickname lock enabled: "${nickName}"`, threadID);
              } else if (args[1] === 'off') {
                if (lockedNicknames[threadID]) {
                  delete lockedNicknames[threadID];
                  saveData();
                  api.sendMessage('✅ Nickname lock disabled.', threadID);
                } else {
                  api.sendMessage('ℹ️ Nickname lock already off.', threadID);
                }
              } else {
                api.sendMessage('⚠️ Usage: nicknamelock on/off <nickname>', threadID);
              }
              break;
            case 'grouplock':
              if (!isAdmin) return api.sendMessage('❌ Sirf admin use kar sakta hai.', threadID);
              if (args[1] === 'on') {
                const groupName = args.slice(2).join(' ');
                if (!groupName) return api.sendMessage('⚠️ Usage: grouplock on <name>', threadID);
                lockedGroups[threadID] = groupName;
                saveData();
                api.setTitle(groupName, threadID, titleErr => {
                  if (titleErr) api.sendMessage('❌ Failed to set group name.', threadID);
                  else api.sendMessage(`✅ Group name locked as "${groupName}"`, threadID);
                });
              } else if (args[1] === 'off') {
                if (lockedGroups[threadID]) {
                  delete lockedGroups[threadID];
                  saveData();
                  api.sendMessage('✅ Group name lock disabled.', threadID);
                } else {
                  api.sendMessage('ℹ️ Group name lock already off.', threadID);
                }
              } else {
                api.sendMessage('⚠️ Usage: grouplock on/off <name>', threadID);
              }
              break;
            case 'ban':
              if (!isAdmin) return api.sendMessage('❌ Sirf admin use kar sakta hai.', threadID);
              if (!args[1]) return api.sendMessage('⚠️ Usage: ban <userID>', threadID);
              if (!bannedUsers.includes(args[1])) {
                bannedUsers.push(args[1]);
