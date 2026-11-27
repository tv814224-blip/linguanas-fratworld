require('dotenv').config();
const express = require('express');
const path = require('path');
const { MongoClient } = require('mongodb');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const MONGODB_URI = process.env.MONGODB_URI;

const ROLE_ACCESS = '1575631585322209301';
const ROLE_LEAD   = '1575630936710713465';
const ROLE_RIGHT  = '1575631114519969863';
const ROLE_LEFT   = '1575631243037638756';

const INITIAL_DATA = {
  stats: { dirtyMoney: 89823, cleanMoney: 0, memberCount: 2 },
  messages: [],
  partners: [],
  announcements: []
};

const sseClients = new Set();
let stateCollection;

async function initDb() {
  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI manquant dans les variables d’environnement');
  }
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db('linguanas');
  stateCollection = db.collection('portal_state');

  const existing = await stateCollection.findOne({ _id: 'main' });
  if (!existing) {
    await stateCollection.insertOne({ _id: 'main', ...INITIAL_DATA });
  }
}

async function loadData() {
  const doc = await stateCollection.findOne({ _id: 'main' });
  if (!doc) return { ...INITIAL_DATA };
  const { _id, ...rest } = doc;
  return {
    stats: rest.stats || { ...INITIAL_DATA.stats },
    messages: Array.isArray(rest.messages) ? rest.messages : [],
    partners: Array.isArray(rest.partners) ? rest.partners : [],
    announcements: Array.isArray(rest.announcements) ? rest.announcements : []
  };
}

async function saveData(data) {
  await stateCollection.updateOne(
    { _id: 'main' },
    {
      $set: {
        stats: data.stats,
        messages: data.messages,
        partners: data.partners,
        announcements: data.announcements
      }
    },
    { upsert: true }
  );
}

function broadcast(eventName, payload) {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    res.write(chunk);
  }
}

// 1. Redirection vers Discord OAuth2
app.get('/auth/discord', (req, res) => {
  const redirectUri = encodeURIComponent(`${BASE_URL}/auth/discord/callback`);
  const url = `https://discord.com/api/oauth2/authorize?client_id=${process.env.DISCORD_CLIENT_ID}&redirect_uri=${redirectUri}&response_type=code&scope=identify`;
  res.redirect(url);
});

// 2. Retour Discord + Vérification des rôles via le Bot
app.get('/auth/discord/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.redirect('/?auth=denied');

  try {
    const redirectUri = `${BASE_URL}/auth/discord/callback`;

    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.redirect('/?auth=denied');

    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const user = await userRes.json();
    if (!user.id) return res.redirect('/?auth=denied');

    const memberRes = await fetch(
      `https://discord.com/api/guilds/${process.env.DISCORD_GUILD_ID}/members/${user.id}`,
      { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` } }
    );
    if (!memberRes.ok) return res.redirect('/?auth=denied');

    const member = await memberRes.json();
    const roles = Array.isArray(member.roles) ? member.roles : [];

    if (!roles.includes(ROLE_ACCESS)) {
      return res.redirect('/?auth=denied');
    }

    let roleKey = 'member';
    if (roles.includes(ROLE_LEAD)) roleKey = 'lead';
    else if (roles.includes(ROLE_RIGHT)) roleKey = 'right';
    else if (roles.includes(ROLE_LEFT)) roleKey = 'left';

    const displayName = member.nick || user.global_name || user.username || 'Membre';
    const params = new URLSearchParams({
      auth: 'ok',
      role: roleKey,
      username: displayName
    });

    res.redirect(`/?${params.toString()}`);
  } catch (err) {
    console.error('Erreur OAuth Discord :', err);
    res.redirect('/?auth=denied');
  }
});

// 3. Flux temps réel (SSE)
app.get('/api/events', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const currentData = await loadData();
  res.write(`event: init\ndata: ${JSON.stringify(currentData)}\n\n`);

  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// 4. Mise à jour des stats (Lead)
app.post('/api/state', async (req, res) => {
  const data = await loadData();
  if (req.body.stats) {
    data.stats = {
      dirtyMoney: Number(req.body.stats.dirtyMoney) || 0,
      cleanMoney: Number(req.body.stats.cleanMoney) || 0,
      memberCount: Number(req.body.stats.memberCount) || 0
    };
  }
  await saveData(data);
  broadcast('state', data);
  res.json({ ok: true });
});

// 5. Messages
app.post('/api/messages', async (req, res) => {
  const data = await loadData();
  data.messages.push(req.body);
  await saveData(data);
  broadcast('message', req.body);
  res.json({ ok: true });
});

// 6. Partenaires
app.post('/api/partners', async (req, res) => {
  const data = await loadData();
  if (Array.isArray(req.body.partners)) {
    data.partners = req.body.partners;
  }
  await saveData(data);
  broadcast('partners', data.partners);
  res.json({ ok: true });
});

// 7. Annonces
app.post('/api/announcements', async (req, res) => {
  const data = await loadData();
  if (Array.isArray(req.body.announcements)) {
    data.announcements = req.body.announcements;
  }
  await saveData(data);
  broadcast('announcements', data.announcements);
  res.json({ ok: true });
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Serveur Les Linguanas actif sur ${BASE_URL}`);
    });
  })
  .catch((err) => {
    console.error('Erreur connexion MongoDB :', err);
    process.exit(1);
  });