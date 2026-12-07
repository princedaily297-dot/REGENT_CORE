const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const {
    default: makeWASocket,
    Browsers,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    delay
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, "auth_session");
const ADMIN_KEY = process.env.DASHBOARD_KEY || process.env.ADMIN_KEY || "REGENT105";
const BAN_CHECKER_API_URL = process.env.BAN_CHECKER_API_URL || "";
const BAN_CHECKER_API_KEY = process.env.BAN_CHECKER_API_KEY || "";

app.use(express.json({ limit: "15mb" }));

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

function classifyBanReason(reason, existsOnWa) {
    const map = {
        spam_bulk: {
            banType: "Temporary (or Escalating Restriction)",
            violation: "Spam / Bulk or Automated Messaging",
            detail: "High volume of unsolicited messages, rapid broadcasts, or sudden outbound activity typically triggers temporary restrictions first and can escalate if repeated."
        },
        reports_blocks: {
            banType: "Temporary to Permanent",
            violation: "Repeated Blocks & User Reports",
            detail: "Frequent blocks or spam reports from recipients indicate unwanted contact and can lead to temporary lockouts or permanent account bans."
        },
        unofficial_client: {
            banType: "Temporary or Permanent",
            violation: "Unofficial Client / Mod / Automation",
            detail: "Modified clients, unapproved automation, or irregular session patterns can trigger temporary blocks or permanent bans depending on severity and account history."
        },
        tos_abuse: {
            banType: "Permanent",
            violation: "Terms of Service / Prohibited Content",
            detail: "Severe policy violations, fraud/scam activity, or abusive behavior generally carry permanent restriction risk."
        },
        unknown: {
            banType: existsOnWa ? "Likely Active / Not Banned" : "Unknown (Temporary or Permanent)",
            violation: existsOnWa ? "No Active Ban Detected via Socket" : "Unverified Restriction / Unregistered Number",
            detail: existsOnWa
                ? "Number responded as active on WhatsApp. If a ban screen still appears on-device, check whether a countdown timer (temporary) or review screen (permanent) is shown."
                : "Number did not respond as active on WhatsApp. This can occur on banned numbers, unregistered numbers, or restricted accounts."
        }
    };

    return map[reason] || map.unknown;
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
            browser: Browsers.ubuntu("Chrome"),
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
                console.log("C8 CORE connected to WhatsApp.");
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

                if (statusCode === DisconnectReason.restartRequired) {
                    sock = null;
                    initSocket(false);
                    return;
                }

                lastError = lastDisconnect?.error?.message || "Disconnected.";
                sock = null;
                await delay(2500);
                if (!connected) {
                    initSocket(false);
                }
            }
        });

        await delay(2000);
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

