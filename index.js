\/**
 * index.js
 * Final Render-safe polling version with proper session handling.
 *
 * Required env vars on Render:
 *   BOT_TOKEN  - (string) your Telegram bot token (required)
 *   CHANNEL_ID - (number) channel id like -1001234567890 (optional; set if you want auto-posting)
 *   BOT_URL    - (string) optional, used only if you want the process to ping an external URL
 *
 * Uses: telegraf, sqlite3, escape-html, express
 */

const { Telegraf, Markup, session } = require('telegraf');
const sqlite3 = require('sqlite3').verbose();
const escapeHTML = require('escape-html');
const express = require('express');

// ---------- CONFIG ----------
const API_TOKEN = process.env.BOT_TOKEN;
const RAW_CHANNEL_ID = process.env.CHANNEL_ID;
const CHANNEL_ID = (typeof RAW_CHANNEL_ID !== 'undefined' && RAW_CHANNEL_ID !== null && RAW_CHANNEL_ID !== '') ? parseInt(RAW_CHANNEL_ID, 10) : null;
const BOT_URL = process.env.BOT_URL || null; // optional, only used by pinger
const CONFESSION_NAME = "EAU Confession";
const CONFESSION_COOLDOWN = 30; // seconds
const COMMENT_COOLDOWN = 10; // seconds

if (!API_TOKEN) {
  console.error("ERROR: BOT_TOKEN env var is required. Set BOT_TOKEN in Render environment variables.");
  process.exit(1);
}
if (!CHANNEL_ID) {
  console.warn("WARNING: CHANNEL_ID not set or invalid. The bot will still run but will not auto-post to a channel until CHANNEL_ID is set.");
}

const BAD_WORDS = new Set(["badword1","badword2","fuck","shit","bitch","asshole"]);
const AVATAR_EMOJIS = ["🗿","👤","👽","🤖","👻","🦊","🐼","🐵","🐥","🦄","😺","😎","🫥","🪄","🧋"];

// ---------- DB ----------
const DB_PATH = 'eaubot.db';
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error("Failed to open DB:", err);
});

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS confessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    channel_message_id INTEGER,
    author_id INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    confession_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    avatar TEXT,
    timestamp INTEGER NOT NULL
  )`);
});

// ---------- Helpers ----------
let lastConfession = {}; // user_id -> timestamp
let lastComment = {};    // user_id -> timestamp

function checkProfanity(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  for (const w of BAD_WORDS) if (t.includes(w)) return true;
  return false;
}

function formatConfessionMessage(conf_id, text) {
  return `👀 <b>${CONFESSION_NAME} #${conf_id}</b>\n\n${escapeHTML(text)}\n\n#Other`;
}

function buildChannelKeyboard(conf_id, comment_count, bot_username) {
  const view_url = `https://t.me/${bot_username}?start=view_${conf_id}`;
  const add_url = `https://t.me/${bot_username}?start=add_${conf_id}`;
  return Markup.inlineKeyboard([
    [Markup.button.url(`👀 Browse Comments (${comment_count})`, view_url)],
    [Markup.button.url("➕ Add Comment", add_url)]
  ]);
}

function buildCommentPageKeyboard(conf_id, page, total_pages, bot_username) {
  const buttons = [];
  const row = [];
  if (page > 1) row.push(Markup.button.callback("⬅️ Prev", `page:${conf_id}:${page-1}`));
  if (page < total_pages) row.push(Markup.button.callback("Next ➡️", `page:${conf_id}:${page+1}`));
  if (row.length) buttons.push(row);
  buttons.push([Markup.button.url("➕ Add Comment", `https://t.me/${bot_username}?start=add_${conf_id}`)]);
  return Markup.inlineKeyboard(buttons);
}

const topMenu = Markup.keyboard([["📝 Confess"], ["👀 Browse Confessions"]]).resize();

// ---------- Bot ----------
const bot = new Telegraf(API_TOKEN);

// --- ensure ctx.session always exists and has our fields
bot.use(session({
  defaultSession: () => ({
    addComment: null,
    // you can add other session fields here if needed
  })
}));

bot.use((ctx, next) => {
  // guard: ensure session object exists (redundant with defaultSession but safe)
  if (!ctx.session) ctx.session = { addComment: null };
  return next();
});

let BOT_USERNAME = "";

