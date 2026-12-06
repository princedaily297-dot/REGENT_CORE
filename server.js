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
const ADMIN_KEY = process.env.DASHBOARD_KEY || process.env.ADMIN_KEY || "REGENT105";

app.use(express.json());

let sock = null;
let connected = false;
let pairingCode = null;
let pendingPairingPhone = null;
let lastError = null;
let isStarting = false;

function authenticate(req, res, next) {
    if (!ADMIN_KEY) return next();

    const provided =
        req.headers["x-api-key"] ||
        req.headers["authorization"]?.replace(/^Bearer\s+/i, "") ||
        req.body?.apiKey ||
        req.query?.apiKey;

    if (provided !== ADMIN_KEY) {
        return res.status(401).json({
            success: false,
            message: "Invalid admin key."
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

function waitForSocketReady(targetSock, timeoutMs = 8000) {
    return new Promise((resolve) => {
        if (!targetSock) return resolve(false);

        let settled = false;
        const finish = (ready) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                targetSock.ev.off("connection.update", onUpdate);
            } catch {}
            resolve(ready);
        };

        const onUpdate = (update) => {
            if (update?.qr || update?.connection === "open") {
                finish(true);
            } else if (update?.connection === "close") {
                finish(false);
            }
        };

        const timer = setTimeout(() => finish(true), timeoutMs);
        targetSock.ev.on("connection.update", onUpdate);
    });
}

async function initSocket(resetAuth = false) {
    if (isStarting) {
        while (isStarting) {
            await delay(250);
        }
        return sock;
    }

    isStarting = true;
    lastError = null;

    try {
        if (resetAuth && fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
        if (!fs.existsSync(AUTH_DIR)) {
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch {}
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version } = await fetchLatestBaileysVersion();

        const currentSock = makeWASocket({
            version,
            logger: pino({ level: "silent" }),
            auth: state,
            browser: ["Chrome (Linux)", "", ""],
            markOnlineOnConnect: false
        });

        sock = currentSock;
        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", async (update) => {
            if (sock !== currentSock) return;

            const { connection, lastDisconnect } = update;

            if (connection === "open") {
                connected = true;
                pairingCode = null;
                pendingPairingPhone = null;
                lastError = null;
                console.log("C8 CORE connected.");
                return;
            }

            if (connection === "close") {
                connected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;

                if (loggedOut) {
                    pairingCode = null;
                    pendingPairingPhone = null;
                    lastError = "Logged out. Pair again.";
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                    sock = null;
                    return;
                }

                // Do not reset or replace the socket while waiting for the user to enter the code
                if (pendingPairingPhone) {
                    lastError = "Pairing in progress. Enter the code on WhatsApp.";
                    return;
                }

                lastError = lastDisconnect?.error?.message || "Disconnected.";
                sock = null;
                await delay(3000);
                if (!connected && !pendingPairingPhone) {
                    initSocket(false);
                }
            }
        });

        await waitForSocketReady(currentSock, 8000);
        return sock;
    } catch (err) {
        lastError = err?.message || "Failed to initialize socket.";
        console.error("initSocket error:", err);
        return null;
    } finally {
        isStarting = false;
    }
}

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/status", authenticate, (req, res) => {
    res.json({
        success: true,
        connected,
        pairingCode,
        error: lastError,
        user: sock?.user || null
    });
});

app.post("/api/pair", authenticate, async (req, res) => {
    const rawPhone = typeof req.body?.phone === "string" ? req.body.phone : "";
    const phoneNumber = rawPhone.replace(/\D/g, "");

    if (phoneNumber.length < 8 || phoneNumber.length > 15) {
        return res.status(400).json({
            success: false,
            message: "Enter a valid phone number with country code (8-15 digits)."
        });
    }

    if (connected && sock?.user) {
        return res.json({
            success: true,
            alreadyConnected: true,
            message: "Already connected."
        });
    }

    // Reuse existing pairing code if already requested for this number
    if (pendingPairingPhone === phoneNumber && pairingCode && sock) {
        return res.json({
            success: true,
            code: pairingCode,
            message: "Pairing code active."
        });
    }

    try {
        pendingPairingPhone = phoneNumber;
        pairingCode = null;

        const activeSock = await initSocket(true);
        if (!activeSock || typeof activeSock.requestPairingCode !== "function") {
            pendingPairingPhone = null;
            return res.status(503).json({
                success: false,
                message: "Socket not ready. Try again."
            });
        }

        if (activeSock.authState?.creds?.registered) {
            pendingPairingPhone = null;
            return res.json({
                success: true,
                alreadyConnected: true,
                message: "Session already registered."
            });
        }

        const code = await activeSock.requestPairingCode(phoneNumber);
        if (!code) {
            pendingPairingPhone = null;
            return res.status(500).json({
                success: false,
                message: "Failed to generate pairing code."
            });
        }

        pairingCode = code;
        lastError = null;

        return res.json({
            success: true,
            code,
            message: "Pairing code generated."
        });
    } catch (error) {
        pendingPairingPhone = null;
        lastError = error?.message || "Pairing error.";
        console.error("Pairing error:", error);
        return res.status(500).json({
            success: false,
            message: lastError
        });
    }
});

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
            message: "Paste a valid WhatsApp group invite link."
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
            message: error?.message || "Could not resolve group."
        });
    }
});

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
            message: "Enter a valid @g.us group JID, @s.whatsapp.net JID, or phone number."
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
    console.log(`C8 CORE server listening on port ${PORT}`);
    initSocket(false);
});
         
