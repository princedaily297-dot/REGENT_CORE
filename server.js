
const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const blank = require("./blank");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;
const AUTH_DIR = process.env.AUTH_DIR || "./auth_info";

if (!ADMIN_KEY) {
    throw new Error("ADMIN_KEY environment variable is required.");
}

app.use(express.json({ limit: "10kb" }));
app.use(express.static(__dirname));

const logger = pino({ level: "silent" });

let sock = null;
let authState = null;
let connected = false;
let connecting = false;
let pairingCode = null;
let lastPairRequest = 0;
let lastSend = 0;
let lastOperation = null;

async function connectWhatsApp() {
    if (connecting || connected) return;

    connecting = true;

    try {
        const {
            default: makeWASocket,
            useMultiFileAuthState,
            DisconnectReason
        } = await import("@whiskeysockets/baileys");

        fs.mkdirSync(AUTH_DIR, { recursive: true });

        const { state, saveCreds } =
            await useMultiFileAuthState(AUTH_DIR);

        authState = state;

        sock = makeWASocket({
            auth: state,
            logger,
            browser: ["Blank OS", "Chrome", "1.0.0"],
            markOnlineOnConnect: false,
            syncFullHistory: false
        });

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === "open") {
                connected = true;
                connecting = false;
                pairingCode = null;
                console.log("WhatsApp connected.");
            }

            if (connection === "close") {
                connected = false;
                connecting = false;
                pairingCode = null;
                sock = null;

                const code =
                    lastDisconnect?.error?.output?.statusCode;

                if (code !== DisconnectReason.loggedOut) {
                    setTimeout(connectWhatsApp, 5000);
                } else {
                    console.log("WhatsApp logged out.");
                }
            }
        });

    } catch (error) {
        connecting = false;
        connected = false;
        console.error("WhatsApp error:", error.message);
        setTimeout(connectWhatsApp, 10000);
    }
}

function authenticate(req, res, next) {
    if (req.headers["x-admin-key"] !== ADMIN_KEY) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized."
        });
    }

    next();
}

app.get("/api/status", authenticate, (req, res) => {
    res.json({
        success: true,
        connected,
        connecting,
        pairingCode,
        lastOperation
    });
});

app.post("/api/pair", authenticate, async (req, res) => {
    const phone = String(req.body?.phone || "");

    if (!/^[1-9][0-9]{7,14}$/.test(phone)) {
        return res.status(400).json({
            success: false,
            message: "Enter a valid number with country code, digits only."
        });
    }

    if (connected) {
        return res.status(400).json({
            success: false,
            message: "WhatsApp is already connected."
        });
    }

    if (authState?.creds?.registered) {
        return res.status(409).json({
            success: false,
            message: "An existing WhatsApp session is registered. Log out that session before pairing another account."
        });
    }

    if (!sock || !sock.requestPairingCode) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is still starting. Try again shortly."
        });
    }

    if (Date.now() - lastPairRequest < 60000) {
        return res.status(429).json({
            success: false,
            message: "Wait one minute before requesting another code."
        });
    }

    lastPairRequest = Date.now();

    try {
        const code = await sock.requestPairingCode(phone);

        pairingCode = code;

        res.json({
            success: true,
            pairingCode: code,
            message: "Pairing code generated. Enter it in your own WhatsApp Linked Devices settings."
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Could not generate pairing code: " + error.message
        });
    }
});

app.post("/api/send", authenticate, async (req, res) => {
    const { target, message } = req.body || {};

    if (!connected || !sock) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is not connected."
        });
    }

    if (
        typeof target !== "string" ||
        (!target.endsWith("@g.us") &&
         !target.endsWith("@s.whatsapp.net"))
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid WhatsApp target."
        });
    }

    if (
        typeof message !== "string" ||
        !message.trim() ||
        message.length > 2000
    ) {
        return res.status(400).json({
            success: false,
            message: "Message must contain 1-2000 characters."
        });
    }

    if (Date.now() - lastSend < 5000) {
        return res.status(429).json({
            success: false,
            message: "Please wait five seconds between messages."
        });
    }

    lastSend = Date.now();
    const start = Date.now();

    const result = await blank(sock, target, message);
    const latency = Date.now() - start;

    lastOperation = {
        status: result.status ? "Accepted" : "Failed",
        target,
        latency,
        time: new Date().toISOString(),
        messageId: result.messageId || null
    };

    res.status(result.status ? 200 : 400).json({
        success: result.status,
        message: result.message,
        messageId: result.messageId || null,
        latency,
        time: lastOperation.time
    });
});

app.get("*", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("Blank OS running on port " + PORT);
    connectWhatsApp();
});
  