// ---------- Start Command ----------
bot.start(async (ctx) => {
  // try to populate BOT_USERNAME if not set
  try {
    const me = await ctx.telegram.getMe();
    BOT_USERNAME = me && me.username ? me.username : BOT_USERNAME;
  } catch (e) {
    // ignore
  }

  const args = ctx.startPayload;
  await ctx.reply("Welcome to EAU Confessions — send an anonymous confession and I'll post it.", topMenu);

  if (args) {
    if (args.startsWith("view_")) {
      try {
        const conf_id = parseInt(args.split("_")[1], 10);
        if (!isNaN(conf_id)) return sendCommentsPage(ctx, conf_id, 1);
      } catch (e) { /* ignore parse errors */ }
    }
    if (args.startsWith("add_")) {
      try {
        const conf_id = parseInt(args.split("_")[1], 10);
        if (!isNaN(conf_id)) {
          ctx.session.addComment = { confession_id: conf_id };
          return ctx.reply("Send your comment:");
        }
      } catch (e) { /* ignore */ }
    }
  }
});

bot.command("help", (ctx) => ctx.reply("Use the buttons in the channel to interact with confessions."));

bot.hears("📝 Confess", (ctx) => ctx.reply("Send your confession now.", { reply_markup: { remove_keyboard: true } }));
bot.hears("👀 Browse Confessions", (ctx) => {
  ctx.reply("Browse confessions:", { reply_markup: { remove_keyboard: true } });
  ctx.reply("https://t.me/eauvents");
});

// ---------- Receive Confession or Comment ----------
bot.on('text', async (ctx) => {
  const uid = ctx.from && ctx.from.id;
  const now = Math.floor(Date.now()/1000);

  if (!uid) return; // unexpected

  // If user is in addComment flow, handle that first
  if (ctx.session && ctx.session.addComment) {
    return processComment(ctx);
  }

  const last = lastConfession[uid] || 0;
  if (now - last < CONFESSION_COOLDOWN) {
    return ctx.reply(`Wait ${CONFESSION_COOLDOWN - (now - last)}s before sending another confession.`);
  }

  const text = (ctx.message && ctx.message.text) ? ctx.message.text.trim() : "";
  if (!text) return ctx.reply("Empty confession.");
  if (checkProfanity(text)) return ctx.reply("Your confession contains banned words.");

  db.run("INSERT INTO confessions (text, timestamp, author_id) VALUES (?, ?, ?)", [text, now, uid], function(err) {
    if (err) {
      console.error("DB insert confession error:", err);
      return ctx.reply("Database error.");
    }
    const conf_id = this.lastID;
    const formatted = formatConfessionMessage(conf_id, text);

    // Try post to channel if configured
    if (CHANNEL_ID) {
      ctx.telegram.sendMessage(CHANNEL_ID, formatted, {
        parse_mode: "HTML",
        reply_markup: buildChannelKeyboard(conf_id, 0, BOT_USERNAME || "bot")
      }).then(sent => {
        db.run("UPDATE confessions SET channel_message_id=? WHERE id=?", [sent.message_id, conf_id], (e) => {
          if (e) console.error("Failed to update channel_message_id:", e);
        });
      }).catch(e => {
        console.warn("Could not post to channel:", e && e.description ? e.description : e);
        // continue; don't fail user's flow
      });
    }

    lastConfession[uid] = now;
    ctx.reply(`Posted as ${CONFESSION_NAME} #${conf_id}`);
  });
});

// ---------- Process Comment ----------
async function processComment(ctx) {
  const data = ctx.session && ctx.session.addComment;
  const confession_id = data && data.confession_id;
  if (!confession_id) {
    ctx.reply("Session expired or invalid confession id.");
    ctx.session.addComment = null;
    return;
  }

  const uid = ctx.from.id;
  const now = Math.floor(Date.now()/1000);
  const last = lastComment[uid] || 0;

  if (now - last < COMMENT_COOLDOWN) {
    ctx.reply(`Wait ${COMMENT_COOLDOWN - (now - last)}s before commenting again.`);
    ctx.session.addComment = null;
    return;
  }

  const text = (ctx.message && ctx.message.text) ? ctx.message.text.trim() : "";
  if (!text) { ctx.reply("Comment canceled."); ctx.session.addComment = null; return; }
  if (checkProfanity(text)) { ctx.reply("Your comment contains banned words."); ctx.session.addComment = null; return; }

  const avatar = AVATAR_EMOJIS[Math.floor(Math.random()*AVATAR_EMOJIS.length)];
  const ts = Math.floor(Date.now()/1000);

  db.run("INSERT INTO comments (confession_id, text, avatar, timestamp) VALUES (?, ?, ?, ?)", [confession_id, text, avatar, ts], (err) => {
    if (err) {
      console.error("DB insert comment error:", err);
      return ctx.reply("DB error adding comment.");
    }

    // Update inline keyboard comment count if channel_message_id exists
    db.get("SELECT channel_message_id FROM confessions WHERE id=?", [confession_id], (err, row) => {
      if (err) console.error("DB select error:", err);
      if (row && row.channel_message_id && CHANNEL_ID) {
        db.get("SELECT COUNT(*) as count FROM comments WHERE confession_id=?", [confession_id], (err, cntRow) => {
          const cnt = (cntRow && cntRow.count) ? cntRow.count : 0;
          ctx.telegram.editMessageReplyMarkup(CHANNEL_ID, row.channel_message_id, undefined,
            buildChannelKeyboard(confession_id, cnt, BOT_USERNAME || "bot")
          ).catch(() => { /* ignore edit failures */ });
        });
      }
    });

    lastComment[uid] = now;
    ctx.reply("Comment added!");
    ctx.session.addComment = null;
  });
}

