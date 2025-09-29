// Server.js  (ESM)
// Start with: node Server.js

import "dotenv/config";
import express from "express";
import cors from "cors";
import Datastore from "nedb-promises";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import sgMail from "@sendgrid/mail";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* ------------------------ SendGrid setup ------------------------ */
if (!process.env.SENDGRID_API_KEY) {
  console.error("SENDGRID_API_KEY missing in .env");
} else {
  sgMail.setApiKey(process.env.SENDGRID_API_KEY);
}
if (!process.env.MAIL_FROM || !process.env.MAIL_TO) {
  console.error("MAIL_FROM or MAIL_TO missing in .env");
}

/* ------------------------- CORS setup --------------------------- */
/**
 * Allow:
 *   - http://localhost:* and http://127.0.0.1:*
 *   - any https://*.vercel.app
 *   - exactly FRONTEND_ORIGIN (if provided), trimmed of trailing slashes
 */
const FRONTEND = (process.env.FRONTEND_ORIGIN || "").replace(/\/+$/, "");

// make caches/proxies vary on Origin so CORS doesn't get cached incorrectly
app.use((req, res, next) => {
  res.setHeader("Vary", "Origin");
  next();
});

const corsMiddleware = cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // allow curl/Postman/server-to-server

    const o = origin.replace(/\/+$/, "");
    const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(o);
    const isVercel = /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(o);
    const isExactEnv = FRONTEND && o === FRONTEND;

    return isLocal || isVercel || isExactEnv
      ? cb(null, true)
      : cb(new Error(`CORS blocked: ${o}`), false);
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 86400,
});

app.use(corsMiddleware);
// **Answer preflight explicitly**
app.options("*", corsMiddleware);

/* ---------------------- Parsers & static ------------------------ */
app.use(express.json({ limit: "512kb" }));
app.use(express.static(path.join(__dirname, "public"))); // for countries.json, etc.

/* ---------------------- Database (NeDB) ------------------------- */
fs.mkdirSync(path.join(__dirname, "database"), { recursive: true });

const db = Datastore.create({
  filename: path.join(__dirname, "database", "leads.db"),
  autoload: true,
});
// Optional index (supported in some nedb-promises versions)
await db.ensureIndex?.({ fieldName: "createdAt" });

/* ---------------------- Helpers -------------------------------- */
const emailOk = (v) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || "").trim());
const nowIso = () => new Date().toISOString();
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
  );

function requireAuth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!process.env.ADMIN_TOKEN) {
    return res
      .status(500)
      .json({ ok: false, error: "ADMIN_TOKEN not set on server" });
  }
  if (token && token === process.env.ADMIN_TOKEN) return next();
  return res.status(401).json({ ok: false, error: "Unauthorized" });
}

/* ---------------------- Routes --------------------------------- */

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, msg: "backend alive", ts: nowIso() });
});

// Optional: countries served from /public/countries.json
app.get("/api/countries", (_req, res) => {
  const file = path.join(__dirname, "public", "countries.json");
  if (!fs.existsSync(file)) {
    return res.status(404).json({ ok: false, error: "countries.json missing" });
  }
  res.sendFile(file);
});

