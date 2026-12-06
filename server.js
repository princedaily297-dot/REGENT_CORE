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

const logger = pino({ level: "warn" });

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
let reconnectTimer = null;

// Pending pairing hook triggered strictly on Baileys `qr` event
let pendingPairPhone = null;
let pendingPairResolve = null;
let pendingPairReject = null;

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function rejectPendingPair(reason) {
    if (pendingPairReject) {
        const reject = pendingPairReject;
        pendingPairPhone = null;
        pendingPairResolve = null;
        pendingPairReject = null;
        reject(new Error(reason));
    }
}

async function connectWhatsApp() {
    if (connecting || connected) return sock;

    clearReconnectTimer();
    connecting = true;
    connectionError = null;

    try {
        const {
            default: makeWASocket,
            useMultiFileAuthState,
            makeCacheableSignalKeyStore,
            fetchLatestBaileysVersion,
            DisconnectReason,
            Browsers
        } = await import("@whiskeysockets/baileys");

        fs.mkdirSync(AUTH_DIR, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version } = await fetchLatestBaileysVersion();

        authState = state;

        const newSock = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            logger,
            // Canonical browser tuple required so WhatsApp does not reject pairing code
            browser: Browsers.ubuntu("Chrome"),
            markOnlineOnConnect: false,
            syncFullHistory: false
        });

        sock = newSock;

        newSock.ev.on("creds.update", saveCreds);

        newSock.ev.on("connection.update", async update => {
            if (sock !== newSock) return;

            const { connection, lastDisconnect, qr } = update;

            // Trigger requestPairingCode ONLY when `qr` arrives and device isn't registered
            if (qr && pendingPairPhone && !newSock.authState?.creds?.registered) {
                const phoneToPair = pendingPairPhone;
                const resolve = pendingPairResolve;
                const reject = pendingPairReject;

                pendingPairPhone = null;
                pendingPairResolve = null;
                pendingPairReject = null;

                try {
                    const rawCode = await newSock.requestPairingCode(phoneToPair);
                    const formattedCode = String(rawCode || "").trim();

                    if (!formattedCode) {
                        throw new Error("Empty pairing code returned by WhatsApp.");
                    }

                    pairingCode = formattedCode;
                    if (resolve) resolve(formattedCode);
                } catch (err) {
                    if (reject) reject(err);
                }
            }

            if (connection === "open") {
                connected = true;
                connecting = false;
                loggedOut = false;
                pairingCode = null;
                connectionError = null;
                rejectPendingPair("WhatsApp already connected.");

                console.log("REGENT WhatsApp connected.");
            }

            if (connection === "close") {
                connected = false;
                connecting = false;

                const statusCode = lastDisconnect?.error?.output?.statusCode;

                if (statusCode === DisconnectReason.loggedOut) {
                    loggedOut = true;
                    pairingCode = null;
                    connectionError = "Session logged out.";
                    rejectPendingPair("Session logged out.");

                    fs.rmSync(AUTH_DIR, {
                        recursive: true,
                        force: true
                    });

                    authState = null;
                    sock = null;

                    console.log("REGENT session logged out. Pair again.");
                } else if (statusCode === DisconnectReason.restartRequired) {
                    // WhatsApp sends 515 right after you enter the pairing code on your phone
                    sock = null;
                    connectionError = null;
                    console.log("REGENT stream restart required (515). Reconnecting immediately...");

                    connectWhatsApp().catch(() => {});
                } else {
                    sock = null;
                    pairingCode = null;
                    connectionError = statusCode
                        ? `Connection closed (code ${statusCode}).`
                        : "Connection closed.";
                    rejectPendingPair(connectionError);

                    console.log("REGENT connection closed:", connectionError);

                    reconnectTimer = setTimeout(() => {
                        connectWhatsApp().catch(() => {});
                    }, 3000);
                }
            }
        });

        return newSock;
    } catch (error) {
        connecting = false;
        connected = false;
        sock = null;
        connectionError = "Connection initialization failed.";
        rejectPendingPair(error.message || connectionError);

        console.error("REGENT error:", error.message);

        reconnectTimer = setTimeout(() => {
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
            message: "Enter country code and phone number, digits only (no + or spaces)."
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

    if (Date.now() - lastPairRequest < 30000) {
        return res.status(429).json({
            success: false,
            message: "Wait 30 seconds before requesting another code."
        });
    }

    if (authState?.creds?.registered && !loggedOut) {
        return res.status(409).json({
            success: false,
            message: "An existing session is registered. Log it out from Linked Devices first."
        });
    }

    pairingInProgress = true;

    try {
        clearReconnectTimer();
        rejectPendingPair("Starting a fresh pairing request.");

        // Close any half-open socket and wipe stale unregistered auth files
        if (sock) {
            try {
                sock.end(new Error("Restarting socket for fresh pairing"));
            } catch (_) {}
            sock = null;
        }

        connecting = false;
        connected = false;
        pairingCode = null;
        loggedOut = false;

        fs.rmSync(AUTH_DIR, {
            recursive: true,
            force: true
        });
        authState = null;

        const codePromise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                if (pendingPairReject === wrappedReject) {
                    pendingPairPhone = null;
                    pendingPairResolve = null;
                    pendingPairReject = null;
                    reject(new Error("Timed out waiting for WhatsApp pairing handshake."));
                }
            }, 20000);

            const wrappedResolve = code => {
                clearTimeout(timeout);
                resolve(code);
            };

            const wrappedReject = err => {
                clearTimeout(timeout);
                reject(err);
            };

            pendingPairPhone = phone;
            pendingPairResolve = wrappedResolve;
            pendingPairReject = wrappedReject;
        });

        await connectWhatsApp();
        const code = await codePromise;

        lastPairRequest = Date.now();

        return res.json({
            success: true,
            brand: "REGENT",
            pairingCode: code,
            message: "Enter this code immediately in Linked Devices on your WhatsApp."
        });
    } catch (error) {
        console.error("Pairing error:", error.message);

        return res.status(500).json({
            success: false,
            message: error.message || "Pairing failed. Check server logs and try again."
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

    // Only auto-connect on boot if a saved session folder already exists
    if (fs.existsSync(path.join(AUTH_DIR, "creds.json"))) {
        connectWhatsApp().catch(() => {});
    }
});
            
