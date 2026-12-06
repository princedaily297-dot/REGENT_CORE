
const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const blank = require("./blank");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || "./auth_info");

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
let pairingInProgress = false;
let loggedOut = false;
let lastPairRequest = 0;
let lastSend = 0;
let lastOperation = null;
let connectionError = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function connectWhatsApp() {
    if (connecting || connected) return sock;

    connecting = true;
    connectionError = null;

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

        const newSock = makeWASocket({
            auth: state,
            logger,
            browser: ["REGENT", "Chrome", "1.0.0"],
            markOnlineOnConnect: false,
            syncFullHistory: false
        });

        sock = newSock;

        newSock.ev.on("creds.update", saveCreds);

        newSock.ev.on("connection.update", async update => {
            const { connection, lastDisconnect } = update;

            if (connection === "open") {
                connected = true;
                connecting = false;
                loggedOut = false;
                pairingCode = null;
                connectionError = null;

                console.log("REGENT WhatsApp connected.");
            }

            if (connection === "close") {
                connected = false;
                connecting = false;
                pairingCode = null;

                const code =
                    lastDisconnect?.error?.output?.statusCode;

                if (code === DisconnectReason.loggedOut) {
                    loggedOut = true;
                    connectionError = "Session logged out.";

                    // Remove only this app's invalid session.
                    fs.rmSync(AUTH_DIR, {
                        recursive: true,
                        force: true
                    });

                    authState = null;
                    sock = null;

                    console.log("REGENT session logged out. Pair again.");
                } else {
                    sock = null;
                    connectionError = "Connection closed.";

                    console.log("REGENT connection closed.");

                    setTimeout(() => {
                        connectWhatsApp().catch(() => {});
                    }, 5000);
                }
            }
        });

        return newSock;

    } catch (error) {
        connecting = false;
        connected = false;
        sock = null;

        connectionError = "Connection initialization failed.";
        console.error("REGENT error:", error.message);

        setTimeout(() => {
            connectWhatsApp().catch(() => {});
        }, 10000);

        throw error;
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
        brand: "REGENT",
        connected,
        connecting,
        pairingCode,
        pairingInProgress,
        loggedOut,
        connectionError,
        lastOperation
    });
});

app.post("/api/pair", authenticate, async (req, res) => {
    const phone = String(req.body?.phone || "").replace(/\D/g, "");

    if (!/^[1-9][0-9]{7,14}$/.test(phone)) {
        return res.status(400).json({
            success: false,
            message: "Enter country code and phone number, digits only."
        });
    }

    if (connected) {
        return res.status(400).json({
            success: false,
            message: "WhatsApp is already connected."
        });
    }

    if (pairingInProgress) {
        return res.status(409).json({
            success: false,
            message: "A pairing request is already running."
        });
    }

    if (Date.now() - lastPairRequest < 60000) {
        return res.status(429).json({
            success: false,
            message: "Wait one minute before requesting another code."
        });
    }

    if (authState?.creds?.registered && !loggedOut) {
        return res.status(409).json({
            success: false,
            message: "An existing session is registered. Log it out from Linked Devices first."
        });
    }

    pairingInProgress = true;
    lastPairRequest = Date.now();

    try {
        if (loggedOut) {
            fs.rmSync(AUTH_DIR, {
                recursive: true,
                force: true
            });

            authState = null;
            sock = null;
            loggedOut = false;
        }

        if (!sock) {
            await connectWhatsApp();
        }

        const currentSock = sock;

        if (!currentSock || !currentSock.requestPairingCode) {
            throw new Error("WhatsApp socket is unavailable.");
        }

        // Allow the WhatsApp connection to initialize.
        await sleep(3000);

        if (sock !== currentSock || connected) {
            throw new Error("Connection changed. Please try again.");
        }

        const code = await currentSock.requestPairingCode(phone);

        pairingCode = code;

        return res.json({
            success: true,
            brand: "REGENT",
            pairingCode: code,
            message: "Enter this code in Linked Devices on your own WhatsApp."
        });

    } catch (error) {
        console.error("Pairing error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Pairing failed. Check the Render logs and try again."
        });

    } finally {
        pairingInProgress = false;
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

    try {
        const result = await blank(sock, target, message);
        const latency = Date.now() - start;

        lastOperation = {
            status: result.status ? "Accepted" : "Failed",
            target,
            latency,
            time: new Date().toISOString(),
            messageId: result.messageId || null
        };

        return res.status(result.status ? 200 : 400).json({
            success: result.status,
            message: result.message,
            messageId: result.messageId || null,
            latency,
            time: lastOperation.time
        });

    } catch (error) {
        console.error("Send error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Message could not be sent."
        });
    }
});

// Website fallback.
app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api/")) {
        return next();
    }

    res.sendFile(path.join(__dirname, "index.html"));
});

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found."
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("REGENT / Blank OS running on port " + PORT);

    connectWhatsApp().catch(() => {});
});