// ---------- View Comments ----------
function sendCommentsPage(ctx, confession_id, page=1) {
  const PAGE_SIZE = 4;

  db.get("SELECT id, text FROM confessions WHERE id=?", [confession_id], (err, conf) => {
    if (err) {
      console.error("DB select confession error:", err);
      return ctx.reply("Error retrieving confession.");
    }
    if (!conf) return ctx.reply("Confession not found.");

    db.get("SELECT COUNT(*) as total FROM comments WHERE confession_id=?", [confession_id], (err, countRow) => {
      const total = (countRow && countRow.total) ? countRow.total : 0;
      const total_pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      page = Math.max(1, Math.min(page, total_pages));
      const offset = (page - 1) * PAGE_SIZE;

      db.all("SELECT id, text, avatar FROM comments WHERE confession_id=? ORDER BY id DESC LIMIT ? OFFSET ?", [confession_id, PAGE_SIZE, offset], (err, rows) => {
        if (err) {
          console.error("DB select comments error:", err);
          return ctx.reply("Error retrieving comments.");
        }

        let body = `👀 <b>${CONFESSION_NAME} #${confession_id}</b>\n\n${escapeHTML(conf.text)}\n\n`;
        body += `💬 Comments (page ${page}/${total_pages}):\n\n`;

        rows.forEach(r => {
          const snippet = r.text.length <= 250 ? r.text : r.text.slice(0, 247) + "...";
          body += `${r.avatar} <b>Comment #${r.id}</b>\n${escapeHTML(snippet)}\n\n`;
        });

        ctx.replyWithHTML(body, buildCommentPageKeyboard(confession_id, page, total_pages, BOT_USERNAME));
      });
    });
  });
}

// ---------- Callback Handler ----------
bot.on('callback_query', (ctx) => {
  const data = ctx.callbackQuery && ctx.callbackQuery.data;
  if (!data || !data.startsWith("page:")) return ctx.answerCbQuery();
  const [_, conf, pg] = data.split(":");
  ctx.answerCbQuery();
  sendCommentsPage(ctx, parseInt(conf, 10), parseInt(pg, 10));
});

// ---------- START BOT (POLLING) ----------
bot.launch({ drop_pending_updates: true })
  .then(async () => {
    try {
      // try to populate BOT_USERNAME if not already
      const me = await bot.telegram.getMe();
      BOT_USERNAME = me && me.username ? me.username : BOT_USERNAME;
    } catch (e) { /* ignore */ }

    console.log("Bot started using POLLING mode — Render-safe.");
  })
  .catch(err => {
    console.error("Bot failed to start:", err);
    process.exit(1);
  });

// lightweight express ping endpoint so Render health checks can hit it
const app = express();
app.get('/', (req, res) => res.send('EAU Confessions Bot is running (polling mode)'));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Ping server listening on port ${PORT}`));

// ---------- Optional external pinger ----------
if (BOT_URL) {
  setInterval(() => {
    // global fetch is available in Node 18+; use it if available
    const doFetch = (typeof fetch !== 'undefined') ? fetch : null;
    if (doFetch) {
      doFetch(`${BOT_URL}/`).then(() => console.log("Pinged BOT_URL")).catch(() => console.warn("Ping to BOT_URL failed"));
    } else {
      console.warn("No global fetch available; pinger disabled");
    }
  }, 5 * 60 * 1000); // every 5 minutes
} else {
  console.log("BOT_URL not set — external pinger disabled.");
}

// graceful shutdown
process.once('SIGINT', () => {
  console.log("SIGINT received: stopping bot");
  bot.stop('SIGINT').then(() => process.exit(0));
});
process.once('SIGTERM', () => {
  console.log("SIGTERM received: stopping bot");
  bot.stop('SIGTERM').then(() => process.exit(0));
});
