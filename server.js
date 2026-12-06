const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    delay
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, "auth_session");
const DASHBOARD_KEY = process.env.DASHBOARD_KEY || "";

app.use(express.json());

let sock = null;
let connected = false;
let pairingCode = null;
let lastError = null;
let isConnecting = false;

function authenticate(req, res, next) {
    if (!DASHBOARD_KEY) return next();

    const provided =
        req.headers["x-api-key"] ||
        req.headers["authorization"]?.replace(/^Bearer\s+/i, "") ||
        req.body?.apiKey ||
        req.query?.apiKey;

    if (provided !== DASHBOARD_KEY) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized."
        });
    }
    return next();
}

function extractInviteCode(input) {
    if (typeof input !== "string") return "";
    const trimmed = input.trim();
    if (!trimmed) return "";

    const match = trimmed.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
    if (match && match[1]) return match[1];

    // Allow raw invite code if user pasted only the code
    if (/^[A-Za-z0-9_-]{12,40}$/.test(trimmed)) {
        return trimmed;
    }

    return "";
}

function normalizeTarget(rawTarget) {
    if (typeof rawTarget !== "string") return "";
    const cleaned = rawTarget.trim().replace(/[^\d@a-zA-Z._-]/g, "");
    if (!cleaned) return "";

    if (/^\d{8,15}$/.test(cleaned)) {
        return `${cleaned}@s.whatsapp.net`;
    }
    return cleaned;
}

function isValidRecipient(jid) {
    return (
        typeof jid === "string" &&
        (jid.endsWith("@g.us") || jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid"))
    );
}

async function startWhatsApp() {
    if (isConnecting) return;
    isConnecting = true;
    lastError = null;

    try {
        if (!fs.existsSync(AUTH_DIR)) {
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            logger: pino({ level: "silent" }),
            auth: state,
            printQRInTerminal: false,
            browser: ["C8_CORE", "Chrome", "120.0.0"]
        });

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === "open") {
                connected = true;
                pairingCode = null;
                lastError = null;
                console.log("C8_CORE WhatsApp connected.");
            } else if (connection === "close") {
                connected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.log("C8_CORE connection closed. Code:", statusCode);

                if (statusCode === DisconnectReason.loggedOut) {
                    lastError = "Logged out from WhatsApp. Pair again.";
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                } else {
                    lastError = lastDisconnect?.error?.message || "Connection closed.";
                }

                sock = null;
                if (shouldReconnect) {
                    await delay(3000);
                    isConnecting = false;
                    startWhatsApp();
                    return;
                }
            }
        });
    } catch (err) {
        lastError = err?.message || "Failed to initialize WhatsApp socket.";
        console.error("startWhatsApp error:", err);
    } finally {
        isConnecting = false;
    }
}

// Serve C8_CORE dashboard
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

// Session status
app.get("/api/status", authenticate, (req, res) => {
    res.json({
        success: true,
        connected,
        pairingCode,
        error: lastError,
        user: sock?.user || null
    });
});

// Request 8-digit phone pairing code
app.post("/api/pair", authenticate, async (req, res) => {
    const rawPhone = typeof req.body?.phone === "string" ? req.body.phone : "";
    const phoneNumber = rawPhone.replace(/\D/g, "");

    if (phoneNumber.length < 8 || phoneNumber.length > 15) {
        return res.status(400).json({
            success: false,
            message: "Enter a valid phone number with country code (digits only)."
        });
    }

    if (connected && sock?.user) {
        return res.json({
            success: true,
            alreadyConnected: true,
            message: "WhatsApp is already connected."
        });
    }

    try {
        if (!sock) {
            await startWhatsApp();
            await delay(1500);
        }

        if (!sock || typeof sock.requestPairingCode !== "function") {
            return res.status(503).json({
                success: false,
                message: "Socket not ready for pairing code yet. Try again in a moment."
            });
        }

        const code = await sock.requestPairingCode(phoneNumber);
        pairingCode = code;
        lastError = null;

        return res.json({
            success: true,
            code,
            message: "Pairing code generated."
        });
    } catch (error) {
        lastError = error?.message || "Pairing failed.";
        console.error("Pairing error:", error);
        return res.status(500).json({
            success: false,
            message: lastError
        });
    }
});

// Resolve WhatsApp group invite link to group name & @g.us JID
app.post("/api/lookup-group", authenticate, async (req, res) => {
    const link = req.body?.link;

    if (!connected || !sock) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is not connected."
        });
    }

    const code = extractInviteCode(link);
    if (!code) {
        return res.status(400).json({
            success: false,
            message: "Paste a valid WhatsApp group invite link (https://chat.whatsapp.com/...)."
        });
    }

    try {
        const info = await sock.groupGetInviteInfo(code);
        return res.json({
            success: true,
            jid: info?.id || "",
            name: info?.subject || "Unknown Group",
            size: info?.size ?? null
        });
    } catch (error) {
        console.error("Group lookup error:", error?.message || error);
        return res.status(400).json({
            success: false,
            message: error?.message || "Could not resolve group from invite link."
        });
    }
});

// Send standard message directly via Baileys socket
app.post("/api/send", authenticate, async (req, res) => {
    const target = normalizeTarget(req.body?.target);
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";

    if (!connected || !sock) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is not connected."
        });
    }

    if (!isValidRecipient(target)) {
        return res.status(400).json({
            success: false,
            message: "Target must be a valid @g.us group JID, @s.whatsapp.net JID, or phone number."
        });
    }

    if (!message || message.length > 2000) {
        return res.status(400).json({
            success: false,
            message: "Message must be between 1 and 2000 characters."
        });
    }

    const start = Date.now();
    try {
        const sent = await sock.sendMessage(target, { text: message });
        const latency = Date.now() - start;

        return res.json({
            success: true,
            message: "Message sent.",
            target,
            messageId: sent?.key?.id || null,
            latency
        });
    } catch (error) {
        console.error("Send error:", error?.message || error);
        return res.status(500).json({
            success: false,
            message: error?.message || "Failed to send message."
        });
    }
});

app.listen(PORT, () => {
    console.log(`C8_CORE server listening on port ${PORT}`);
    startWhatsApp();
});
            