app.get("/rool.cms.js", (req, res) => {
    const cmsPath = path.join(__dirname, "rool.cms.js");
    if (!fs.existsSync(cmsPath)) {
        return res.type("application/javascript").send("window.C8_TOOLS_CATEGORIES = [];");
    }
    res.type("application/javascript");
    res.sendFile(cmsPath);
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

app.post("/api/ban-check", authenticate, async (req, res) => {
    const target = normalizeTarget(req.body?.phone || req.body?.target);
    const digits = target.replace(/@.*/, "").replace(/\D/g, "");
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "unknown";

    if (digits.length < 8 || digits.length > 15) {
        return res.status(400).json({
            success: false,
            message: "Enter a valid phone number with country code (8-15 digits)."
        });
    }

    let existsOnWa = null;
    let jid = `${digits}@s.whatsapp.net`;

    if (connected && sock) {
        try {
            const [waResult] = await sock.onWhatsApp(digits);
            existsOnWa = Boolean(waResult?.exists);
            if (waResult?.jid) jid = waResult.jid;
        } catch (err) {
            console.warn("Socket lookup during ban check:", err?.message || err);
        }
    }

    if (BAN_CHECKER_API_URL) {
        try {
            const apiHeaders = { "Content-Type": "application/json" };
            if (BAN_CHECKER_API_KEY) {
                apiHeaders["Authorization"] = `Bearer ${BAN_CHECKER_API_KEY}`;
                apiHeaders["x-api-key"] = BAN_CHECKER_API_KEY;
            }

            const upstream = await fetch(BAN_CHECKER_API_URL, {
                method: "POST",
                headers: apiHeaders,
                body: JSON.stringify({ phone: digits, jid, reason })
            });

            const payload = await upstream.json().catch(() => ({}));
            if (upstream.ok && payload && typeof payload === "object") {
                const isBanned =
                    typeof payload.banned === "boolean"
                        ? payload.banned
                        : String(payload.status || "").toLowerCase().includes("ban");

                return res.json({
                    success: true,
                    source: "external-api",
                    phone: digits,
                    jid,
                    existsOnWa,
                    banned: isBanned,
                    status: payload.status || (isBanned ? "Banned" : "Clear"),
                    banType: payload.banType || payload.ban_type || (isBanned ? "Unspecified" : "None"),
                    violation: payload.violation || payload.violation_type || "Unspecified",
                    detail: payload.detail || payload.message || "Returned by configured Ban Checker API."
                });
            }
        } catch (err) {
            console.error("External ban checker API error:", err?.message || err);
        }
    }

    const fallback = classifyBanReason(reason, existsOnWa);
    const banned = reason !== "unknown" ? true : existsOnWa === false ? null : false;

    return res.json({
        success: true,
        source: connected && sock ? "socket+classifier" : "classifier",
        phone: digits,
        jid,
        existsOnWa,
        banned,
        status:
            banned === true
                ? "Flagged / Potential Ban"
                : existsOnWa === true
                  ? "Active on WhatsApp"
                  : "Needs Device / API Verification",
        banType: fallback.banType,
        violation: fallback.violation,
        detail: fallback.detail
    });
});

app.get("/api/groups", authenticate, async (req, res) => {
    if (!connected || !sock) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is not connected."
        });
    }

    try {
        const groupsObj = await sock.groupFetchAllParticipating();
        const groups = Object.values(groupsObj || {})
            .map((g) => ({
                jid: g.id,
                name: g.subject || "Untitled Group",
                size: Array.isArray(g.participants) ? g.participants.length : (g.size ?? 0)
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        return res.json({ success: true, groups });
    } catch (error) {
        console.error("Fetch groups error:", error?.message || error);
        return res.status(500).json({
            success: false,
            message: error?.message || "Failed to load groups."
        });
    }
});

app.post("/api/broadcast", authenticate, async (req, res) => {
    const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";

    if (!connected || !sock) {
        return res.status(503).json({
            success: false,
            message: "WhatsApp is not connected."
        });
    }

    const validTargets = [...new Set(targets.map(normalizeTarget).filter(isValidRecipient))];
    if (!validTargets.length) {
        return res.status(400).json({
            success: false,
            message: "Select at least one valid group or target."
        });
    }

    if (!message || message.length > 2000) {
        return res.status(400).json({
            success: false,
            message: "Broadcast message must be 1–2000 characters."
        });
    }

    let sentCount = 0;
    const failed = [];

    for (const jid of validTargets) {
        try {
            await sock.sendMessage(jid, { text: message });
            sentCount += 1;
            await delay(1200);
        } catch (err) {
            failed.push({ jid, error: err?.message || "Failed" });
        }
    }

    return res.json({
        success: sentCount > 0,
        sentCount,
        total: validTargets.length,
        failed,
        message: `Sent to ${sentCount}/${validTargets.length} targets.`
    });
});

app.post("/api/send-image", authenticate, async (req, res) => {
    const target = normalizeTarget(req.body?.target);
    const caption = typeof req.body?.caption === "string" ? req.body.caption.trim() : "";
    const rawBase64 = typeof req.body?.imageBase64 === "string" ? req.body.imageBase64.trim() : "";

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

    const cleanedBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
    if (!cleanedBase64) {
        return res.status(400).json({
            success: false,
            message: "Choose an image first."
        });
    }

    const buffer = Buffer.from(cleanedBase64, "base64");
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
        return res.status(400).json({
            success: false,
            message: "Image is empty or larger than 10MB."
        });
    }

    try {
        const sent = await sock.sendMessage(target, {
            image: buffer,
            caption
        });

        return res.json({
            success: true,
            message: "Picture sent.",
            target,
            messageId: sent?.key?.id || null
        });
    } catch (error) {
        console.error("Send image error:", error?.message || error);
        return res.status(500).json({
            success: false,
            message: error?.message || "Failed to send picture."
        });
    }
});

app.listen(PORT, () => {
    console.log(`C8 CORE server listening on port ${PORT}`);
    initSocket(false);
});
        
