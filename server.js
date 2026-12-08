require("dotenv").config();
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const QRCode = require("qrcode");
const Database = require("better-sqlite3");
const { GoogleGenAI } = require("@google/genai");
const { Telegraf } = require("telegraf");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || "nexus_secret_jwt_key_2026";
const rawEncKey = process.env.ENCRYPTION_KEY || "";
const ENC_KEY = /^[0-9a-fA-F]{64}$/.test(rawEncKey)
    ? Buffer.from(rawEncKey, "hex")
    : crypto.createHash("sha256").update(rawEncKey || "nexus_enc_key_2026").digest();

const DEFAULT_GEMINI_KEY = (process.env.DEFAULT_GEMINI_API_KEY || "").trim();
const DEFAULT_GEMINI_MODEL = (process.env.DEFAULT_GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const CUSTOM_TTS_URL = (process.env.CUSTOM_TTS_URL || "").trim();
const PUPPETEER_EXE = (process.env.PUPPETEER_EXECUTABLE_PATH || "").trim();

const DATA_DIR = path.join(__dirname, "data");
const AUTH_DIR = path.join(DATA_DIR, "wa_auth");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

// ── SQLite Database ──────────────────────────────────────────────
const db = new Database(path.join(DATA_DIR, "platform.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    telegram_id TEXT UNIQUE,
    telegram_link_code TEXT,
    gemini_api_key_enc TEXT,
    gemini_model TEXT DEFAULT 'gemini-3.5-flash-lite',
    custom_tts_url TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_key TEXT UNIQUE NOT NULL,
    user_id INTEGER NOT NULL,
    phone_number TEXT NOT NULL,
    status TEXT DEFAULT 'DISCONNECTED',
    qr_code TEXT DEFAULT '',
    pairing_code TEXT DEFAULT '',
    auto_reply INTEGER DEFAULT 1,
    group_reply INTEGER DEFAULT 0,
    voice_reply INTEGER DEFAULT 1,
    messages_sent INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER UNIQUE NOT NULL,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT 'YEAKUB',
    gender TEXT NOT NULL DEFAULT 'Male',
    age TEXT DEFAULT '',
    occupation TEXT DEFAULT 'Android Developer',
    about_me TEXT DEFAULT 'Friendly developer and tech enthusiast.',
    language TEXT DEFAULT 'Bangla',
    talking_style TEXT DEFAULT 'Friendly, Funny, Confident',
    personality_traits TEXT DEFAULT 'Expressive, witty, natural',
    voice_enabled INTEGER DEFAULT 1,
    voice_type TEXT DEFAULT 'Natural Male Voice',
    voice_speed REAL DEFAULT 1.0,
    voice_tone TEXT DEFAULT 'normal',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    peer_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    emotion TEXT DEFAULT 'NORMAL',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
`);

function encryptSecret(plain) {
    if (!plain) return "";
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
    const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptSecret(payload) {
    if (!payload || !payload.includes(":")) return "";
    try {
        const [ivHex, tagHex, encHex] = payload.split(":");
        const decipher = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, Buffer.from(ivHex, "hex"));
        decipher.setAuthTag(Buffer.from(tagHex, "hex"));
        return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
    } catch {
        return "";
    }
}

// ── Emotion, Identity Lock & Personality Engines ─────────────────
const EMOTIONS = {
    HAPPY: { emoji: "😀🥰", hint: "cheerful, warm, happy" },
    SHY: { emoji: "🙈☺️", hint: "shy, sweet, bashful" },
    SAD: { emoji: "🥺😔", hint: "soft, empathetic, sad" },
    ANGRY: { emoji: "😒😤", hint: "playfully angry, firm, dramatic" },
    SURPRISED: { emoji: "😳😮", hint: "surprised, amazed, curious" },
    FUNNY: { emoji: "😂🤣", hint: "funny, teasing, witty" },
    CARING: { emoji: "❤️🫶", hint: "caring, affectionate, supportive" },
    NORMAL: { emoji: "😊", hint: "natural, relaxed, friendly" }
};

function detectEmotion(msg) {
    const t = String(msg || "").toLowerCase();
    if (/(haha|lol|😂|🤣|মজা|হাসি|ফানি|joke|funny|পাগল)/i.test(t)) return "FUNNY";
    if (/(love|miss|care|❤️|🫶|ভালোবাসি|মিস|যত্ন|jan|jaan)/i.test(t)) return "CARING";
    if (/(cute|beautiful|handsome|🙈|☺️|লজ্জা|সুন্দর|কিউট)/i.test(t)) return "SHY";
    if (/(sad|cry|hurt|🥺|😔|কষ্ট|দুঃখ|মন খারাপ|কান্না)/i.test(t)) return "SAD";
    if (/(angry|mad|hate|😒|😤|রাগ|অভিমান|বিরক্ত|বাজে)/i.test(t)) return "ANGRY";
    if (/(what|really|omg|😳|😮|সত্যি|অবাক|কি বলো)/i.test(t)) return "SURPRISED";
    if (/(happy|great|awesome|😀|🥰|খুশি|দারুণ|ভালো আছি)/i.test(t)) return "HAPPY";
    return "NORMAL";
}

function buildSystemPrompt(profile, userMessage, recentReplies) {
    const isFemale = String(profile.gender || "Male").toLowerCase() === "female";
    const emotion = detectEmotion(userMessage);
    const em = EMOTIONS[emotion] || EMOTIONS.NORMAL;

    return {
        emotion,
        prompt: [
            "=== STRICT IDENTITY LOCK ===",
            `Name: ${profile.name}`,
            `Gender: ${isFemale ? "Female" : "Male"}`,
            profile.age ? `Age: ${profile.age}` : "Age: Not specified (DO NOT make up an age; say you prefer not to share it).",
            `Occupation: ${profile.occupation || "Not specified"}`,
            `About Me: ${profile.about_me || "Friendly person"}`,
            `Language: ${profile.language || "Bangla"}`,
            `Talking Style: ${profile.talking_style || "Friendly"}`,
            `Personality Traits: ${profile.personality_traits || "Expressive"}`,
            "",
            "RULES:",
            "- Do NOT mention being an AI or bot unless directly asked if you are an AI/bot.",
            `- Name asked -> '${profile.name}'. Occupation asked -> '${profile.occupation}'. About asked -> '${profile.about_me}'.`,
            "- Never invent personal facts not in profile, and never switch persona/name/gender on your own.",
            isFemale
                ? "- Speak with a sweet, natural feminine voice/tone and expressions (shyness, playful annoyance, warmth)."
                : "- Speak with a friendly, confident, natural masculine tone and expressions (humor, light teasing, care).",
            `Detected Emotion: ${emotion} (${em.hint}) — matching emojis: ${em.emoji}`,
            recentReplies.length ? `Avoid repeating recent replies: ${recentReplies.join(" | ")}` : "",
            "Keep replies concise (1-3 short sentences) for natural chat and voice output."
        ].filter(Boolean).join("\n")
    };
}

async function generateAIReply({ userId, sessionId, peerId, userMessage }) {
    const userRow = db.prepare("SELECT gemini_api_key_enc, gemini_model FROM users WHERE id = ?").get(userId);
    const profile = db.prepare("SELECT * FROM profiles WHERE session_id = ? AND user_id = ?").get(sessionId, userId);
    if (!profile) throw new Error("Profile not found");

    const apiKey = (userRow && decryptSecret(userRow.gemini_api_key_enc)) || DEFAULT_GEMINI_KEY;
    const model = (userRow && userRow.gemini_model) || DEFAULT_GEMINI_MODEL || "gemini-3.5-flash-lite";
    if (!apiKey) return { text: "⚠️ Gemini API Key সেট করা নেই।", emotion: "NORMAL", profile };

    const history = db.prepare(`
        SELECT role, content FROM chat_history
        WHERE session_id = ? AND user_id = ? AND peer_id = ?
        ORDER BY id DESC LIMIT 12
    `).all(sessionId, userId, peerId).reverse();

    const recentReplies = history.filter((h) => h.role === "model").map((h) => h.content).slice(-4);
    const { emotion, prompt } = buildSystemPrompt(profile, userMessage, recentReplies);

    const ai = new GoogleGenAI({ apiKey });
    const res = await ai.models.generateContent({
        model,
        contents: [
            ...history.map((h) => ({ role: h.role === "model" ? "model" : "user", parts: [{ text: h.content }] })),
            { role: "user", parts: [{ text: userMessage }] }
        ],
        config: { systemInstruction: prompt }
    });

    const text = String(res && res.text ? res.text : "").trim() || "হ্যাঁ, বলো! 😊";
    db.prepare("INSERT INTO chat_history (session_id, user_id, peer_id, role, content, emotion) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, userId, peerId, "user", userMessage, emotion);
    db.prepare("INSERT INTO chat_history (session_id, user_id, peer_id, role, content, emotion) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, userId, peerId, "model", text, emotion);

    return { text, emotion, profile };
}

// ── Voice Engine ─────────────────────────────────────────────────
async function synthesizeVoice({ text, profile, customTtsUrl }) {
    const clean = String(text || "")
        .replace(/[*_`~#>-]/g, " ")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 400);
    if (!clean) return null;

    const isFemale = String(profile.gender || "Male").toLowerCase() === "female";
    const lang = /[\u0980-\u09FF]/.test(clean) ? "bn" : (String(profile.language || "").toLowerCase().includes("english") ? "en" : "bn");
    const ttsUrl = (customTtsUrl || CUSTOM_TTS_URL || "").trim();

    if (ttsUrl) {
        try {
            const r = await axios.post(ttsUrl, {
                text: clean,
                gender: isFemale ? "female" : "male",
                voice: profile.voice_type,
                language: lang,
                speed: Number(profile.voice_speed || 1.0),
                tone: profile.voice_tone || "normal"
            }, { responseType: "arraybuffer", timeout: 25000 });
            const buf = Buffer.from(r.data);
            if (buf.length > 100) return { buffer: buf, mimetype: r.headers["content-type"] || "audio/mp3" };
        } catch {}
    }

    try {
        const words = clean.split(/\s+/);
        const chunks = [];
        let cur = "";
        for (const w of words) {
            const next = cur ? `${cur} ${w}` : w;
            if (next.length > 175) { if (cur) chunks.push(cur); cur = w.slice(0, 175); }
            else cur = next;
        }
        if (cur) chunks.push(cur);

        const parts = [];
        for (const ch of chunks.slice(0, 4)) {
            const r = await axios.get("https://translate.google.com/translate_tts", {
                params: { ie: "UTF-8", client: "tw-ob", tl: lang, q: ch },
                headers: { "User-Agent": "Mozilla/5.0" },
                responseType: "arraybuffer",
                timeout: 15000
            });
            if (Buffer.from(r.data).length > 0) parts.push(Buffer.from(r.data));
        }
        return parts.length ? { buffer: Buffer.concat(parts), mimetype: "audio/mp3" } : null;
    } catch {
        return null;
    }
}

// ── WhatsApp Web.js Manager ──────────────────────────────────────
const waClients = new Map();
let tgNotifier = null;

async function startWhatsAppSession(sessionKey, options = {}) {
    const session = db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(sessionKey);
    if (!session) throw new Error("Session not found");

    if (waClients.has(sessionKey)) {
        try { await waClients.get(sessionKey).destroy(); } catch {}
        waClients.delete(sessionKey);
    }

    db.prepare("UPDATE sessions SET status = 'INITIALIZING', qr_code = '', pairing_code = '' WHERE session_key = ?").run(sessionKey);

    const pupCfg = { headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] };
    if (PUPPETEER_EXE) pupCfg.executablePath = PUPPETEER_EXE;

    const client = new Client({
        authStrategy: new LocalAuth({ clientId: sessionKey, dataPath: AUTH_DIR }),
        puppeteer: pupCfg
    });
    waClients.set(sessionKey, client);
    let codeSent = false;

    client.on("qr", async (qr) => {
        const qrUrl = await QRCode.toDataURL(qr);
        db.prepare("UPDATE sessions SET status = 'PAIRING', qr_code = ? WHERE session_key = ?").run(qrUrl, sessionKey);
        if (options.usePairingCode && !codeSent && session.phone_number) {
            codeSent = true;
            const cleanNum = session.phone_number.replace(/\D/g, "");
            if (typeof client.requestPairingCode === "function" && cleanNum.length >= 8) {
                const code = await client.requestPairingCode(cleanNum);
                db.prepare("UPDATE sessions SET pairing_code = ? WHERE session_key = ?").run(code, sessionKey);
                if (tgNotifier) tgNotifier(session.user_id, `🔐 Pairing Code (${session.phone_number}): \`${code}\``);
            }
        }
    });

    client.on("ready", () => {
        db.prepare("UPDATE sessions SET status = 'CONNECTED', qr_code = '', pairing_code = '' WHERE session_key = ?").run(sessionKey);
        if (tgNotifier) tgNotifier(session.user_id, `✅ WhatsApp Connected: ${session.phone_number}`);
    });

    client.on("disconnected", () => {
        db.prepare("UPDATE sessions SET status = 'DISCONNECTED', qr_code = '', pairing_code = '' WHERE session_key = ?").run(sessionKey);
        waClients.delete(sessionKey);
    });

    client.on("message", async (msg) => {
        if (!msg || msg.fromMe || !msg.body || msg.from === "status@broadcast") return;
        const curSession = db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(sessionKey);
        if (!curSession || !curSession.auto_reply) return;
        if (msg.from.endsWith("@g.us") && !curSession.group_reply) return;

        const body = String(msg.body || "").trim();
        if (!body || body.startsWith("!") || body.startsWith(".")) return;

        const chat = await msg.getChat();
        await chat.sendStateTyping().catch(() => {});
        const aiRes = await generateAIReply({
            userId: curSession.user_id,
            sessionId: curSession.id,
            peerId: msg.from,
            userMessage: body
        });

        const uRow = db.prepare("SELECT custom_tts_url FROM users WHERE id = ?").get(curSession.user_id);
        if (curSession.voice_reply && aiRes.profile.voice_enabled) {
            await chat.sendStateRecording().catch(() => {});
            const vObj = await synthesizeVoice({
                text: aiRes.text,
                profile: aiRes.profile,
                customTtsUrl: uRow ? uRow.custom_tts_url : ""
            });
            if (vObj && vObj.buffer) {
                await client.sendMessage(msg.from, new MessageMedia(vObj.mimetype, vObj.buffer.toString("base64"), "voice.mp3"), { sendAudioAsVoice: true });
                db.prepare("UPDATE sessions SET messages_sent = messages_sent + 1 WHERE id = ?").run(curSession.id);
                return;
            }
        }

        await msg.reply(aiRes.text);
        db.prepare("UPDATE sessions SET messages_sent = messages_sent + 1 WHERE id = ?").run(curSession.id);
    });

    client.initialize().catch(() => {
        db.prepare("UPDATE sessions SET status = 'ERROR' WHERE session_key = ?").run(sessionKey);
        waClients.delete(sessionKey);
    });

    return db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(sessionKey);
}

async function stopWhatsAppSession(sessionKey, wipe = false) {
    if (waClients.has(sessionKey)) {
        try { await waClients.get(sessionKey).destroy(); } catch {}
        waClients.delete(sessionKey);
    }
    db.prepare("UPDATE sessions SET status = 'DISCONNECTED', qr_code = '', pairing_code = '' WHERE session_key = ?").run(sessionKey);
    if (wipe) {
        const folder = path.join(AUTH_DIR, `session-${sessionKey}`);
        if (fs.existsSync(folder)) fs.rmSync(folder, { recursive: true, force: true });
    }
}

// ── Telegram Bot Controller ──────────────────────────────────────
function startTelegramBot() {
    if (!TELEGRAM_BOT_TOKEN) return;
    const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

    tgNotifier = async (userId, text) => {
        const u = db.prepare("SELECT telegram_id FROM users WHERE id = ?").get(userId);
        if (u && u.telegram_id) await bot.telegram.sendMessage(u.telegram_id, text, { parse_mode: "Markdown" }).catch(() => {});
    };

    const getUser = (ctx) => db.prepare("SELECT * FROM users WHERE telegram_id = ?").get(String(ctx.from.id));

    bot.start((ctx) => {
        const code = (ctx.startPayload || "").trim();
        if (code) {
            const u = db.prepare("SELECT * FROM users WHERE telegram_link_code = ?").get(code);
            if (u) {
                db.prepare("UPDATE users SET telegram_id = ?, telegram_link_code = NULL WHERE id = ?").run(String(ctx.from.id), u.id);
                return ctx.reply(`✅ Linked with *${u.username}*!`, { parse_mode: "Markdown" });
            }
        }
        return ctx.reply("Commands: /link <code>, /pair <num>, /mypair, /sessions, /disconnect <id>, /profile, /settings <id> on|off, /voice <id> on|off, /help");
    });

    bot.command("link", (ctx) => {
        const code = (ctx.message.text.split(/\s+/)[1] || "").trim();
        const u = db.prepare("SELECT * FROM users WHERE telegram_link_code = ?").get(code);
        if (!u) return ctx.reply("❌ Invalid code.");
        db.prepare("UPDATE users SET telegram_id = ?, telegram_link_code = NULL WHERE id = ?").run(String(ctx.from.id), u.id);
        return ctx.reply(`✅ Linked with *${u.username}*!`, { parse_mode: "Markdown" });
    });

    bot.command("pair", async (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first via /link <code>.");
        const num = (ctx.message.text.split(/\s+/)[1] || "").replace(/\D/g, "");
        if (num.length < 8) return ctx.reply("Usage: /pair 88017XXXXXXXX");

        let s = db.prepare("SELECT * FROM sessions WHERE user_id = ? AND phone_number = ?").get(u.id, num);
        if (!s) {
            const key = `u${u.id}_${crypto.randomBytes(4).toString("hex")}`;
            const info = db.prepare("INSERT INTO sessions (session_key, user_id, phone_number) VALUES (?, ?, ?)").run(key, u.id, num);
            db.prepare("INSERT INTO profiles (session_id, user_id, name) VALUES (?, ?, ?)").run(info.lastInsertRowid, u.id, u.username.toUpperCase());
            s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(info.lastInsertRowid);
        }
        await ctx.reply(`⏳ Pairing *${num}*...`, { parse_mode: "Markdown" });
        await startWhatsAppSession(s.session_key, { usePairingCode: true });
    });

    bot.command(["mypair", "sessions"], (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first.");
        const list = db.prepare("SELECT s.*, p.name, p.gender FROM sessions s LEFT JOIN profiles p ON p.session_id = s.id WHERE s.user_id = ?").all(u.id);
        if (!list.length) return ctx.reply("No sessions found.");
        return ctx.reply(list.map((s) => `ID: ${s.id} | ${s.phone_number} | ${s.status} | ${s.name} (${s.gender})`).join("\n"));
    });

    bot.command("disconnect", async (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first.");
        const id = Number(ctx.message.text.split(/\s+/)[1]);
        const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").get(id, u.id);
        if (!s) return ctx.reply("❌ Session not found.");
        await stopWhatsAppSession(s.session_key, false);
        return ctx.reply(`🔌 Disconnected ${s.phone_number}`);
    });

    bot.command("profile", (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first.");
        const rows = db.prepare("SELECT s.phone_number, p.* FROM profiles p JOIN sessions s ON s.id = p.session_id WHERE p.user_id = ?").all(u.id);
        return ctx.reply(rows.map((p) => `${p.phone_number}: ${p.name} (${p.gender}) - ${p.occupation} | Voice: ${p.voice_type}`).join("\n") || "No profiles.");
    });

    bot.command("settings", (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first.");
        const [, idStr, state] = ctx.message.text.trim().split(/\s+/);
        const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").get(Number(idStr), u.id);
        if (!s || !["on", "off"].includes((state || "").toLowerCase())) return ctx.reply("Usage: /settings <id> on|off");
        db.prepare("UPDATE sessions SET auto_reply = ? WHERE id = ?").run(state.toLowerCase() === "on" ? 1 : 0, s.id);
        return ctx.reply(`✅ Auto Reply ${state.toUpperCase()} for ${s.phone_number}`);
    });

    bot.command("voice", (ctx) => {
        const u = getUser(ctx);
        if (!u) return ctx.reply("⚠️ Link account first.");
        const [, idStr, state] = ctx.message.text.trim().split(/\s+/);
        const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").get(Number(idStr), u.id);
        if (!s || !["on", "off"].includes((state || "").toLowerCase())) return ctx.reply("Usage: /voice <id> on|off");
        db.prepare("UPDATE sessions SET voice_reply = ? WHERE id = ?").run(state.toLowerCase() === "on" ? 1 : 0, s.id);
        return ctx.reply(`🎙️ Voice Reply ${state.toUpperCase()} for ${s.phone_number}`);
    });

    bot.help((ctx) => ctx.reply("/start, /link <code>, /pair <num>, /mypair, /sessions, /disconnect <id>, /profile, /settings <id> on|off, /voice <id> on|off"));
    bot.catch(() => {});
    bot.launch({ dropPendingUpdates: true }).catch(() => {});
}

// ── Express Web Server & Auth API ────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const pairLimit = rateLimit({ windowMs: 60000, max: 12 });

function auth(req, res, next) {
    const hdr = req.headers.authorization || "";
    const tok = hdr.startsWith("Bearer ") ? hdr.slice(7) : null;
    if (!tok) return res.status(401).json({ error: "Unauthorized" });
    try {
        const p = jwt.verify(tok, JWT_SECRET);
        const u = db.prepare("SELECT id, username, email, telegram_id, telegram_link_code, gemini_model, custom_tts_url FROM users WHERE id = ?").get(p.userId);
        if (!u) return res.status(401).json({ error: "Unauthorized" });
        req.user = u;
        next();
    } catch {
        return res.status(403).json({ error: "Invalid token" });
    }
}

app.post("/api/auth/register", async (req, res) => {
    try {
        const { username, email, password } = req.body;
        if (!username || !email || !password || password.length < 6) return res.status(400).json({ error: "Invalid fields" });
        const hash = await bcrypt.hash(password, 10);
        const code = crypto.randomBytes(4).toString("hex").toUpperCase();
        const info = db.prepare("INSERT INTO users (username, email, password_hash, telegram_link_code) VALUES (?, ?, ?, ?)").run(username.trim(), email.trim().toLowerCase(), hash, code);
        res.json({ token: jwt.sign({ userId: info.lastInsertRowid }, JWT_SECRET, { expiresIn: "7d" }) });
    } catch {
        res.status(409).json({ error: "User already exists" });
    }
});

app.post("/api/auth/login", async (req, res) => {
    const { email, password } = req.body;
    const u = db.prepare("SELECT * FROM users WHERE email = ?").get(String(email || "").trim().toLowerCase());
    if (!u || !(await bcrypt.compare(String(password || ""), u.password_hash))) return res.status(401).json({ error: "Invalid credentials" });
    res.json({ token: jwt.sign({ userId: u.id }, JWT_SECRET, { expiresIn: "7d" }) });
});

app.get("/api/me", auth, (req, res) => {
    const st = db.prepare("SELECT COUNT(*) total_s, SUM(CASE WHEN status='CONNECTED' THEN 1 ELSE 0 END) active_s, COALESCE(SUM(messages_sent),0) msgs FROM sessions WHERE user_id = ?").get(req.user.id);
    const hc = db.prepare("SELECT COUNT(*) cnt FROM chat_history WHERE user_id = ?").get(req.user.id);
    res.json({ user: req.user, stats: { totalSessions: st.total_s || 0, activeSessions: st.active_s || 0, totalMessages: st.msgs || 0, chatLogs: hc.cnt || 0 } });
});

app.post("/api/me/telegram-code", auth, (req, res) => {
    const code = crypto.randomBytes(4).toString("hex").toUpperCase();
    db.prepare("UPDATE users SET telegram_link_code = ? WHERE id = ?").run(code, req.user.id);
    res.json({ telegram_link_code: code });
});

app.post("/api/me/api-config", auth, (req, res) => {
    const { geminiApiKey, geminiModel, customTtsUrl } = req.body;
    if (geminiApiKey && geminiApiKey.trim()) db.prepare("UPDATE users SET gemini_api_key_enc = ? WHERE id = ?").run(encryptSecret(geminiApiKey.trim()), req.user.id);
    if (geminiModel) db.prepare("UPDATE users SET gemini_model = ? WHERE id = ?").run(geminiModel.trim(), req.user.id);
    if (customTtsUrl !== undefined) db.prepare("UPDATE users SET custom_tts_url = ? WHERE id = ?").run(String(customTtsUrl).trim(), req.user.id);
    res.json({ success: true });
});

app.get("/api/sessions", auth, (req, res) => {
    const sessions = db.prepare("SELECT s.*, p.name profile_name, p.gender, p.voice_type FROM sessions s LEFT JOIN profiles p ON p.session_id = s.id WHERE s.user_id = ? ORDER BY s.id DESC").all(req.user.id);
    res.json({ sessions });
});

app.post("/api/sessions/pair", auth, pairLimit, async (req, res) => {
    try {
        const num = String(req.body.phoneNumber || "").replace(/\D/g, "");
        if (num.length < 8) return res.status(400).json({ error: "Invalid phone number" });
        let s = db.prepare("SELECT * FROM sessions WHERE user_id = ? AND phone_number = ?").get(req.user.id, num);
        if (!s) {
            const key = `u${req.user.id}_${crypto.randomBytes(4).toString("hex")}`;
            const info = db.prepare("INSERT INTO sessions (session_key, user_id, phone_number) VALUES (?, ?, ?)").run(key, req.user.id, num);
            db.prepare("INSERT INTO profiles (session_id, user_id, name) VALUES (?, ?, ?)").run(info.lastInsertRowid, req.user.id, req.user.username.toUpperCase());
            s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(info.lastInsertRowid);
        }
        const updated = await startWhatsAppSession(s.session_key, { usePairingCode: Boolean(req.body.usePairingCode) });
        res.json({ session: updated });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post("/api/sessions/:id/toggle", auth, (req, res) => {
    const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").get(req.params.id, req.user.id);
    if (!s) return res.status(404).json({ error: "Not found" });
    const { auto_reply, group_reply, voice_reply } = req.body;
    db.prepare("UPDATE sessions SET auto_reply=COALESCE(?,auto_reply), group_reply=COALESCE(?,group_reply), voice_reply=COALESCE(?,voice_reply) WHERE id=?")
        .run(auto_reply !== undefined ? (auto_reply ? 1 : 0) : null, group_reply !== undefined ? (group_reply ? 1 : 0) : null, voice_reply !== undefined ? (voice_reply ? 1 : 0) : null, s.id);
    res.json({ success: true });
});

app.post("/api/sessions/:id/action", auth, async (req, res) => {
    const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").get(req.params.id, req.user.id);
    if (!s) return res.status(404).json({ error: "Not found" });
    if (req.body.action === "reconnect" || req.body.action === "start") await startWhatsAppSession(s.session_key);
    else if (req.body.action === "disconnect" || req.body.action === "stop") await stopWhatsAppSession(s.session_key, false);
    else if (req.body.action === "delete") { await stopWhatsAppSession(s.session_key, true); db.prepare("DELETE FROM sessions WHERE id = ?").run(s.id); }
    res.json({ success: true });
});

app.get("/api/sessions/:id/profile", auth, (req, res) => {
    const profile = db.prepare("SELECT * FROM profiles WHERE session_id = ? AND user_id = ?").get(req.params.id, req.user.id);
    if (!profile) return res.status(404).json({ error: "Not found" });
    res.json({ profile });
});

app.put("/api/sessions/:id/profile", auth, (req, res) => {
    const ex = db.prepare("SELECT * FROM profiles WHERE session_id = ? AND user_id = ?").get(req.params.id, req.user.id);
    if (!ex) return res.status(404).json({ error: "Not found" });
    const b = req.body;
    db.prepare(`
        UPDATE profiles SET name=?, gender=?, age=?, occupation=?, about_me=?, language=?, talking_style=?,
        personality_traits=?, voice_enabled=?, voice_type=?, voice_speed=?, voice_tone=?, updated_at=CURRENT_TIMESTAMP
        WHERE session_id=? AND user_id=?
    `).run(
        String(b.name || ex.name).trim(), b.gender === "Female" ? "Female" : "Male",
        String(b.age ?? ex.age).trim(), String(b.occupation ?? ex.occupation).trim(),
        String(b.about_me ?? ex.about_me).trim(), String(b.language || ex.language).trim(),
        String(b.talking_style ?? ex.talking_style).trim(), String(b.personality_traits ?? ex.personality_traits).trim(),
        b.voice_enabled !== undefined ? (b.voice_enabled ? 1 : 0) : ex.voice_enabled,
        String(b.voice_type || ex.voice_type).trim(), Number(b.voice_speed || ex.voice_speed || 1.0),
        String(b.voice_tone || ex.voice_tone || "normal").trim(), req.params.id, req.user.id
    );
    res.json({ success: true });
});

app.post("/api/voice/preview", auth, async (req, res) => {
    const u = db.prepare("SELECT custom_tts_url FROM users WHERE id = ?").get(req.user.id);
    const v = await synthesizeVoice({ text: req.body.text || "হ্যালো!", profile: req.body, customTtsUrl: u ? u.custom_tts_url : "" });
    if (!v) return res.status(500).json({ error: "Voice failed" });
    res.json({ audioBase64: v.buffer.toString("base64"), mimetype: v.mimetype });
});

app.get("/api/sessions/:id/history", auth, (req, res) => {
    const history = db.prepare("SELECT id, peer_id, role, content, emotion, created_at FROM chat_history WHERE session_id = ? AND user_id = ? ORDER BY id DESC LIMIT 50").all(req.params.id, req.user.id);
    res.json({ history });
});

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

process.on("uncaughtException", (e) => console.error("Uncaught:", e.message));
process.on("unhandledRejection", (r) => console.error("Unhandled:", r));

app.listen(PORT, () => {
    console.log(`🚀 Running on http://localhost:${PORT}`);
    startTelegramBot();
    const active = db.prepare("SELECT session_key FROM sessions WHERE status IN ('CONNECTED','PAIRING')").all();
    active.forEach((row) => startWhatsAppSession(row.session_key).catch(() => {}));
});