// Create a lead -> send email to the company inbox (no auto-reply to user)
app.post("/api/leads", async (req, res) => {
  try {
    const {
      first,
      last,
      email,
      phone,
      country,
      type,
      amount,
      summary,
      createdAt,
    } = req.body || {};

    if (!first || !last || !email) {
      return res.status(400).json({
        ok: false,
        error: "Missing required fields (first, last, email)",
      });
    }
    if (!emailOk(email)) {
      return res.status(400).json({ ok: false, error: "Invalid email format" });
    }

    const doc = {
      first,
      last,
      email,
      phone,
      country,
      type,
      amount,
      summary,
      createdAt: createdAt || nowIso(),
      status: "new",
      messages: [],
    };
    const saved = await db.insert(doc);

    const adminHtml = `
      <h2>New Case Submission</h2>
      <p><b>Lead ID:</b> ${saved._id}</p>
      <p><b>Submitted:</b> ${esc(saved.createdAt)}</p>
      <p><b>Name:</b> ${esc(saved.first)} ${esc(saved.last)}</p>
      <p><b>Email:</b> ${esc(saved.email)}</p>
      <p><b>Phone:</b> ${esc(saved.phone || "-")}</p>
      <p><b>Country:</b> ${esc(saved.country || "-")}</p>
      <p><b>Scam Type:</b> ${esc(saved.type || "-")}</p>
      <p><b>Amount:</b> ${esc(saved.amount || "-")}</p>
      <p><b>Summary:</b><br>${esc(saved.summary || "").replace(
        /\n/g,
        "<br/>"
      )}</p>
    `;
    const adminText = `New Case Submission
Lead ID: ${saved._id}
Submitted: ${saved.createdAt}
Name: ${saved.first} ${saved.last}
Email: ${saved.email}
Phone: ${saved.phone || "-"}
Country: ${saved.country || "-"}
Scam Type: ${saved.type || "-"}
Amount: ${saved.amount || "-"}
Summary:
${saved.summary || "-"}`;

    const [sgRes] = await sgMail.send({
      to: process.env.MAIL_TO,
      from: process.env.MAIL_FROM, // must be verified in SendGrid
      replyTo: { email: saved.email, name: `${saved.first} ${saved.last}` },
      subject: `New Case — ${saved.type || "Unknown Type"} (${
        saved.country || "Unknown"
      })`,
      text: adminText,
      html: adminHtml,
    });

    const sgId = sgRes?.headers?.["x-message-id"] || null;
    await db.update(
      { _id: saved._id },
      { $set: { status: "notified", adminMessageId: sgId } }
    );

    res.json({ ok: true, id: saved._id, message: "Case submitted" });
  } catch (err) {
    console.error("Send error:", err?.response?.body || err);
    const reason =
      err?.response?.body?.errors?.[0]?.message ||
      err?.message ||
      "Email sending failed";
    res.status(500).json({ ok: false, error: reason });
  }
});

// Admin reply to user (manual)
app.post("/api/leads/:id/reply", requireAuth, async (req, res) => {
  const { subject, message } = req.body || {};
  if (!subject || !message) {
    return res
      .status(400)
      .json({ ok: false, error: "subject and message are required" });
  }

  const lead = await db.findOne({ _id: req.params.id });
  if (!lead)
    return res.status(404).json({ ok: false, error: "Lead not found" });

  const headers = {};
  if (lead.adminMessageId) {
    headers["In-Reply-To"] = lead.adminMessageId;
    headers["References"] = lead.adminMessageId;
  }

  try {
    const [repRes] = await sgMail.send({
      to: lead.email,
      from: process.env.MAIL_FROM,
      subject,
      text: message,
      html: `<p>${esc(message).replace(/\n/g, "<br/>")}</p>`,
      headers,
    });
    const repId = repRes?.headers?.["x-message-id"] || null;

    await db.update(
      { _id: lead._id },
      {
        $push: {
          messages: {
            at: nowIso(),
            subject,
            message,
            dir: "out",
            sentVia: "sg",
            messageId: repId,
          },
        },
        $set: { status: "replied" },
      }
    );

    res.json({ ok: true, message: "Reply sent" });
  } catch (e) {
    console.error("Reply send failed:", e?.response?.body || e);
    res.status(500).json({ ok: false, error: e.message || "Reply failed" });
  }
});

// Admin reads (optional)
app.get("/api/leads", requireAuth, async (_req, res) => {
  const items = await db.cfind({}).sort({ createdAt: -1 }).limit(500).exec();
  res.json({ ok: true, items });
});

app.get("/api/leads/:id", requireAuth, async (req, res) => {
  const lead = await db.findOne({ _id: req.params.id });
  if (!lead) return res.status(404).json({ ok: false, error: "Not found" });
  res.json({ ok: true, lead });
});

/* ---------------------- Start server ---------------------------- */
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
