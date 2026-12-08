
import express, { Request, Response, NextFunction } from 'express';
import { GoogleGenAI } from '@google/genai';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import {
  initFirebase,
  fetchRemoteDatabase,
  saveRemoteDatabase,
  isFirebaseConnected,
  firebaseConfig,
  claimScheduledTelegramRun,
  updateScheduledTelegramRun,
  addBlockedTelegramRun,
  listBlockedTelegramRuns,
  deleteBlockedTelegramRun,
  uploadPublicOCPlanningPdf,
} from './server/firebaseService';

import { OAuth2Client } from 'google-auth-library';
import { jsPDF } from 'jspdf';

dotenv.config({ path: ['.env.local', '.env'] });

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const HASH_SALT = process.env.ACCESS_CODE_SALT || 'NEON_TOKYO_SALT_v1_99x#';
const DATA_DIR = path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const OC_PLANNING_TIME_ZONE = 'Europe/Brussels';

// Interface for storage
interface StoredUser {
  id: string;
  name: string;
  role?: string;
  avatar?: string;
  accessCodeHash: string;
  rawCode?: string;
  isActive: boolean;
  canViewOverview: boolean;
  canEditPlanning: boolean;
  canPlannerMode: boolean;
  isAdmin: boolean;
  deploymentPriority?: 'high' | 'normal' | 'low' | 'none';
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

interface StoredPlanning {
  id: string;
  userId: string;
  userName?: string;
  year: number;
  month: number;
  days: Record<number, string>;
  secondChoices?: Record<number, string>;
  thirdChoices?: Record<number, string>;
  /** AI-resultaat per dag, apart van de persoonlijke voorkeuren. */
  aiDays?: Record<number, string>;
  finalDays?: Record<number, string>;
  isFinal: boolean;
  updatedAt: string;
  updatedBy: string;
}

interface StoredSpecialDay { date: string; type: 'replacementHoliday' | 'strike'; createdAt: string; createdBy: string; }

interface KoerDienstRecord {
  date: string;
  wasbussen: string;
  extra: Array<{ id: string; text: string }>;
  updatedAt: string;
  updatedBy: string;
}

interface TelegramWasbusConversation {
  kind?: 'wasbus' | 'extra' | 'waske';
  step: 'date' | 'bus' | 'extra-text';
  date?: string;
  buses: string[];
  updatedAt: string;
  userName: string;
}

interface DatabaseSchema {
  telegramWasbusConversations?: Record<string, TelegramWasbusConversation>;
  koerDienstRecords?: KoerDienstRecord[];
  specialDays: StoredSpecialDay[];
  users: StoredUser[];
  plannings: StoredPlanning[];
  sessions: Record<string, { userId: string; createdAt: number }>;
  maintenance: {
    enabled: boolean;
    updatedAt: string | null;
    updatedBy: string | null;
  };
}

// Utility: Normalize access code (remove spaces, upper case)
function normalizeAccessCode(code: string): string {
  if (!code) return '';
  return code.trim().toUpperCase().replace(/\s+/g, '');
}

// Utility: Hash access code
function hashAccessCode(code: string): string {
  const normalized = normalizeAccessCode(code);
  return crypto.createHash('sha256').update(`${HASH_SALT}:${normalized}`).digest('hex');
}

// Utility: Get all reasonable variations of entered code (with/without hyphens, spaces)
function getPossibleCodeVariants(code: string): string[] {
  if (!code) return [];
  const raw = code.trim().toUpperCase();
  const stripped = raw.replace(/[^A-Z0-9]/g, '');
  const variants = new Set<string>();
  
  variants.add(raw);
  variants.add(raw.replace(/\s+/g, ''));
  variants.add(stripped);
  
  // If stripped matches 3 chars + 4 digits + 2 chars, also try standard formatted XXX-XXXX-XX
  if (stripped.length === 9) {
    const formatted = `${stripped.substring(0, 3)}-${stripped.substring(3, 7)}-${stripped.substring(7, 9)}`;
    variants.add(formatted);
  }
  
  return Array.from(variants);
}

// Utility: Generate code format XXX-9999-XX
function generateFormattedCode(prefix = 'GBR'): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  
  let p = prefix;
  if (!p || p.length < 3) {
    p = Array.from({ length: 3 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } else {
    p = p.substring(0, 3).toUpperCase();
  }
  
  const numPart = Array.from({ length: 4 }, () => digits[Math.floor(Math.random() * digits.length)]).join('');
  const suffix = Array.from({ length: 2 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  
  return `${p}-${numPart}-${suffix}`;
}

// Ensure database file exists
function loadDatabase(): DatabaseSchema {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(DB_FILE)) {
      const initialDb = seedInitialDatabase();
      fs.writeFileSync(DB_FILE, JSON.stringify(initialDb, null, 2), 'utf-8');
      return initialDb;
    }
    const raw = fs.readFileSync(DB_FILE, 'utf-8');
    const data = JSON.parse(raw);
    if (!data.users || data.users.length === 0) {
      const initialDb = seedInitialDatabase();
      fs.writeFileSync(DB_FILE, JSON.stringify(initialDb, null, 2), 'utf-8');
      return initialDb;
    }
    
    // Backfill rawCode for seed accounts if missing
    const seedDb = seedInitialDatabase();
    for (const u of data.users) {
      if (!u.rawCode) {
        const seedUser = seedDb.users.find(su => su.id === u.id);
        if (seedUser) {
          u.rawCode = seedUser.rawCode;
          u.accessCodeHash = seedUser.accessCodeHash;
        }
      }
    }
    return {
  ...data,
  koerDienstRecords: Array.isArray(data.koerDienstRecords) ? data.koerDienstRecords : [],
  telegramWasbusConversations: data.telegramWasbusConversations && typeof data.telegramWasbusConversations === 'object' ? data.telegramWasbusConversations : {},
  specialDays: Array.isArray(data.specialDays) ? data.specialDays : [],
  maintenance: data.maintenance || {
    enabled: false,
    updatedAt: null,
    updatedBy: null,
  },
};
  } catch (err) {
    console.error('Error reading db.json:', err);
    return seedInitialDatabase();
  }
}

function saveDatabase(data: DatabaseSchema): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf-8');
    
    // Async Firebase Firestore sync
    saveRemoteDatabase(data).catch((err) => {
      console.warn('Background Firebase sync warning:', err);
    });
  } catch (err) {
    console.error('Error writing to db.json:', err);
  }
}

// Seed Initial Database with Admin and Example Team
function seedInitialDatabase(): DatabaseSchema {
  const now = new Date().toISOString();
  
  const initialUsers: StoredUser[] = [
    {
      id: 'usr-admin-001',
      name: 'Beheerder (Admin)',
      role: 'SYSTEM ADMIN',
      avatar: 'AD',
      accessCodeHash: hashAccessCode('ADM-7701-NT'),
      rawCode: 'ADM-7701-NT',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: true,
      canPlannerMode: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-jan-002',
      name: 'Jan Janssens',
      role: 'Teamlid / Vroeg-Laat',
      avatar: 'JJ',
      accessCodeHash: hashAccessCode('GBR-4829-XK'),
      rawCode: 'GBR-4829-XK',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-mercer-003',
      name: 'A. Mercer',
      role: 'Lead Specialist',
      avatar: 'AM',
      accessCodeHash: hashAccessCode('MRC-3104-QL'),
      rawCode: 'MRC-3104-QL',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-chen-004',
      name: 'K. Chen',
      role: 'Dev Engineer',
      avatar: 'KC',
      accessCodeHash: hashAccessCode('CHN-9942-BR'),
      rawCode: 'CHN-9942-BR',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-silverhand-005',
      name: 'J. Silverhand',
      role: 'Security Guard',
      avatar: 'JS',
      accessCodeHash: hashAccessCode('SLV-2077-NX'),
      rawCode: 'SLV-2077-NX',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-sato-006',
      name: 'M. Sato',
      role: 'Operations Dispatcher',
      avatar: 'MS',
      accessCodeHash: hashAccessCode('SAT-5519-TK'),
      rawCode: 'SAT-5519-TK',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-sarah-007',
      name: 'Sarah De Smet',
      role: 'Ondersteuner (Alleen Planning)',
      avatar: 'SD',
      accessCodeHash: hashAccessCode('SRH-8821-ZP'),
      rawCode: 'SRH-8821-ZP',
      isActive: true,
      canViewOverview: false,
      canEditPlanning: true,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-peter-008',
      name: 'Peter Peeters',
      role: 'Auditor (Alleen Overzicht)',
      avatar: 'PP',
      accessCodeHash: hashAccessCode('PTR-4412-KV'),
      rawCode: 'PTR-4412-KV',
      isActive: true,
      canViewOverview: true,
      canEditPlanning: false,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'usr-inactive-009',
      name: 'Kenji Nomura (Gedeactiveerd)',
      role: 'Inactief Lid',
      avatar: 'KN',
      accessCodeHash: hashAccessCode('KNJ-0000-XX'),
      rawCode: 'KNJ-0000-XX',
      isActive: false,
      canViewOverview: false,
      canEditPlanning: false,
      isAdmin: false,
      canPlannerMode: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  // Helper to generate a realistic schedule
  const currentYear = new Date().getFullYear();
  const currentMonth = new Date().getMonth() + 1;

  const samplePlannings: StoredPlanning[] = [];
  const shiftPool = ['V', 'D', 'L', 'X', 'R'];

  initialUsers.forEach((u, uIdx) => {
    if (!u.isActive) return;
    const days: Record<number, string> = {};
    for (let day = 1; day <= 31; day++) {
      const isWeekend = (day % 7 === 6 || day % 7 === 0);
      if (isWeekend && Math.random() > 0.35) {
        days[day] = 'X';
      } else {
        const pattern = (day + uIdx) % 5;
        days[day] = shiftPool[pattern];
      }
    }

    samplePlannings.push({
      id: `pln-${u.id}-${currentYear}-${currentMonth}`,
      userId: u.id,
      userName: u.name,
      year: currentYear,
      month: currentMonth,
      days,
      updatedAt: now,
      updatedBy: 'Systeem Initialisatie',
      isFinal: false,
    });
  });

  return {
  koerDienstRecords: [],
  users: initialUsers,
  specialDays: [],
  plannings: samplePlannings,
  sessions: {},
  maintenance: {
    enabled: false,
    updatedAt: null,
    updatedBy: null,
  },
};
}

let db = loadDatabase();

// Rate limiting helper
function checkRateLimit(_ip: string): boolean {
  return true;
}

// Known default seed code mappings as backup
const SEED_CODE_MAP: Record<string, string> = {
  'ADM7701NT': 'usr-admin-001',
  'ADM-7701-NT': 'usr-admin-001',
  'GBR4829XK': 'usr-jan-002',
  'GBR-4829-XK': 'usr-jan-002',
  'MRC3104QL': 'usr-mercer-003',
  'MRC-3104-QL': 'usr-mercer-003',
  'CHN9942BR': 'usr-chen-004',
  'CHN-9942-BR': 'usr-chen-004',
  'SLV2077NX': 'usr-silverhand-005',
  'SLV-2077-NX': 'usr-silverhand-005',
  'SAT5519TK': 'usr-sato-006',
  'SAT-5519-TK': 'usr-sato-006',
  'SRH8821ZP': 'usr-sarah-007',
  'SRH-8821-ZP': 'usr-sarah-007',
  'PTR4412KV': 'usr-peter-008',
  'PTR-4412-KV': 'usr-peter-008',
};

// Authentication middleware
interface AuthenticatedRequest extends Request {
  user?: StoredUser;
  sessionToken?: string;
}

function sanitizeUser(u: StoredUser) {
  const { accessCodeHash, ...safe } = u;
  return safe;
}

function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Geen geldige sessie gevonden. Log opnieuw in.' });
  }

  const token = authHeader.substring(7).trim();
  const session = db.sessions[token];
  if (!session) {
    return res.status(401).json({ error: 'Sessie is verlopen of ongeldig. Log opnieuw in.' });
  }

  const user = db.users.find(u => u.id === session.userId);
  if (!user) {
    delete db.sessions[token];
    saveDatabase(db);
    return res.status(401).json({ error: 'Gebruiker bestaat niet meer.' });
  }

  if (!user.isActive) {
    delete db.sessions[token];
    saveDatabase(db);
    return res.status(403).json({ error: 'Deze gebruiker is momenteel gedeactiveerd.' });
  }

  req.user = user;
  req.sessionToken = token;
  next();
}

function requireAdminMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user || !req.user.isAdmin) {
    return res.status(403).json({ error: 'Je hebt geen beheerderstoegang tot deze actie.' });
  }
  next();
}

function requirePlannerOrAdminMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Niet geauthenticeerd.' });
  }
  if (!req.user.isAdmin && !req.user.canPlannerMode) {
    return res.status(403).json({ error: 'Je hebt geen rechten om deze actie uit te voeren.' });
  }
  next();
}

async function sendTelegramNotification(message: string): Promise<boolean> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.error('Telegram-verzending mislukt: TELEGRAM_BOT_TOKEN of TELEGRAM_CHAT_ID ontbreekt.');
    return false;
  }

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML',
      }),
      signal: AbortSignal.timeout(15000),
    });

    const result = await response.json() as { ok?: boolean; description?: string };
    if (!response.ok || result.ok !== true) {
      console.error('Telegram heeft het bericht niet verstuurd:', result.description || `HTTP ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('Fout bij verzenden van Telegram-bericht:', error);
    return false;
  }
}

const OC_PLANNING_BASE_URL = 'https://oc-gbr.meta-technics.be';
const OC_PLANNING_APP_URL = 'https://koerwerking.capturedcode.com/OC-planning';
// === OC PLANNING TELEGRAM MONITOR ===

interface OCPlanningSlide {
  id: string;
  title: string;
  seconds: number;
  urgent: boolean;
  dated: boolean;
  version: string;
  updated_at: string;
  expires: string | null;
}

interface OCPlanningManifest {
  generated_at?: string;
  poll_seconds?: number;
  slides?: OCPlanningSlide[];
}

let previousOCPlanningFingerprint: string | null = null;
let ocPlanningMonitorStarted = false;

async function fetchOCPlanningManifest(): Promise<OCPlanningManifest> {
  const apiToken = process.env.OC_PLANNING_API_TOKEN;

  if (!apiToken) {
    throw new Error('OC_PLANNING_API_TOKEN ontbreekt.');
  }

  const response = await fetch(
    `${OC_PLANNING_BASE_URL}/kiosk/manifest.json`,
    {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    }
  );

  if (!response.ok) {
    throw new Error(`OC Planning manifest gaf HTTP ${response.status}.`);
  }

  const manifest = await response.json() as OCPlanningManifest;

  if (!Array.isArray(manifest.slides)) {
    throw new Error('Ongeldige OC Planning manifest ontvangen.');
  }

  return manifest;
}

async function fetchOCPlanningSlideHtml(slideId: string): Promise<string> {
  const apiToken = process.env.OC_PLANNING_API_TOKEN;

  if (!apiToken) {
    throw new Error('OC_PLANNING_API_TOKEN ontbreekt.');
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(slideId)) {
    throw new Error('Ongeldige OC Planning slide-ID.');
  }

  const response = await fetch(
    `${OC_PLANNING_BASE_URL}/kiosk/slides/${encodeURIComponent(slideId)}.html`,
    {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(15000),
    }
  );

  if (!response.ok) {
    throw new Error(`OC Planning slide gaf HTTP ${response.status}.`);
  }

  return response.text();
}

function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function htmlToTelegramText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&egrave;/gi, 'è')
    .replace(/&eacute;/gi, 'é')
    .replace(/&euml;/gi, 'ë')
    .replace(/&agrave;/gi, 'à')
    .replace(/&ocirc;/gi, 'ô')
    .replace(/&uuml;/gi, 'ü')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&rsquo;/gi, '’')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rdquo;/gi, '”')
    .replace(/&ldquo;/gi, '“')
    .replace(/&hellip;/gi, '…')
    .replace(/&#(\d+);/g, (_, code) =>
      String.fromCodePoint(Number(code))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(parseInt(code, 16))
    )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTrolleyloodsText(html: string): string {
  const paragraphs = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];
  const paragraph = paragraphs.find(item =>
    /Trolleyloods\s*:/i.test(htmlToTelegramText(item))
  );
  if (!paragraph) return '';

  // Doorgestreepte namen zijn geen actieve opdracht (bv. <s>Tom:</s> /).
  const withoutStruckText = paragraph.replace(/<s\b[^>]*>[\s\S]*?<\/s>/gi, '');
  return htmlToTelegramText(withoutStruckText)
    .replace(/^.*?Trolleyloods\s*:\s*/i, '')
    .trim();
}

function extractTransportDoorKoerText(html: string): string {
  // Zoek uitsluitend de HTML-paragraaf waarin de sectiekop staat.
  // Zo komen andere opdrachten, mededelingen en dagplanning niet in Telegram terecht.
  const paragraphs = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];

  const matchingParagraphs = paragraphs
    .filter(paragraph => /Transport\s+door\s+Koer\s*:/i.test(htmlToTelegramText(paragraph)))
    .map(paragraph => {
      const text = htmlToTelegramText(paragraph);
      return text
        .replace(/^.*?Transport\s+door\s+Koer\s*:\s*/i, '')
        .trim();
    })
    .filter(Boolean);

  return matchingParagraphs.join('\n');
}

function parseTelegramCommand(text: string): { command: string; args: string } {
  const match = text.trim().match(/^\/(\w+)(?:@[\w]+)?(?:\s+([\s\S]*))?$/);
  return match
    ? { command: match[1].toLowerCase(), args: (match[2] || '').trim() }
    : { command: '', args: '' };
}

function parseTelegramDate(input: string): { year: number; month: number; day: number } | null {
  const value = input.trim();
  let year: number, month: number, day: number;
  let match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    [, year, month, day] = match.map(Number) as [number, number, number, number];
  } else {
    match = value.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{4}))?$/);
    if (!match) return null;
    day = Number(match[1]);
    month = Number(match[2]);
    year = match[3] ? Number(match[3]) : Number(new Intl.DateTimeFormat('en-CA', { timeZone: OC_PLANNING_TIME_ZONE, year: 'numeric' }).format(new Date()));
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

function telegramDateLabel(year: number, month: number, day: number): string {
  return new Intl.DateTimeFormat('nl-BE', {
    timeZone: OC_PLANNING_TIME_ZONE, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(Date.UTC(year, month - 1, day, 12)));
}

function extractOCParkNumbers(html: string): string[] {
  // Zet eerst de volledige slide om naar tekstregels. De OC-slide gebruikt
  // niet voor elke positie dezelfde HTML-opbouw (bv. P14 kan geneste spans hebben).
  // Daarom zoeken we niet langer naar een P-regel direct na een HTML-tag.
  const wanted = [20, 19, 18, 17, 16, 14, 13, 12];
  const lines = htmlToTelegramText(html).split(/\r?\n/);
  const values = new Map<number, string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const heading = line.match(/^(?:🅿️\s*)?P\s*(20|19|18|17|16|14|13|12)\s*:\s*(.*)$/i);
    if (!heading) continue;

    const position = Number(heading[1]);
    const afterLabel = heading[2].trim();
    // Informatie tussen [ ... ] is toelichting en mag niet als busnummer
    // worden gelezen. Alle nummers buiten die haakjes blijven behouden.
    const operationalText = afterLabel.replace(/\[[^\]]*\]/g, ' ');
    const numbers = operationalText.match(/\d+/g) || [];
    if (numbers.length) values.set(position, numbers.join(' + '));
  }

  return wanted.map(position => {
    const value = values.get(position);
    return `<b>🅿️ P${position}:</b> ${value ? escapeTelegramHtml(value) : '—'}`;
  });
}

async function sendTelegramReply(chatId: number, text: string): Promise<void> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) throw new Error('TELEGRAM_BOT_TOKEN ontbreekt.');
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json() as { ok?: boolean; description?: string };
  if (!response.ok || result.ok !== true) throw new Error(result.description || `Telegram HTTP ${response.status}`);
}


function belgianDateKey(offsetDays = 0): string {
  const local = new Intl.DateTimeFormat('en-CA', {
    timeZone: OC_PLANNING_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [year, month, day] = local.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offsetDays, 12)).toISOString().slice(0, 10);
}

function isValidTelegramBusNumber(value: string): boolean {
  return /^\d{4}$/.test(value) || /^\/+$/.test(value) || /^(geen|geen bus|nvt)$/i.test(value.trim());
}

async function sendTelegramDocument(chatId: number, pdfBuffer: Buffer, filename: string, caption: string): Promise<void> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) throw new Error('TELEGRAM_BOT_TOKEN ontbreekt.');
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption);
  form.append('document', new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' }), filename);
  const response = await fetch('https://api.telegram.org/bot' + botToken + '/sendDocument', {
    method: 'POST', body: form, signal: AbortSignal.timeout(30000),
  });
  const result = await response.json() as { ok?: boolean; description?: string };
  if (!response.ok || result.ok !== true) throw new Error(result.description || 'Telegram kon de PDF niet versturen.');
}

const DEFAULT_WASH_ROWS = [
  { loop: '15.51', binnen: '9:38', buiten: '14:39' },
  { loop: '17.06', binnen: '9:46', buiten: '15:22' },
  { loop: '18.28', binnen: '9:58', buiten: '14:06' },
];
function getStoredWashRows(wasbussen: string) {
  try {
    const parsed = JSON.parse(wasbussen || '{}');
    if (Array.isArray(parsed.times)) return DEFAULT_WASH_ROWS.map((fallback, index) => ({
      loop: typeof parsed.times[index]?.loop === 'string' ? parsed.times[index].loop : fallback.loop,
      binnen: typeof parsed.times[index]?.binnen === 'string' ? parsed.times[index].binnen : fallback.binnen,
      buiten: typeof parsed.times[index]?.buiten === 'string' ? parsed.times[index].buiten : fallback.buiten,
    }));
  } catch { /* Oude opslag bevat alleen busnummers. */ }
  return DEFAULT_WASH_ROWS.map(row => ({ ...row }));
}

async function createKoerdienstPdf(date: string, creatorName: string): Promise<Buffer> {
  const record = (db.koerDienstRecords || []).find(item => item.date === date) || {
    date, wasbussen: '', extra: [], updatedAt: null, updatedBy: null,
  };
  const generatedAt = new Date();
  const generatedTime = generatedAt.toLocaleTimeString('nl-BE', { timeZone: OC_PLANNING_TIME_ZONE, hour: '2-digit', minute: '2-digit' });
  let washBuses: string[] = ['', '', ''];
  try {
    const parsed = JSON.parse(record.wasbussen || '{}');
    if (Array.isArray(parsed.buses)) washBuses = [...parsed.buses, '', '', ''].slice(0, 3).map((value: unknown) => String(value || ''));
    else if (typeof parsed.bus === 'string') washBuses[0] = parsed.bus;
  } catch {
    if (record.wasbussen && !record.wasbussen.startsWith('{')) washBuses[0] = record.wasbussen;
  }

  // Zelfde OC-slide, PUT-, glazing-, keuring- en extra-extractie als KoerdienstView.
  let putAssignments: Array<{ put: string; bus: string; description: string }> = [];
  let transportTasks: Array<{ bus: string; description: string; glazing: boolean; keuring: boolean; extra: boolean }> = [];
  try {
    const manifest = await fetchOCPlanningManifest();
    const [year, month, day] = date.split('-').map(Number);
    const dd = String(day).padStart(2, '0');
    const mm = String(month).padStart(2, '0');
    const dayMonth = dd + '/' + mm;
    const candidates = await Promise.all(manifest.slides.filter(slide => slide.dated).map(async slide => ({
      slide, html: await fetchOCPlanningSlideHtml(slide.id),
    })));
    const selected = candidates.find(({ slide, html }) => (
      (slide.title || '').includes(dayMonth) || html.includes(dayMonth)
    ));
    if (selected) {
      const html = selected.html;
      const paragraphs = (html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [html])
        .map(paragraph => htmlToTelegramText(paragraph).replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      for (const text of paragraphs) {
        const match = text.match(/\b(P1[2-9]|P20)\s*:\s*(.*)/i);
        if (!match) continue;
        const busMatch = match[2].match(/\b(\d{4})\b/);
        if (!busMatch) continue;
        const afterBus = match[2].slice((busMatch.index || 0) + busMatch[0].length).trim();
        const description = (afterBus.match(/^\[([^\]]+)\]/)?.[1] || afterBus.replace(/^[:\-–]\s*/, '')).trim();
        putAssignments.push({ put: match[1].toUpperCase(), bus: busMatch[1], description });
      }

      const markerIndex = paragraphs.findIndex(text => /Transport\s+door\s+Koer\s*:/i.test(text));
      if (markerIndex >= 0) {
        const sectionText = paragraphs[markerIndex].replace(/^.*?Transport\s+door\s+Koer\s*:\s*/i, '').trim();
        const addTask = (bus: string, description: string) => {
          const cleanDescription = description.replace(/^[:\s]+|[:\s]+$/g, '').replace(/\s+/g, ' ').trim();
          const lower = cleanDescription.toLowerCase();
          const glazing = /glazing|ruiten|glas\b/.test(lower);
          const keuring = /keuring|keuringsrit|keuren/.test(lower);
          if (!transportTasks.some(task => task.bus === bus)) {
            transportTasks.push({ bus, description: cleanDescription, glazing, keuring, extra: !glazing && !keuring });
          }
        };
        const clauses = sectionText.split(/\s*&+\s*/).map(part => part.trim()).filter(Boolean);
        for (const clause of clauses) {
          const matches = Array.from(clause.matchAll(/\b\d{4}\b/g));
          if (!matches.length) continue;
          const prefix = clause.slice(0, matches[0].index ?? 0).replace(/[:\s-]+$/g, '').trim();
          const last = matches[matches.length - 1];
          const suffix = clause.slice((last.index ?? 0) + last[0].length).replace(/^[\s:,-]+/g, '').trim();
          const description = prefix || (matches.length === 1 ? suffix : '');
          matches.forEach(match => addTask(match[0], description));
        }
      }
    }
  } catch (error) {
    console.warn('OC-data voor Koerdienst-PDF kon niet worden opgehaald:', error);
  }

  const glazingTasks = transportTasks.filter(task => task.glazing);
  const keuringTasks = transportTasks.filter(task => task.keuring);
  const automaticExtraTasks = transportTasks.filter(task => task.extra);

  // Dit is dezelfde A4-staand/halve-A4 PDF-opmaak als de Download PDF-knop
  // in KoerdienstView.tsx: twee kolommen, dezelfde secties, rijen en schrijflijnen.
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 7;
  const gap = 6;
  const colWidth = (pageWidth - margin * 2 - gap) / 2;
  const leftX = margin;
  const rightX = margin + colWidth + gap;
  const halfPageHeight = pageHeight / 2;

  const [year, month, day] = date.split('-').map(Number);
  const workDateLabel = new Intl.DateTimeFormat('nl-BE', {
    timeZone: OC_PLANNING_TIME_ZONE, weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
  }).format(new Date(Date.UTC(year, month - 1, day, 12)));

  const header = () => {
    pdf.setFillColor(23, 32, 43);
    pdf.roundedRect(margin, 5, pageWidth - margin * 2, 19, 2, 2, 'F');
    pdf.setFillColor(255, 220, 0);
    pdf.roundedRect(margin + 3, 8, 1.6, 13, 0.8, 0.8, 'F');
    pdf.setTextColor(255, 220, 0);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(7);
    pdf.text('DAGELIJKSE KOERWERKING', margin + 8, 10.5);
    pdf.setTextColor(255, 255, 255);
    pdf.setFontSize(15);
    pdf.text('KOERDIENST UITVOEREN', margin + 8, 17.2);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(6.2);
    pdf.setTextColor(255, 220, 0);
    pdf.text('AANGEMAAKT DOOR: ' + creatorName, pageWidth - margin - 4, 10.5, { align: 'right', maxWidth: pageWidth * 0.48 });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(6.5);
    pdf.setTextColor(225, 231, 239);
    pdf.text(workDateLabel + '  ·  ' + generatedTime, pageWidth - margin - 4, 16.5, { align: 'right', maxWidth: pageWidth * 0.48 });
  };
  const section = (x: number, y: number, width: number, title: string) => {
    pdf.setFillColor(23, 32, 43);
    pdf.roundedRect(x, y, width, 6, 1.2, 1.2, 'F');
    pdf.setTextColor(255, 220, 0);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(7.2);
    pdf.text(title.toUpperCase(), x + 2.5, y + 4.1);
    return y + 8;
  };
  const compactRow = (x: number, y: number, width: number, label: string, value: string, index: number) => {
    if (index % 2 === 0) {
      pdf.setFillColor(245, 247, 250);
      pdf.roundedRect(x, y - 3.2, width, 5.2, 0.8, 0.8, 'F');
    }
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(7);
    pdf.setTextColor(23, 32, 43);
    pdf.text(label, x + 2, y);
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(51, 65, 85);
    const available = width - Math.min(34, pdf.getTextWidth(label) + 5) - 3;
    const lines = pdf.splitTextToSize(value || '-', Math.max(15, available));
    pdf.text(lines.slice(0, 1), x + Math.min(34, pdf.getTextWidth(label) + 5), y);
    return y + 5.4;
  };
  const writingLines = (x: number, y: number, width: number, count: number, label?: string) => {
    if (label) {
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(6.2);
      pdf.setTextColor(100, 116, 139);
      pdf.text(label, x + 1, y);
      y += 2.5;
    }
    pdf.setDrawColor(190, 199, 210);
    for (let index = 0; index < count; index++) {
      y += 5.2;
      pdf.line(x + 1, y, x + width - 1, y);
    }
    return y + 2;
  };

  header();
  let leftY = 28;
  let rightY = 28;
  leftY = section(leftX, leftY, colWidth, 'PUT · OC PLANNING');
  if (putAssignments.length) {
    putAssignments.forEach((item, index) => { leftY = compactRow(leftX, leftY, colWidth, item.put + '  ' + item.bus, item.description, index); });
  } else {
    leftY = compactRow(leftX, leftY, colWidth, '', 'Geen toegewezen bussen', 0);
  }
  leftY += 1;
  leftY = section(leftX, leftY, colWidth, 'GLAZING');
  if (glazingTasks.length) glazingTasks.forEach((item, index) => { leftY = compactRow(leftX, leftY, colWidth, item.bus, item.description, index); });
  else leftY = compactRow(leftX, leftY, colWidth, '', 'Geen opdrachten', 0);

  leftY += 1;
  leftY = section(leftX, leftY, colWidth, 'WASBUSSEN');
  const washRows = getStoredWashRows(record.wasbussen);
  pdf.setFillColor(235, 239, 244);
  pdf.roundedRect(leftX, leftY - 2.5, colWidth, 5, 0.8, 0.8, 'F');
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(6.2);
  pdf.setTextColor(71, 85, 105);
  pdf.text('LOOP', leftX + 2, leftY + 0.7);
  pdf.text('BUS', leftX + 23, leftY + 0.7);
  pdf.text('BINNEN', leftX + 54, leftY + 0.7);
  pdf.text('BUITEN', leftX + 74, leftY + 0.7);
  leftY += 6;
  washRows.forEach((item, index) => {
    if (index % 2 === 0) {
      pdf.setFillColor(245, 247, 250);
      pdf.roundedRect(leftX, leftY - 3.2, colWidth, 5.2, 0.8, 0.8, 'F');
    }
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(7);
    pdf.setTextColor(23, 32, 43);
    pdf.text(item.loop, leftX + 2, leftY);
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(51, 65, 85);
    pdf.text(String(washBuses[index] || '________'), leftX + 23, leftY);
    pdf.text(item.binnen, leftX + 54, leftY);
    pdf.text(item.buiten, leftX + 74, leftY);
    leftY += 5.4;
  });

  rightY = section(rightX, rightY, colWidth, 'KEURING');
  if (keuringTasks.length) keuringTasks.forEach((item, index) => { rightY = compactRow(rightX, rightY, colWidth, item.bus, item.description, index); });
  else rightY = compactRow(rightX, rightY, colWidth, '', 'Geen opdrachten', 0);
  rightY = writingLines(rightX, rightY + 1, colWidth, 3, 'AANVULLINGEN / NOTITIES');
  rightY += 1;
  rightY = section(rightX, rightY, colWidth, 'EXTRA');
  let extraIndex = 0;
  automaticExtraTasks.forEach(item => { rightY = compactRow(rightX, rightY, colWidth, item.bus, item.description || 'Extra opdracht', extraIndex++); });
  (record.extra || []).forEach(item => { rightY = compactRow(rightX, rightY, colWidth, 'Manueel', item.text, extraIndex++); });
  if (!extraIndex) rightY = compactRow(rightX, rightY, colWidth, '', 'Geen extra opdrachten', 0);
  rightY = writingLines(rightX, rightY + 1, colWidth, 4, 'VRIJE EXTRA OPDRACHTEN / NOTITIES');

  pdf.setDrawColor(226, 232, 240);
  pdf.line(margin, halfPageHeight - 4.5, pageWidth - margin, halfPageHeight - 4.5);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(5.8);
  pdf.setTextColor(100, 116, 139);
  pdf.text('KOERWERKING · INTERNE KOERDIENSTFICHE', margin, halfPageHeight - 2);
  pdf.text('A4 STAAND · HALVE PAGINA', pageWidth - margin, halfPageHeight - 2, { align: 'right' });

  return Buffer.from(pdf.output('arraybuffer'));
}
async function handleTelegramConversation(chatId: number, text: string, userName: string): Promise<boolean> {
  const conversations = db.telegramWasbusConversations || {};
  const conversation = conversations[String(chatId)];
  if (!conversation) return false;

  const answer = text.trim();
  if (conversation.step === 'date') {
    let date: string;
    if (/^(vandaag|vandaag graag)$/i.test(answer)) date = belgianDateKey(0);
    else if (/^(morgen|morgen graag)$/i.test(answer)) date = belgianDateKey(1);
    else {
      const parsed = parseTelegramDate(answer);
      if (!parsed) {
        await sendTelegramReply(chatId, '❗ Ik herken die datum niet. Antwoord met <b>vandaag</b>, <b>morgen</b> of bijvoorbeeld <code>01-12-2026</code>.');
        return true;
      }
      date = String(parsed.year) + '-' + String(parsed.month).padStart(2, '0') + '-' + String(parsed.day).padStart(2, '0');
    }
    conversation.date = date;
    conversation.userName = userName || conversation.userName;
    conversation.updatedAt = new Date().toISOString();
    const parts = date.split('-').map(Number);
    const readableDate = escapeTelegramHtml(telegramDateLabel(parts[0], parts[1], parts[2]));

    if (conversation.kind === 'extra') {
      conversation.step = 'extra-text';
      saveDatabase(db);
      await sendTelegramReply(chatId, '📅 Prima! Voor <b>' + readableDate + '</b>.\n\nTyp nu de extra opdracht die ik aan de Koerdienst-fiche moet toevoegen.');
      return true;
    }

    if (conversation.kind === 'waske') {
      const record = (db.koerDienstRecords || []).find(item => item.date === date);
      let buses = ['', '', ''];
      try {
        const parsed = JSON.parse(record?.wasbussen || '{}');
        if (Array.isArray(parsed.buses)) buses = [...parsed.buses, '', '', ''].slice(0, 3).map((value: unknown) => String(value || ''));
        else if (typeof parsed.bus === 'string') buses[0] = parsed.bus;
      } catch {
        if (record?.wasbussen && !record.wasbussen.startsWith('{')) buses[0] = record.wasbussen;
      }
      delete conversations[String(chatId)];
      db.telegramWasbusConversations = conversations;
      saveDatabase(db);
      const loops = getStoredWashRows(record?.wasbussen || '');
      const lines = loops.map((item, index) =>
        '🧺 <b>Loop ' + item.loop + '</b>\n🚌 Bus: <b>' + escapeTelegramHtml(buses[index] || 'Niet ingevuld') +
        '</b>\n🕘 Binnen: ' + item.binnen + '\n🕒 Buiten: ' + item.buiten
      );
      await sendTelegramReply(chatId,
        '🧼 <b>WASBUSSEN</b>\n📅 ' + readableDate + '\n\n' + lines.join('\n\n') +
        (record ? '\n\n<em>Opgehaald uit Koerdienst.</em>' : '\n\n⚠️ Er is nog geen wasbusplanning opgeslagen voor deze datum.')
      );
      return true;
    }

    conversation.kind = 'wasbus';
    conversation.step = 'bus';
    conversation.buses = [];
    saveDatabase(db);
    await sendTelegramReply(chatId, '📅 Prima! Wasbussen voor <b>' + readableDate + '</b>.\n\nGeef nu het busnummer voor loop <b>15.51</b>. (4 cijfers, of <code>/</code> als er geen bus is.)');
    return true;
  }

  if (conversation.step === 'extra-text') {
    if (!answer || answer.length > 500) {
      await sendTelegramReply(chatId, '❗ Geef een opdracht in van maximaal 500 tekens.');
      return true;
    }
    const date = conversation.date!;
    db.koerDienstRecords = db.koerDienstRecords || [];
    const existingIndex = db.koerDienstRecords.findIndex(item => item.date === date);
    const previous = existingIndex >= 0 ? db.koerDienstRecords[existingIndex] : null;
    const record: KoerDienstRecord = {
      date,
      wasbussen: previous?.wasbussen || '',
      extra: [...(previous?.extra || []), { id: 'telegram-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), text: answer }],
      updatedAt: new Date().toISOString(),
      updatedBy: conversation.userName || userName || 'Telegram',
    };
    if (existingIndex >= 0) db.koerDienstRecords[existingIndex] = record;
    else db.koerDienstRecords.push(record);
    delete conversations[String(chatId)];
    db.telegramWasbusConversations = conversations;
    saveDatabase(db);
    const parts = date.split('-').map(Number);
    await sendTelegramReply(chatId,
      '✅ <b>Extra opdracht toegevoegd!</b>\n📅 ' + escapeTelegramHtml(telegramDateLabel(parts[0], parts[1], parts[2])) +
      '\n\n📝 ' + escapeTelegramHtml(answer) +
      '\n\nDe opdracht staat nu bij EXTRA op de <a href="https://koerwerking.capturedcode.com/koerdienst">Koerdienst-pagina</a>.'
    );
    return true;
  }

  if (!isValidTelegramBusNumber(answer)) {
    const loop = ['15.51', '17.06', '18.28'][conversation.buses.length] || '15.51';
    await sendTelegramReply(chatId, '❗ Geef een busnummer van 4 cijfers in voor loop <b>' + loop + '</b>, of <code>/</code> als er geen bus is.');
    return true;
  }

  conversation.buses.push(/^\/+$/.test(answer) || /^(geen|geen bus|nvt)$/i.test(answer) ? '' : answer);
  conversation.updatedAt = new Date().toISOString();
  const loops = ['15.51', '17.06', '18.28'];
  if (conversation.buses.length < 3) {
    saveDatabase(db);
    await sendTelegramReply(chatId, '✅ Loop <b>' + loops[conversation.buses.length - 1] + '</b> genoteerd.\n\nWelk busnummer hoort bij loop <b>' + loops[conversation.buses.length] + '</b>?');
    return true;
  }

  const date = conversation.date!;
  db.koerDienstRecords = db.koerDienstRecords || [];
  const existingIndex = db.koerDienstRecords.findIndex(item => item.date === date);
  const previous = existingIndex >= 0 ? db.koerDienstRecords[existingIndex] : null;
  const record: KoerDienstRecord = {
    date,
    wasbussen: JSON.stringify({ buses: conversation.buses }),
    extra: previous?.extra || [],
    updatedAt: new Date().toISOString(),
    updatedBy: conversation.userName || userName || 'Telegram',
  };
  if (existingIndex >= 0) db.koerDienstRecords[existingIndex] = record;
  else db.koerDienstRecords.push(record);
  delete conversations[String(chatId)];
  db.telegramWasbusConversations = conversations;
  saveDatabase(db);
  const parts = date.split('-').map(Number);
  await sendTelegramReply(chatId,
    '🎉 <b>Wasbussen opgeslagen!</b>\n📅 ' + escapeTelegramHtml(telegramDateLabel(parts[0], parts[1], parts[2])) + '\n\n' +
    loops.map((loop, index) => '• <b>' + loop + ':</b> ' + (conversation.buses[index] || 'Geen bus')).join('\n') +
    '\n\nDe gegevens staan nu op de Koerdienst-pagina: <a href="https://koerwerking.capturedcode.com/koerdienst">Koerdienst uitvoeren</a>.'
  );
  return true;
}

async function handleTelegramPlanningCommand(chatId: number, command: string, args: string, telegramUserName = 'Telegram'): Promise<void> {
  if (command === 'start' || command === 'help' || command === 'hulp') {
    await sendTelegramReply(chatId,
      '🤖 <b>Koerwerking Planning</b>\n\n' +
      '<b>/wasbus</b> start het invoeren van de wasbussen voor vandaag, morgen of een datum.\n' +
      '<b>/waske</b> toont de wasbussen voor vandaag of morgen.\n' +
      '<b>/extra</b> voegt een manuele extra opdracht toe aan de Koerdienst-fiche.\n' +
      '<b>/koerke</b> stuurt de Koerdienst-PDF van vandaag; geef optioneel een datum mee.\n\n' +
      '<b>/final</b> gevolgd door een datum: definitieve teamplanning\n' +
      'Voorbeeld: <code>/final 30-11-2026</code>\n\n' +
      '<b>/oc</b> gevolgd door een datum: OC-posities P20 t/m P12\n' +
      'Voorbeeld: <code>/oc 30-11-2026</code>\n\n' +
      'Zonder datum gebruikt de bot vandaag.'
    );
    return;
  }

  if (command === 'wasbus') {
    db.telegramWasbusConversations = db.telegramWasbusConversations || {};
    db.telegramWasbusConversations[String(chatId)] = { kind: 'wasbus', step: 'date', buses: [], updatedAt: new Date().toISOString(), userName: telegramUserName };
    saveDatabase(db);
    await sendTelegramReply(chatId, '🧺 <b>WASBUSSEN INVOEREN</b>\n\nVoor welke dag is de wasbusplanning?\n\nAntwoord met <b>vandaag</b>, <b>morgen</b> of geef zelf een datum in, bijvoorbeeld <code>01-12-2026</code>.');
    return;
  }

  if (command === 'waske') {
    db.telegramWasbusConversations = db.telegramWasbusConversations || {};
    db.telegramWasbusConversations[String(chatId)] = {
      kind: 'waske', step: 'date', buses: [], updatedAt: new Date().toISOString(), userName: telegramUserName,
    };
    saveDatabase(db);
    await sendTelegramReply(chatId,
      '🧼 <b>WASBUSSEN OPVRAGEN</b>\n\nVoor welke dag wil je de wasbussen zien?\n\nAntwoord met <b>vandaag</b> of <b>morgen</b>.'
    );
    return;
  }

  if (command === 'extra') {
    db.telegramWasbusConversations = db.telegramWasbusConversations || {};
    db.telegramWasbusConversations[String(chatId)] = {
      kind: 'extra', step: 'date', buses: [], updatedAt: new Date().toISOString(), userName: telegramUserName,
    };
    saveDatabase(db);
    await sendTelegramReply(chatId,
      '📝 <b>EXTRA OPDRACHT TOEVOEGEN</b>\n\n' +
      'Voor wanneer moet de opdracht op de Koerdienst-fiche komen?\n\n' +
      'Antwoord met <b>vandaag</b>, <b>morgen</b> of geef zelf een datum in, bijvoorbeeld <code>01-12-2026</code>.'
    );
    return;
  }

  if (command === 'koerke') {
    const parsed = args ? parseTelegramDate(args) : parseTelegramDate(belgianDateKey());
    if (!parsed) {
      await sendTelegramReply(chatId, '❗ Ongeldige datum. Gebruik bijvoorbeeld <code>/koerke 01-12-2026</code>.');
      return;
    }
    const date = `${parsed.year}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
    await sendTelegramReply(chatId, '📄 Ik maak de Koerdienst-PDF klaar...');
    const pdf = await createKoerdienstPdf(date, telegramUserName);
    await sendTelegramDocument(chatId, pdf, `Koerdienst-${date}.pdf`, `🚍 Koerdienstfiche · ${telegramDateLabel(parsed.year, parsed.month, parsed.day)}`);
    return;
  }

  if (command !== 'final' && command !== 'oc') {
    await sendTelegramReply(chatId, 'Onbekend commando. Gebruik /help voor de beschikbare commando’s.');
    return;
  }

  const parsedDate = args ? parseTelegramDate(args) : parseTelegramDate(
    new Intl.DateTimeFormat('en-CA', { timeZone: OC_PLANNING_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  );
  if (!parsedDate) {
    await sendTelegramReply(chatId, '❗ Ongeldige datum. Gebruik bijvoorbeeld <code>/final 30-11-2026</code>.');
    return;
  }
  const { year, month, day } = parsedDate;
  const dateLabel = telegramDateLabel(year, month, day);

  if (command === 'final') {
    // De Final Planning-pagina (/FL-planning) gebruikt de definitieve maanddata
    // uit db.plannings.finalDays. Neem uitsluitend teamleden mee waarvan de
    // maandplanning effectief als definitief is afgesloten.
    const finalizedAssignments = db.users
      .filter(user => {
        if (!user.isActive) return false;
        const role = (user.role || '').trim().toLowerCase();
        return role !== 'planning' && role !== 'planner';
      })
      .map(user => {
        const planning = db.plannings.find(item =>
          item.userId === user.id && item.year === year && item.month === month
        );
        const finalDays = planning?.finalDays || {};
        const hasFinalDay = Object.prototype.hasOwnProperty.call(finalDays, day);
        if (!planning?.isFinal && !hasFinalDay) return null;
        const shift = typeof finalDays[day] === 'string' ? finalDays[day].trim() : '';
        return { name: user.name, shift };
      })
      .filter((item): item is { name: string; shift: string } => item !== null);

    if (finalizedAssignments.length === 0) {
      await sendTelegramReply(chatId,
        `⚠️ Voor <b>${escapeTelegramHtml(dateLabel)}</b> staat geen definitieve teamplanning in <a href="https://koerwerking.capturedcode.com/FL-planning">Final Planning</a>.`
      );
      return;
    }

    const labels: Record<string, string> = {
      V: '🌅 Vroeg', D: '☀️ Dag', L: '🌙 Laat', R: '🛌 Rust', X: '🆓 Vrij',
    };
    const grouped = ['V', 'D', 'L', 'R', 'X'].map(code => ({
      code,
      names: finalizedAssignments.filter(item => item.shift.toUpperCase() === code).map(item => item.name),
    })).filter(group => group.names.length);
    const unknown = finalizedAssignments.filter(item =>
      item.shift && !['V', 'D', 'L', 'R', 'X'].includes(item.shift.toUpperCase())
    );
    const missing = finalizedAssignments.filter(item => !item.shift);

    const lines = grouped.map(group =>
      `<b>${labels[group.code]}:</b>\n${group.names.map(name => '• ' + escapeTelegramHtml(name)).join('\n')}`
    );
    if (unknown.length) {
      lines.push('<b>Andere codes:</b>\n' + unknown.map(item =>
        `• ${escapeTelegramHtml(item.name)}: ${escapeTelegramHtml(item.shift)}`
      ).join('\n'));
    }
    if (missing.length) {
      lines.push('<b>Nog geen dienstcode:</b>\n' + missing.map(item =>
        '• ' + escapeTelegramHtml(item.name)
      ).join('\n'));
    }

    await sendTelegramReply(chatId,
      `📋 <b>DEFINITIEVE TEAMPLANNING</b>\n📅 ${escapeTelegramHtml(dateLabel)}\n<a href="https://koerwerking.capturedcode.com/FL-planning">Open Final Planning</a>\n━━━━━━━━━━━━━━━━\n\n` +
      (lines.length ? lines.join('\n\n') : 'Geen diensten geregistreerd voor deze datum.')
    );
    return;
  }

  try {
    const manifest = await fetchOCPlanningManifest();
    const daySlides = (manifest.slides || []).filter(slide => slide.dated);
    if (!daySlides.length) {
      await sendTelegramReply(chatId, '⚠️ Er is momenteel geen OC-dagplanning beschikbaar.');
      return;
    }
    const slides = await Promise.all(daySlides.map(async slide => ({
      ...slide, html: await fetchOCPlanningSlideHtml(slide.id),
    })));
    // Kies alleen een dagplanning waarvan de datum in de titel voorkomt.
    const paddedDay = String(day).padStart(2, '0');
    const paddedMonth = String(month).padStart(2, '0');
    const dateTokensWithYear = [
      `${paddedDay}-${paddedMonth}-${year}`,
      `${day}-${paddedMonth}-${year}`,
      `${year}-${paddedMonth}-${paddedDay}`,
      `${paddedDay}/${paddedMonth}/${year}`,
    ];
    // De OC-kiosk gebruikt voor dagplanningtitels vaak alleen DD/MM (bv. 01/12).
    // Accepteer daarom ook een datum zonder jaartal, maar uitsluitend in titel/ID.
    const dateTokensWithoutYear = [
      `${paddedDay}/${paddedMonth}`,
      `${day}/${paddedMonth}`,
      `${paddedDay}-${paddedMonth}`,
      `${day}-${paddedMonth}`,
    ];
    const target = slides.find(slide => {
      const haystack = `${slide.title} ${slide.id}`;
      return dateTokensWithYear.some(token => haystack.includes(token)) ||
        dateTokensWithoutYear.some(token => haystack.includes(token));
    });
    if (!target) {
      await sendTelegramReply(chatId, `⚠️ Geen OC-dagplanning gevonden voor <b>${escapeTelegramHtml(dateLabel)}</b>.\nDe OC-kiosk toont mogelijk alleen de actuele dag.`);
      return;
    }
    const positions = extractOCParkNumbers(target.html);
    const trolleyloodsText = extractTrolleyloodsText(target.html);
    const transportText = extractTransportDoorKoerText(target.html).trim();
    // Een lege sectie of uitsluitend "/" betekent dat er geen opdrachten zijn.
    const transportContent = !transportText || /^\/+$/u.test(transportText)
      ? 'geen opdrachten'
      : escapeTelegramHtml(transportText);

    await sendTelegramReply(chatId,
      `🚌 <b>OC PLANNING</b>\n📅 ${escapeTelegramHtml(dateLabel)}\n━━━━━━━━━━━━━━━━\n\n` +
      positions.join('\n') +
      `\n\n<b>🚎 Trolleyloods:</b> ${trolleyloodsText ? escapeTelegramHtml(trolleyloodsText) : '—'}` +
      `\n\n<b>🚍 Transport door Koer:</b>\n${transportContent}`
    );
  } catch (error) {
    console.error('Telegram OC-commando mislukt:', error);
    await sendTelegramReply(chatId, '❌ De OC-planning kon momenteel niet worden opgehaald.');
  }
}

async function startServer() {
  const app = express();
  app.use(express.json());

  // Webhook voor inkomende Telegram-updates. Beveiligd met TELEGRAM_WEBHOOK_SECRET.
  app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret || req.header('X-Telegram-Bot-Api-Secret-Token') !== secret) {
      return res.sendStatus(401);
    }
  
    const update = req.body as {
      message?: { text?: string; chat?: { id?: number }; from?: { is_bot?: boolean; first_name?: string; last_name?: string } };
    };
    const message = update?.message;
    const chatId = message?.chat?.id;
    if (!message?.text || typeof chatId !== 'number' || message.from?.is_bot) return res.sendStatus(200);
  
    const parsed = parseTelegramCommand(message.text);
  
    // Telegram vereist een snelle 200-ontvangstbevestiging.
    res.sendStatus(200);
    try {
      const senderName = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ') || 'Telegram';
      if (parsed.command) {
        await handleTelegramPlanningCommand(chatId, parsed.command, parsed.args, senderName);
      } else {
        await handleTelegramConversation(chatId, message.text, senderName);
      }
    } catch (error) {
      console.error('Telegram-commando mislukt:', error);
      try { await sendTelegramReply(chatId, '❌ Er ging iets mis bij het ophalen van de planning.'); } catch (sendError) {
        console.error('Telegram-foutantwoord kon niet worden verstuurd:', sendError);
      }
    }
  });

  // Initialize Firebase Cloud Firestore connection
  initFirebase();
  try {
    const remoteData = await fetchRemoteDatabase();
    if (remoteData && remoteData.users && remoteData.users.length > 0) {
      console.log('🔥 Loaded database state from Cloud Firestore successfully.');
      db = {
  koerDienstRecords: Array.isArray((remoteData as any).koerDienstRecords) ? (remoteData as any).koerDienstRecords : db.koerDienstRecords || [],
  telegramWasbusConversations: (remoteData as any).telegramWasbusConversations || db.telegramWasbusConversations || {},
  users: remoteData.users,
  specialDays: Array.isArray(remoteData.specialDays) ? remoteData.specialDays : db.specialDays || [],
  plannings: remoteData.plannings || [],
  sessions: db.sessions || {},
  maintenance: remoteData.maintenance || db.maintenance || {
    enabled: false,
    updatedAt: null,
    updatedBy: null,
  },
};
      saveDatabase(db);
    } else {
      console.log('🔥 Seeding initial database to Cloud Firestore project:', firebaseConfig.projectId);
      await saveRemoteDatabase(db);
    }
  } catch (err) {
    console.warn('Firebase initial sync deferred/offline:', err);
  }

  // === SPECIAL NON-PLANNING DAYS ===
  // Available to signed-in users; modifications are admin-only.
  app.get('/api/special-days', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    res.json({ specialDays: db.specialDays || [] });
  });

  app.post('/api/admin/special-days', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { date, type } = req.body || {};
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !['replacementHoliday', 'strike'].includes(type)) {
      return res.status(400).json({ error: 'Kies een geldige datum en type.' });
    }
    const parsed = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      return res.status(400).json({ error: 'De datum is ongeldig.' });
    }
    db.specialDays = db.specialDays || [];
    const existing = db.specialDays.findIndex((day) => day.date === date);
    const entry: StoredSpecialDay = {
      date,
      type,
      createdAt: new Date().toISOString(),
      createdBy: req.user?.name || 'Admin',
    };
    if (existing >= 0) db.specialDays[existing] = entry;
    else db.specialDays.push(entry);
    db.specialDays.sort((a, b) => a.date.localeCompare(b.date));
    saveDatabase(db);
    res.json({ success: true, specialDays: db.specialDays });
  });

  app.delete('/api/admin/special-days/:date', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const date = String(req.params.date || '');
    db.specialDays = (db.specialDays || []).filter((day) => day.date !== date);
    saveDatabase(db);
    res.json({ success: true, specialDays: db.specialDays });
  });

  // === AUTHENTICATION ENDPOINTS ===

  // Public: Check Initial Setup info / Demo accounts for easy onboarding
  app.get('/api/auth/setup-info', (req, res) => {
    const hasAdmin = db.users.some(u => u.isAdmin && u.isActive);
    
    // Dynamic list of active users to show on login helper if desired
    const dynamicPresets = db.users
      .filter(u => u.isActive && u.rawCode)
      .slice(0, 6)
      .map(u => ({
        name: u.name,
        code: u.rawCode!,
        rights: u.isAdmin
          ? 'Volledige beheerderstoegang'
          : u.canEditPlanning && u.canViewOverview
          ? 'Planning + Teamoverzicht'
          : u.canEditPlanning
          ? 'Alleen eigen planning'
          : 'Alleen teamoverzicht',
      }));

    res.json({
      hasAdmin,
      demoPresets: dynamicPresets.length > 0 ? dynamicPresets : [
        { name: 'Beheerder (Admin)', code: 'ADM-7701-NT', rights: 'Volledige beheerderstoegang' },
      ],
    });
  });

  // Login with single access code
  app.post('/api/auth/login', (req, res) => {
    const { accessCode } = req.body;
    if (!accessCode || typeof accessCode !== 'string' || accessCode.trim().length === 0) {
      return res.status(400).json({ error: 'Voer een geldige toegangscode in.' });
    }

    const cleanInput = accessCode.trim();
    const cleanUpper = cleanInput.toUpperCase();
    const strippedInput = cleanUpper.replace(/[^A-Z0-9]/g, '');

    // Admin-login gebeurt uitsluitend met een geldige persoonlijke toegangscode.
    // Een algemeen woord zoals ADMIN mag nooit een beheerderssessie aanmaken.

    const variants = getPossibleCodeVariants(cleanInput);
    let user: StoredUser | undefined;

    // 1. Check direct seed codes first
    for (const variant of variants) {
      const stripped = variant.replace(/[^A-Z0-9]/g, '');
      const seedUserId = SEED_CODE_MAP[variant] || SEED_CODE_MAP[stripped];
      if (seedUserId) {
        user = db.users.find(u => u.id === seedUserId);
        if (user) break;
      }
    }

    // 2. Check direct rawCode match
    if (!user) {
      user = db.users.find(u => {
        if (!u.rawCode) return false;
        const uRawUpper = u.rawCode.toUpperCase();
        const uStripped = uRawUpper.replace(/[^A-Z0-9]/g, '');
        return variants.includes(u.rawCode) || variants.includes(uRawUpper) || uStripped === strippedInput;
      });
    }

    // 3. Check hashed codes
    if (!user) {
      for (const variant of variants) {
        const codeHash = hashAccessCode(variant);
        user = db.users.find(u => u.accessCodeHash === codeHash);
        if (user) break;
      }
    }

    if (!user) {
      return res.status(401).json({
        error: 'De ingevoerde toegangscode is ongeldig.'
      });
    }

    if (!user.isActive) {
      return res.status(403).json({ error: 'Je account is momenteel gedeactiveerd.' });
    }

    // Generate secure session token
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = { userId: user.id, createdAt: Date.now() };
    user.lastLoginAt = new Date().toISOString();
    saveDatabase(db);

    res.json({
      token,
      user: sanitizeUser(user),
    });
  });

  // Validate active session
  app.get('/api/auth/session', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    res.json({
      token: req.sessionToken,
      user: sanitizeUser(req.user!),
    });
  });

  // Logout
  app.post('/api/auth/logout', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionToken && db.sessions[req.sessionToken]) {
      delete db.sessions[req.sessionToken];
      saveDatabase(db);
    }
    res.json({ success: true, message: 'Succesvol uitgelogd.' });
  });

  // Change own access code
  app.put('/api/auth/change-password', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { oldCode, newCode } = req.body;
    const userId = req.user!.id;

    if (!oldCode || !newCode || typeof newCode !== 'string' || newCode.trim().length < 6) {
      return res.status(400).json({ error: 'De nieuwe code moet minimaal 6 karakters lang zijn.' });
    }

    const userIndex = db.users.findIndex(u => u.id === userId);
    if (userIndex === -1) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' }); // Should not happen with authMiddleware
    }
    
    const user = db.users[userIndex];

    // Verify old code
    const variants = getPossibleCodeVariants(oldCode);
    let isOldCodeValid = false;
    
    // 1. Check direct rawCode match
    if (user.rawCode) {
        const uRawUpper = user.rawCode.toUpperCase();
        const uStripped = uRawUpper.replace(/[^A-Z0-9]/g, '');
        const oldStripped = oldCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (variants.includes(user.rawCode) || variants.includes(uRawUpper) || uStripped === oldStripped) {
            isOldCodeValid = true;
        }
    }

    // 2. Check hashed codes if not already valid
    if (!isOldCodeValid) {
       for (const variant of variants) {
        const codeHash = hashAccessCode(variant);
        if (user.accessCodeHash === codeHash) {
            isOldCodeValid = true;
            break;
        }
      }
    }
    
    if (!isOldCodeValid) {
        return res.status(401).json({ error: 'De oude toegangscode is onjuist.' });
    }

    // New code is valid, update it
    const normalizedNewCode = normalizeAccessCode(newCode);
    const newCodeHash = hashAccessCode(normalizedNewCode);

    // Check if new code is already in use by another user
    if (db.users.some(u => u.accessCodeHash === newCodeHash && u.id !== userId)) {
      return res.status(400).json({ error: 'Deze nieuwe toegangscode is al in gebruik. Kies een andere.' });
    }

    db.users[userIndex].accessCodeHash = newCodeHash;
    db.users[userIndex].rawCode = normalizedNewCode;
    db.users[userIndex].updatedAt = new Date().toISOString();

    // Invalidate all sessions for this user
    for (const [token, session] of Object.entries(db.sessions)) {
      if (session.userId === userId) {
        delete db.sessions[token];
      }
    }

    saveDatabase(db);

    res.json({
      success: true,
      message: 'Je toegangscode is succesvol gewijzigd. Je wordt nu uitgelogd en kunt met de nieuwe code inloggen.',
    });
  });

// === MAINTENANCE MODE ===

// Publieke endpoint: bezoekers mogen de onderhoudsstatus opvragen.
app.get('/api/maintenance/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  res.json({
    enabled: db.maintenance?.enabled ?? false,
    updatedAt: db.maintenance?.updatedAt ?? null,
    updatedBy: db.maintenance?.updatedBy ?? null,
  });
});

// Beveiligde endpoint: uitsluitend beheerders mogen wijzigen.
app.put(
  '/api/admin/maintenance',
  authMiddleware,
  requireAdminMiddleware,
  (req: AuthenticatedRequest, res: Response) => {
    const { enabled } = req.body;

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({
        error: 'Ongeldige onderhoudsinstelling.',
      });
    }

    db.maintenance = {
      enabled,
      updatedAt: new Date().toISOString(),
      updatedBy: req.user!.name,
    };

    saveDatabase(db);

    return res.json({
      success: true,
      maintenance: db.maintenance,
      message: enabled
        ? 'Onderhoudsmodus ingeschakeld.'
        : 'Onderhoudsmodus uitgeschakeld.',
    });
  }
);

  // === TELEGRAM SCHEDULER BLOCKLIST (ADMIN ONLY) ===

  app.get(
    '/api/admin/telegram-scheduler/blocked',
    authMiddleware,
    requireAdminMiddleware,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const runs = await listBlockedTelegramRuns();
        return res.json({ success: true, runs });
      } catch (error) {
        console.error('[Telegram Scheduler] Blokkeringen laden mislukt:', error);
        return res.status(500).json({ error: 'Blokkeringen konden niet worden geladen.' });
      }
    }
  );

  app.post(
    '/api/admin/telegram-scheduler/blocked',
    authMiddleware,
    requireAdminMiddleware,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const date = typeof req.body?.date === 'string' ? req.body.date : '';
        const time = req.body?.time;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !['04:50', '12:30', '21:00'].includes(time)) {
          return res.status(400).json({ error: 'Kies een geldige datum en een geldig verzendmoment.' });
        }
        await addBlockedTelegramRun(date, time, req.user!.name);
        const runs = await listBlockedTelegramRuns();
        return res.json({ success: true, message: `${date} om ${time} is geblokkeerd.`, runs });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Blokkering toevoegen mislukt.';
        return res.status(400).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/admin/telegram-scheduler/blocked/:runId',
    authMiddleware,
    requireAdminMiddleware,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        await deleteBlockedTelegramRun(String(req.params.runId || ''));
        const runs = await listBlockedTelegramRuns();
        return res.json({ success: true, message: 'Blokkering verwijderd.', runs });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Blokkering verwijderen mislukt.';
        return res.status(400).json({ error: message });
      }
    }
  );

  // === OC PLANNING API ===

  // === GOOGLE CLOUD SCHEDULER AUTHENTICATION ===

const schedulerAuthClient = new OAuth2Client();

async function verifySchedulerRequest(req: Request): Promise<boolean> {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith('Bearer ')) {
    return false;
  }

  const token = authHeader.substring(7).trim();
  const expectedAudience = process.env.SCHEDULER_OIDC_AUDIENCE;
  const allowedEmail = process.env.SCHEDULER_SERVICE_ACCOUNT_EMAIL;

  if (!expectedAudience || !allowedEmail) {
    console.error('Scheduler OIDC-configuratie ontbreekt.');
    return false;
  }

  try {
    const ticket = await schedulerAuthClient.verifyIdToken({
      idToken: token,
      audience: expectedAudience,
    });

    const payload = ticket.getPayload();

    return Boolean(
      payload &&
      payload.email === allowedEmail &&
      payload.email_verified === true
    );
  } catch (error) {
    console.error('Scheduler-authenticatie mislukt:', error);
    return false;
  }
}

/**
 * Genereer een leesbare A4-PDF met alle actuele OC-planningsslides
 * en plaats die in Firebase Storage met een deelbare download-token-URL.
 */
async function createOCPlanningPdfDownloadUrl(
  slides: Array<OCPlanningSlide & { html: string }>
): Promise<string> {
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 16;
  const usableWidth = pageWidth - margin * 2;
  let y = 18;

  const addPageIfNeeded = (height: number) => {
    if (y + height > pageHeight - 16) {
      pdf.addPage();
      y = 18;
    }
  };

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(17);
  pdf.text('OC BUS GBR - DAGPLANNING', margin, y);
  y += 9;

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  pdf.text(
    'Gegenereerd op ' + new Intl.DateTimeFormat('nl-BE', {
      timeZone: OC_PLANNING_TIME_ZONE,
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date()),
    margin,
    y
  );
  y += 10;

  for (const slide of slides) {
    const content = htmlToTelegramText(slide.html);
    if (!content) continue;

    addPageIfNeeded(16);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    const titleLines = pdf.splitTextToSize(slide.title, usableWidth);
    pdf.text(titleLines, margin, y);
    y += titleLines.length * 6 + 2;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9.5);
    const safeContent = content
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, ' ');
    const lines = pdf.splitTextToSize(safeContent, usableWidth);

    for (const line of lines) {
      addPageIfNeeded(5);
      pdf.text(line, margin, y);
      y += 4.6;
    }
    y += 6;
  }

  const arrayBuffer = pdf.output('arraybuffer');
  return uploadPublicOCPlanningPdf(Buffer.from(arrayBuffer));
}



async function sendOCPlanningUpdateToTelegram(
  slides: Array<OCPlanningSlide & { html: string }>
): Promise<void> {
  const transportSections = slides
    .map(slide => extractTransportDoorKoerText(slide.html))
    .filter(Boolean);

  // Een wijziging buiten "Transport door Koer" mag geen Telegram-bericht opleveren.
  if (transportSections.length === 0) {
    console.log('OC Planning gewijzigd; geen inhoudelijke wijziging gevonden bij Transport door Koer. Geen Telegram-bericht verstuurd.');
    return;
  }

  const heading =
    '🚌 <b>OC BUS GBR · DAGPLANNING GEWIJZIGD</b>\n' +
    `🔗 <a href="${OC_PLANNING_APP_URL}">Open OC planning</a>\n\n`;
  const content = transportSections
    .map(section => escapeTelegramHtml(section))
    .join('\n\n');
  const message = `${heading}<b>Transport door Koer:</b>\n${content}`;

  // De inhoud van deze sectie is normaal kort. Toch blijft de Telegram-limiet bewaakt.
  const maxLength = 3500;
  if (message.length <= maxLength) {
    const sent = await sendTelegramNotification(message);
    if (!sent) throw new Error('Telegram kon de wijzigingsmelding niet versturen.');
    return;
  }

  let remaining = content;
  let firstMessage = true;
  while (remaining.length > 0) {
    const currentHeading = firstMessage
      ? heading + '<b>Transport door Koer:</b>\n'
      : heading + '<b>Transport door Koer (vervolg):</b>\n';
    const available = maxLength - currentHeading.length;
    let splitAt = remaining.lastIndexOf('\n', available);
    if (splitAt < Math.floor(available * 0.5)) splitAt = available;

    const chunk = remaining.slice(0, splitAt).trim();
    const sent = await sendTelegramNotification(currentHeading + chunk);
    if (!sent) throw new Error('Telegram kon de wijzigingsmelding niet versturen.');

    remaining = remaining.slice(splitAt).trim();
    firstMessage = false;
  }
}

// === AUTOMATISCHE TELEGRAM-UPDATES OP VASTE TIJDSTIPPEN ===
// De tijden worden altijd geïnterpreteerd volgens de Belgische tijdzone.
const OC_PLANNING_DAILY_UPDATE_TIMES = new Set(['04:50', '12:30', '21:00']);
let ocPlanningScheduleStarted = false;
let lastOCPlanningScheduledRunKey: string | null = null;
let scheduledOCPlanningSendInProgress = false;

function getBelgianDateTimeParts(date: Date): { dateKey: string; timeKey: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: OC_PLANNING_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    dateKey: `${values.year}-${values.month}-${values.day}`,
    timeKey: `${values.hour}:${values.minute}`,
  };
}

async function sendCurrentOCPlanningToTelegram(): Promise<void> {
  const manifest = await fetchOCPlanningManifest();

  if (!manifest.slides || manifest.slides.length === 0) {
    throw new Error('Er zijn geen actieve OC Planning-slides om te versturen.');
  }

  const slides = await Promise.all(
    manifest.slides.map(async slide => ({
      ...slide,
      html: await fetchOCPlanningSlideHtml(slide.id),
    }))
  );

  const now = new Date();

  const dateLabel = new Intl.DateTimeFormat('nl-BE', {
    timeZone: OC_PLANNING_TIME_ZONE,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  const timeLabel = new Intl.DateTimeFormat('nl-BE', {
    timeZone: OC_PLANNING_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);

  const heading =
    `🚌 <b>OC BUS GBR</b>\n` +
    `🔗 <a href="${OC_PLANNING_APP_URL}">Open OC planning</a>\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `📅 ${escapeTelegramHtml(dateLabel)}\n` +
    `🕒 Update om ${timeLabel}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n`;

  const maxLength = 3500;
  const messages: string[] = [];
  let message = heading;

  const orderedSlides = [
    ...slides.filter(slide => !slide.dated),
    ...slides.filter(slide => slide.dated),
  ];

  for (const slide of orderedSlides) {
    const isDayPlanning = slide.dated;
    const category = isDayPlanning ? '📋 DAGPLANNING' : '📢 MEDEDELING';

    const content = htmlToTelegramText(slide.html)
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!content) continue;

    const section =
      `${category}\n` +
      `<b>${escapeTelegramHtml(slide.title)}</b>\n` +
      `──────────────────\n` +
      `${escapeTelegramHtml(content)}\n\n`;

    if ((message + section).length > maxLength && message !== heading) {
      messages.push(message.trim());
      message = heading;
    }

    let remaining = section;

    while ((message + remaining).length > maxLength) {
      const available = maxLength - message.length;

      if (available <= 0) {
        messages.push(message.trim());
        message = heading;
        continue;
      }

      let splitAt = remaining.lastIndexOf('\n', available);

      if (splitAt < Math.floor(available * 0.5)) {
        splitAt = available;
      }

      messages.push(
        (message + remaining.slice(0, splitAt)).trim()
      );

      remaining = remaining.slice(splitAt).trimStart();
      message = heading;
    }

    message += remaining;
  }

  if (message.trim() !== heading.trim()) {
    messages.push(message.trim());
  }

  if (messages.length === 0) {
    throw new Error('De OC Planning leverde geen inhoud op om te versturen.');
  }

  const downloadUrl = await createOCPlanningPdfDownloadUrl(slides);
  messages[messages.length - 1] +=
    `\n\n📥 <a href="${downloadUrl}">Download OC Dagplanning (PDF)</a>`;

  for (const telegramMessage of messages) {
    const sent = await sendTelegramNotification(telegramMessage);

    if (!sent) {
      throw new Error('Minstens één Telegram-bericht kon niet worden verstuurd.');
    }
  }

  console.log(
    `OC Planning-update verstuurd (${messages.length} Telegram-bericht(en)).`
  );
}

// === GOOGLE CLOUD SCHEDULER ENDPOINT ===

app.post(
  '/api/oc-planning/scheduled-telegram',
  async (req: Request, res: Response) => {
    const authorized = await verifySchedulerRequest(req);

    if (!authorized) {
      return res.status(401).json({
        success: false,
        error: 'Niet-geautoriseerde Scheduler-aanvraag.',
      });
    }

    const dateTime = getBelgianDateTimeParts(new Date());
    const requestedTime = req.body?.scheduledTime;

    const allowedTimes = ['04:50', '12:30', '21:00'];

    if (!allowedTimes.includes(requestedTime)) {
      return res.status(400).json({
        success: false,
        error: 'Ongeldig gepland tijdstip.',
      });
    }

    const runId = `${dateTime.dateKey}-${requestedTime.replace(':', '-')}`;

    try {
      const claimed = await claimScheduledTelegramRun(runId);

      if (!claimed) {
  console.warn(
    `[Scheduler] VERZENDING OVERGESLAGEN: ${runId} bestaat al in Firestore.`
  );

  return res.status(200).json({
    success: true,
    duplicate: true,
    message: 'Deze geplande update is al verwerkt.',
  });
}

      try {
        await sendCurrentOCPlanningToTelegram();
        await updateScheduledTelegramRun(runId, 'sent');

        console.log(`[Scheduler] Telegram-update verstuurd: ${runId}`);

        return res.json({
          success: true,
          message: 'OC Planning succesvol naar Telegram verstuurd.',
          runId,
        });
      } catch (error) {
        await updateScheduledTelegramRun(
          runId,
          'failed',
          error instanceof Error ? error.message : 'Onbekende fout'
        );

        throw error;
      }
    } catch (error) {
      console.error('[Scheduler] Verzending mislukt:', error);

      return res.status(500).json({
        success: false,
        error: 'De automatische Telegram-update is mislukt.',
      });
    }
  }
);

function startOCPlanningScheduledUpdates(): void {
  if (ocPlanningScheduleStarted) return;
  ocPlanningScheduleStarted = true;

  const checkSchedule = async () => {
    const { dateKey, timeKey } = getBelgianDateTimeParts(new Date());
    if (!OC_PLANNING_DAILY_UPDATE_TIMES.has(timeKey)) return;

    // Exact dezelfde Firestore-document-ID als de Cloud Scheduler-route.
    const runKey = `${dateKey}-${timeKey.replace(':', '-')}`;
    if (lastOCPlanningScheduledRunKey === runKey || scheduledOCPlanningSendInProgress) return;

    scheduledOCPlanningSendInProgress = true;
    try {
      const claimed = await claimScheduledTelegramRun(runKey);
      if (!claimed) {
        lastOCPlanningScheduledRunKey = runKey;
        console.log(`[Scheduler] Verzending overgeslagen: ${runKey} is al verwerkt of geblokkeerd.`);
        return;
      }

      try {
        await sendCurrentOCPlanningToTelegram();
        await updateScheduledTelegramRun(runKey, 'sent');
        lastOCPlanningScheduledRunKey = runKey;
      } catch (sendError) {
        await updateScheduledTelegramRun(
          runKey,
          'failed',
          sendError instanceof Error ? sendError.message : 'Onbekende fout'
        );
        throw sendError;
      }
    } catch (error) {
      console.error(`Automatische OC Planning-update mislukt voor ${runKey}:`, error);
    } finally {
      scheduledOCPlanningSendInProgress = false;
    }
  };

  void checkSchedule();
  setInterval(() => { void checkSchedule(); }, 15000);
  console.log('Automatische OC Planning-updates ingepland: 04:50, 12:30 en 21:00 (Europe/Brussels).');
}

async function checkOCPlanningForChanges(): Promise<void> {
  const manifest = await fetchOCPlanningManifest();

  // De fingerprint omvat de actieve slides, volgorde en versies.
  const fingerprint = JSON.stringify(
    manifest.slides!.map(slide => ({
      id: slide.id,
      title: slide.title,
      version: slide.version,
      updated_at: slide.updated_at,
      dated: slide.dated,
    }))
  );

  // De eerste controle initialiseert de toestand zonder een Telegram-spam
  // te veroorzaken wanneer de server opnieuw opstart.
  if (previousOCPlanningFingerprint === null) {
    previousOCPlanningFingerprint = fingerprint;
    console.log('OC Planning-monitor gestart; huidige toestand opgeslagen.');
    return;
  }

  if (fingerprint === previousOCPlanningFingerprint) {
    return;
  }

  // Haal de nieuwste inhoud op voordat we de melding versturen.
  const slides = await Promise.all(
    manifest.slides!.map(async slide => ({
      ...slide,
      html: await fetchOCPlanningSlideHtml(slide.id),
    }))
  );

  await sendOCPlanningUpdateToTelegram(slides);

  // Pas na een geslaagde verwerking de vorige toestand bij.
  previousOCPlanningFingerprint = fingerprint;

  console.log('OC Planning-wijziging verwerkt.');
}

function startOCPlanningMonitor(): void {
  if (ocPlanningMonitorStarted) return;
  ocPlanningMonitorStarted = true;

  const check = async () => {
    try {
      await checkOCPlanningForChanges();
    } catch (error) {
      console.error('OC Planning-monitor mislukt:', error);
    }
  };

  // Eerste controle en daarna periodiek controleren.
  void check();
  setInterval(() => {
    void check();
  }, 60_000);
}

// === KOERDIENST FICHE ===
// Elke actieve, aangemelde gebruiker kan de fiche lezen en de manuele velden bijwerken.
app.get(
  '/api/koerdienst/:date',
  authMiddleware,
  (req: AuthenticatedRequest, res: Response) => {
    const date = String(req.params.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Ongeldige datum.' });
    }
    const record = (db.koerDienstRecords || []).find((item) => item.date === date);
    return res.json({
      record: record || { date, wasbussen: '', extra: [], updatedAt: null, updatedBy: null },
    });
  }
);

app.put(
  '/api/koerdienst/:date',
  authMiddleware,
  (req: AuthenticatedRequest, res: Response) => {
    const date = String(req.params.date || '');
    const { wasbussen, extra } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Ongeldige datum.' });
    }
    if (typeof wasbussen !== 'string' || wasbussen.length > 5000 || !Array.isArray(extra) || extra.length > 100) {
      return res.status(400).json({ error: 'Ongeldige fichegegevens.' });
    }
    const safeExtra = extra
      .filter((item: any) => item && typeof item.text === 'string')
      .map((item: any, index: number) => ({
        id: typeof item.id === 'string' ? item.id.slice(0, 80) : `extra-${index}`,
        text: item.text.slice(0, 500),
      }));
    db.koerDienstRecords = db.koerDienstRecords || [];
    const record: KoerDienstRecord = {
      date,
      wasbussen: wasbussen.slice(0, 5000),
      extra: safeExtra,
      updatedAt: new Date().toISOString(),
      updatedBy: req.user?.name || 'Gebruiker',
    };
    const existingIndex = db.koerDienstRecords.findIndex((item) => item.date === date);
    if (existingIndex >= 0) db.koerDienstRecords[existingIndex] = record;
    else db.koerDienstRecords.push(record);
    saveDatabase(db);
    return res.json({ success: true, record });
  }
);

app.get(
  '/api/oc-planning',
  authMiddleware,
  async (_req: AuthenticatedRequest, res: Response) => {
    const apiToken = process.env.OC_PLANNING_API_TOKEN;

    if (!apiToken) {
      console.error('OC Planning API-token ontbreekt in de serveromgeving.');

      return res.status(503).json({
        error: 'OC Planning is momenteel niet geconfigureerd.',
      });
    }

    try {
      const headers = {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      };

      // 1. Haal de actieve slides op.
      const manifestResponse = await fetch(
        `${OC_PLANNING_BASE_URL}/kiosk/manifest.json`,
        {
          headers,
          signal: AbortSignal.timeout(15000),
        }
      );

      if (!manifestResponse.ok) {
        console.error(
          'OC Planning manifest mislukt:',
          manifestResponse.status
        );

        return res.status(502).json({
          error:
            manifestResponse.status === 401
              ? 'De toegang tot de OC Planning API is geweigerd.'
              : 'De OC Planning kan momenteel niet worden opgehaald.',
        });
      }

      const manifest = await manifestResponse.json() as {
        generated_at?: string;
        poll_seconds?: number;
        staleness?: {
          amber_minutes?: number;
          red_minutes?: number;
        };
        slides?: Array<{
          id: string;
          title: string;
          seconds: number;
          urgent: boolean;
          dated: boolean;
          version: string;
          updated_at: string;
          expires: string | null;
        }>;
      };

      if (!Array.isArray(manifest.slides)) {
        return res.status(502).json({
          error: 'De OC Planning API stuurde een ongeldig antwoord.',
        });
      }

      // 2. Haal de HTML-inhoud van alle actieve slides op.
      const slides = await Promise.all(
        manifest.slides.map(async (slide) => {
          // Bescherm de URL tegen ongeldige slide-ID's.
          if (!/^[a-zA-Z0-9_-]+$/.test(slide.id)) {
            throw new Error('Ongeldige slide-ID ontvangen.');
          }

          const response = await fetch(
            `${OC_PLANNING_BASE_URL}/kiosk/slides/${encodeURIComponent(slide.id)}.html`,
            {
              headers: {
                Authorization: `Bearer ${apiToken}`,
                Accept: 'text/html',
              },
              signal: AbortSignal.timeout(15000),
            }
          );

          if (!response.ok) {
            throw new Error(
              `Slide kon niet worden opgehaald: ${response.status}`
            );
          }

          const html = await response.text();

          return {
            ...slide,
            html,
          };
        })
      );

      // 3. Stuur de gegevens terug naar de ingelogde gebruiker.
      res.setHeader('Cache-Control', 'private, no-store');

      return res.json({
        generated_at: manifest.generated_at,
        poll_seconds: manifest.poll_seconds || 60,
        staleness: manifest.staleness,
        slides,
      });
    } catch (error) {
      console.error('Fout bij ophalen OC Planning:', error);

      return res.status(502).json({
        error:
          'De verbinding met OC Planning is mislukt. Probeer het later opnieuw.',
      });
    }
  }
);

  // === PLANNING ENDPOINTS (CURRENT USER) ===

  // Handmatig de volledige actuele OC BUS GBR-planning naar Telegram versturen
  app.post(
    '/api/oc-planning/send-telegram',
    authMiddleware,
    requireAdminMiddleware,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        // Haal de actuele planning en alle actieve mededelingen op.
        const manifest = await fetchOCPlanningManifest();

        if (!manifest.slides || manifest.slides.length === 0) {
          return res.status(404).json({
            error: 'Er zijn momenteel geen actieve planningsslides beschikbaar.',
          });
        }

        const slides = await Promise.all(
          manifest.slides.map(async (slide) => ({
            ...slide,
            html: await fetchOCPlanningSlideHtml(slide.id),
          }))
        );

        // Maak leesbare Telegram-berichten van alle slides.
        const heading =
          '🚌 <b>OC BUS GBR · ACTUELE DAGPLANNING</b>\n' +
          `🔗 <a href="${OC_PLANNING_APP_URL}">Open OC planning</a>\n\n`;
        const sections = slides.map((slide) => {
          const category = slide.dated ? 'Dagplanning' : 'Mededeling';
          const content = htmlToTelegramText(slide.html);

          return (
            `<b>${escapeTelegramHtml(category)}: ${escapeTelegramHtml(slide.title)}</b>\n` +
            `${escapeTelegramHtml(content || 'Geen tekstuele inhoud beschikbaar.')}`
          );
        });

        // Verstuur de inhoud in stukken om binnen Telegram-limieten te blijven.
        const maxLength = 3500;
        const messages: string[] = [];
        let message = heading;

        for (const section of sections) {
          const block = `${section}\n\n`;

          if ((message + block).length > maxLength && message !== heading) {
            messages.push(message.trim());
            message = heading;
          }

          // Splits ook een uitzonderlijk lange slide op in kleinere stukken.
          let remaining = block;
          while ((message + remaining).length > maxLength) {
            const available = maxLength - message.length;
            if (available <= 0) {
              messages.push(message.trim());
              message = heading;
              continue;
            }

            messages.push((message + remaining.slice(0, available)).trim());
            remaining = remaining.slice(available);
            message = heading;
          }

          message += remaining;
        }

        if (message.trim() !== heading.trim()) {
          messages.push(message.trim());
        }

        if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
          return res.status(503).json({
            error: 'Telegram is niet correct geconfigureerd op de server.',
          });
        }

        // Maak dezelfde actuele PDF-link aan als bij de Google Scheduler.
        const downloadUrl = await createOCPlanningPdfDownloadUrl(slides);
        if (messages.length > 0) {
          messages[messages.length - 1] +=
            `\n\n📥 <a href="${downloadUrl}">Download OC Dagplanning (PDF)</a>`;
        }

        // Controleer elke verzending. Meld fouten terug aan de beheerder.
        for (const telegramMessage of messages) {
          const telegramResponse = await fetch(
            `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                chat_id: process.env.TELEGRAM_CHAT_ID,
                text: telegramMessage,
                parse_mode: 'HTML',
              }),
              signal: AbortSignal.timeout(15000),
            }
          );

          const telegramResult = await telegramResponse.json() as {
            ok?: boolean;
            description?: string;
          };

          if (!telegramResponse.ok || !telegramResult.ok) {
            console.error(
              'OC Planning Telegram-verzending mislukt:',
              telegramResult.description || telegramResponse.status
            );

            return res.status(502).json({
              error: 'Telegram kon de volledige dagplanning niet versturen. Controleer de Telegram-configuratie.',
            });
          }
        }

        return res.json({
          success: true,
          message: `De actuele dagplanning en mededelingen zijn naar Telegram verstuurd (${slides.length} slides, ${messages.length} berichten).`,
        });
      } catch (error) {
        console.error('Handmatig versturen OC Planning naar Telegram mislukt:', error);

        return res.status(502).json({
          error: 'De actuele OC BUS GBR-planning kon niet naar Telegram worden verstuurd.',
        });
      }
    }
  );

  // Get own planning for a specific year and month
  app.get('/api/planning/:year/:month', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const year = parseInt(req.params.year, 10);
    const month = parseInt(req.params.month, 10);
    const userId = req.user!.id;

    if (isNaN(year) || isNaN(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Ongeldig jaar of maand opgegeven.' });
    }

    const planning = db.plannings.find(p => p.userId === userId && p.year === year && p.month === month);
    res.json({
      year,
      month,
      planning: planning || {
        id: `pln-${userId}-${year}-${month}`,
        userId,
        userName: req.user!.name,
        year,
        month,
        days: {},
        updatedAt: new Date().toISOString(),
        updatedBy: req.user!.name,
      },
    });
  });

    // Save own planning
  app.post('/api/planning/:year/:month', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    if (!req.user!.canEditPlanning && !req.user!.isAdmin) {
      return res.status(403).json({ error: 'Je hebt geen rechten om een planning in te vullen.' });
    }

    const year = parseInt(req.params.year, 10);
    const month = parseInt(req.params.month, 10);
    const userId = req.user!.id;
    const { days, secondChoices, thirdChoices } = req.body;

    if (
      isNaN(year) ||
      isNaN(month) ||
      month < 1 ||
      month > 12 ||
      typeof days !== 'object' ||
      days === null ||
      Array.isArray(days) ||
      (secondChoices !== undefined &&
        (typeof secondChoices !== 'object' ||
          secondChoices === null ||
          Array.isArray(secondChoices))) ||
      (thirdChoices !== undefined &&
        (typeof thirdChoices !== 'object' ||
          thirdChoices === null ||
          Array.isArray(thirdChoices)))
    ) {
      return res.status(400).json({ error: 'Ongeldige planningsgegevens ontvangen.' });
    }

    // Prevent editing after the 7th of the PREVIOUS month for non-planners
    const now = new Date();
    const isPlanner = req.user!.canPlannerMode || req.user!.isAdmin;

    if (!isPlanner) {
      const deadline = new Date(year, month - 2, 8);

      if (now >= deadline) {
        const monthNames = [
          'Januari', 'Februari', 'Maart', 'April', 'Mei', 'Juni',
          'Juli', 'Augustus', 'September', 'Oktober', 'November', 'December'
        ];
        const targetMonthName = monthNames[month - 1];

        return res.status(403).json({
          error: `De deadline voor het aanpassen van de planning voor ${targetMonthName} is verstreken (7e van de vorige maand).`
        });
      }
    }

    // Geldige dienstcodes
    const validCodes = ['V', 'D', 'L', 'R', 'X', ''];

    // Eerste, tweede en derde keuze per dag valideren
    const cleanDays: Record<number, string> = {};
    const cleanSecondChoices: Record<number, string> = {};
    const cleanThirdChoices: Record<number, string> = {};

    // Eerste keuze
    for (const [key, value] of Object.entries(days || {})) {
      const dayNum = Number(key);

      if (
        Number.isInteger(dayNum) &&
        dayNum >= 1 &&
        dayNum <= 31 &&
        typeof value === 'string' &&
        validCodes.includes(value) &&
        value !== ''
      ) {
        cleanDays[dayNum] = value;
      }
    }

    // Tweede keuze: mag niet gelijk zijn aan de eerste keuze
    for (const [key, value] of Object.entries(secondChoices || {})) {
      const dayNum = Number(key);

      if (
        Number.isInteger(dayNum) &&
        dayNum >= 1 &&
        dayNum <= 31 &&
        typeof value === 'string' &&
        validCodes.includes(value) &&
        value !== '' &&
        cleanDays[dayNum] !== value
      ) {
        cleanSecondChoices[dayNum] = value;
      }
    }

    // Derde keuze: mag niet gelijk zijn aan de eerste of tweede keuze
    for (const [key, value] of Object.entries(thirdChoices || {})) {
      const dayNum = Number(key);

      if (
        Number.isInteger(dayNum) &&
        dayNum >= 1 &&
        dayNum <= 31 &&
        typeof value === 'string' &&
        validCodes.includes(value) &&
        value !== '' &&
        cleanDays[dayNum] !== value &&
        cleanSecondChoices[dayNum] !== value
      ) {
        cleanThirdChoices[dayNum] = value;
      }
    }

    const updatedAt = new Date().toISOString();

    const existingIndex = db.plannings.findIndex(
      p => p.userId === userId && p.year === year && p.month === month
    );

    if (existingIndex >= 0) {
      db.plannings[existingIndex].days = cleanDays;
      db.plannings[existingIndex].secondChoices = cleanSecondChoices;
      db.plannings[existingIndex].thirdChoices = cleanThirdChoices;
      db.plannings[existingIndex].updatedAt = updatedAt;
      db.plannings[existingIndex].updatedBy = req.user!.name;
    } else {
      db.plannings.push({
        id: `pln-${userId}-${year}-${month}`,
        userId,
        userName: req.user!.name,
        year,
        month,
        days: cleanDays,
        secondChoices: cleanSecondChoices,
        thirdChoices: cleanThirdChoices,
        updatedAt,
        updatedBy: req.user!.name,
        isFinal: false,
      });
    }

    saveDatabase(db);

    const savedPlanning =
      existingIndex >= 0
        ? db.plannings[existingIndex]
        : db.plannings[db.plannings.length - 1];

    return res.json({
      success: true,
      message: 'Planning succesvol opgeslagen.',
      planning: savedPlanning,
    });
  });

  // === TEAM OVERVIEW MATRIX ENDPOINT ===

  app.get('/api/overview/:year/:month', authMiddleware, (req: AuthenticatedRequest, res: Response) => {
    if (!req.user!.canViewOverview && !req.user!.isAdmin) {
      return res.status(403).json({ error: 'Je hebt geen rechten om het teamoverzicht te bekijken.' });
    }

    const year = parseInt(req.params.year, 10);
    const month = parseInt(req.params.month, 10);

    if (isNaN(year) || isNaN(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Ongeldig jaar of maand opgegeven.' });
    }

    // Only active users in general overview, excluding planner/planning roles
    const activeUsers = db.users.filter(u => {
      if (!u.isActive) return false;
      const r = (u.role || '').trim().toLowerCase();
      if (r === 'planning' || r === 'planner') return false;
      return true;
    });

    const teamData = activeUsers.map(u => {
      const pln = db.plannings.find(p => p.userId === u.id && p.year === year && p.month === month);
      return {
        user: sanitizeUser(u),
        planning: pln || null,
      };
    });

    res.json({
      year,
      month,
      teamData,
    });
  });
  
  // === AI KOERPLANNER (GROQ PRIMARY + GEMINI FREE FALLBACK, READ-ONLY) ===
  app.post(
    '/api/ai-planner/chat',
    authMiddleware,
    requirePlannerOrAdminMiddleware,
    async (req: AuthenticatedRequest, res: Response) => {
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const year = Number(req.body?.year);
      const month = Number(req.body?.month);

      if (!message || message.length > 1200) {
        return res.status(400).json({ error: 'Stel een vraag van maximaal 1200 tekens.' });
      }
      if (!Number.isInteger(year) || year < 2020 || year > 2100 ||
          !Number.isInteger(month) || month < 1 || month > 12) {
        return res.status(400).json({ error: 'Ongeldig planningsjaar of maand.' });
      }

      const groqApiKey = process.env.GROQ_API_KEY;
      const geminiApiKey = process.env.GEMINI_API_KEY;

      if (!groqApiKey && !geminiApiKey) {
        return res.status(503).json({
          error: 'De AI-assistent is niet geconfigureerd. Voeg GROQ_API_KEY toe en eventueel GEMINI_API_KEY als reserve.'
        });
      }

      try {
        // Bouw context uitsluitend op uit de serverdatabase.
        const activeMembers = db.users.filter((u) => {
          if (!u.isActive) return false;
          const role = (u.role || '').trim().toLowerCase();
          return role !== 'planning' && role !== 'planner';
        });

        const teamContext = activeMembers.map((member) => {
          const planning = db.plannings.find(
            (p) => p.userId === member.id && p.year === year && p.month === month
          );

          const days: Record<string, { first: string; second: string; third: string; final: string }> = {};
          for (let day = 1; day <= 31; day += 1) {
            const first = planning?.days?.[day] || '';
            const second = planning?.secondChoices?.[day] || '';
            const third = planning?.thirdChoices?.[day] || '';
            const final = planning?.finalDays?.[day] || '';
            if (first || second || third || final) {
              days[String(day)] = { first, second, third, final };
            }
          }

          return {
            teamlid: member.name,
            functie: member.role || 'Niet opgegeven',
            planningDefinitief: Boolean(planning?.isFinal),
            dagen: days,
          };
        });

        const specialDays = (db.specialDays || [])
          .filter((item) => item.date.startsWith(`${year}-${String(month).padStart(2, '0')}-`))
          .map((item) => ({ datum: item.date, type: item.type }));

        const context = {
          periode: `${year}-${String(month).padStart(2, '0')}`,
          team: teamContext,
          specialeDagen: specialDays,
          afspraken: [
            'V = vroeg, D = dag, L = laat, R = rustdag, X = niet inplannen.',
            'first is de eerste keuze, second de tweede keuze en third de derde keuze.',
            'final bevat de vastgelegde definitieve dagwaarde.',
            'Een planning met planningDefinitief=true is afgesloten en mag niet gewijzigd worden.',
            'Deze chat mag uitsluitend uitleg geven en voorstellen bespreken. Ze mag nooit data opslaan of wijzigen.',
          ],
        };

        const prompt =
          'Je bent de AI Koerplanner voor een intern teamoverzicht. ' +
          'Antwoord altijd in helder Nederlands, vriendelijk en concreet. ' +
          'Gebruik uitsluitend de meegeleverde planningscontext voor feiten. ' +
          'Verzin geen diensten, voorkeuren, regels of namen. Als informatie ontbreekt, zeg dat eerlijk. ' +
          'Maak duidelijk onderscheid tussen eerste, tweede en derde voorkeur. ' +
          'Een definitieve planning is vergrendeld: stel nooit voor om die te wijzigen. ' +
          'Je mag uitleggen, tellen en mogelijke aandachtspunten signaleren, maar je mag niets opslaan of aanpassen. ' +
          'Vermeld bij conclusies welke gegevens je gebruikt.\n\n' +
          'PLANNINGSCONTEXT:\n' + JSON.stringify(context) +
          '\n\nVRAAG VAN DE PLANNER:\n' + message;

        const providerErrors: string[] = [];
        let reply = '';
        let usedProvider: 'Groq' | 'Gemini' | null = null;

        // 1. Groq is de primaire provider. Alleen een server-side API-key wordt gebruikt.
        if (groqApiKey) {
          try {
            const groqModel = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
            const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${groqApiKey}`,
                'Content-Type': 'application/json',
              },
             body: JSON.stringify({
              model: groqModel,
              messages: [{ role: 'user', content: prompt }],
              temperature: 0.2,
              max_completion_tokens: 900,
              include_reasoning: false,
              stream: false,
            }),
              signal: AbortSignal.timeout(30000),
            });

            if (!groqResponse.ok) {
              // Log geen response-body: die kan account- of requestdetails bevatten.
              providerErrors.push(`Groq HTTP ${groqResponse.status}`);
              console.warn(`Groq niet beschikbaar (HTTP ${groqResponse.status}); reserveprovider wordt geprobeerd.`);
            } else {
              const groqData = await groqResponse.json() as {
                choices?: Array<{ message?: { content?: string | null } }>;
              };
              const candidate = groqData.choices?.[0]?.message?.content;
              if (typeof candidate === 'string' && candidate.trim()) {
                reply = candidate.trim();
                usedProvider = 'Groq';
              } else {
                providerErrors.push('Groq gaf geen tekstueel antwoord');
                console.warn('Groq gaf geen bruikbaar antwoord; reserveprovider wordt geprobeerd.');
              }
            }
          } catch (groqError) {
            const err = groqError as { name?: string; code?: string };
            providerErrors.push(`Groq ${err?.name || err?.code || 'netwerkfout'}`);
            console.warn('Groq-aanvraag mislukt; reserveprovider wordt geprobeerd.');
          }
        }

        // 2. Gemini is uitsluitend de reserveprovider. Er wordt niet naar betaalde
        // providers doorgeschakeld als beide gratis quota's op zijn.
        if (!reply && geminiApiKey) {
          try {
            const ai = new GoogleGenAI({ apiKey: geminiApiKey });
            const geminiModel = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
            const retryDelaysMs = [2000, 5000];
            let geminiResult: Awaited<ReturnType<typeof ai.models.generateContent>> | undefined;

            for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
              try {
                geminiResult = await ai.models.generateContent({
                  model: geminiModel,
                  contents: [{ role: 'user', parts: [{ text: prompt }] }],
                  config: { temperature: 0.2, maxOutputTokens: 900 },
                });
                break;
              } catch (geminiError) {
                const err = geminiError as { status?: number | string; code?: number | string };
                const status = Number(err?.status ?? err?.code);
                const retryable = [429, 500, 502, 503, 504].includes(status);
                if (!retryable || attempt >= retryDelaysMs.length) {
                  providerErrors.push(`Gemini ${Number.isFinite(status) ? `HTTP ${status}` : 'aanvraagfout'}`);
                  throw geminiError;
                }
                const delay = retryDelaysMs[attempt];
                console.warn(`Gemini tijdelijk niet beschikbaar (HTTP ${status}); nieuwe poging over ${delay / 1000} seconden.`);
                await new Promise((resolve) => setTimeout(resolve, delay));
              }
            }

            const candidate = (geminiResult?.text || '').trim();
            if (candidate) {
              reply = candidate;
              usedProvider = 'Gemini';
            } else {
              providerErrors.push('Gemini gaf geen tekstueel antwoord');
            }
          } catch {
            // De concrete foutdetails worden niet doorgestuurd naar de browser of logs.
          }
        }

        if (!reply || !usedProvider) {
          console.error(`AI Koerplanner niet beschikbaar. Providers geprobeerd: ${providerErrors.join('; ') || 'geen provider geconfigureerd'}.`);
          return res.status(503).json({
            error: 'De gratis AI-providers zijn momenteel niet beschikbaar of hun gratis gebruikslimiet is bereikt. Probeer het later opnieuw.',
          });
        }

        res.setHeader('Cache-Control', 'no-store');
        return res.json({ success: true, reply, provider: usedProvider });
      } catch (error) {
        const err = error as { status?: number | string; code?: number | string };
        const status = Number(err?.status ?? err?.code);
        console.error(`AI Koerplanner-fout (status ${Number.isFinite(status) ? status : 'onbekend'}).`);
        return res.status(502).json({
          error: 'De AI-assistent kon je vraag momenteel niet verwerken. Probeer het later opnieuw.',
        });
      }
    }
  );

  // === GENERAL CHAT ENDPOINT ===
  app.post('/api/chat/send-message', authMiddleware, requirePlannerOrAdminMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const { message } = req.body;
    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ error: 'Bericht mag niet leeg zijn.' });
    }

    const senderName = req.user!.name;
    const fullMessage = `<b>Bericht van ${senderName}:</b>\n\n${message.trim()}`;

    await sendTelegramNotification(fullMessage);

    res.json({ success: true, message: 'Bericht succesvol verzonden naar het kanaal.' });
  });

  // === ADMIN PORTAL ENDPOINTS ===

  // Admin Dashboard Statistics
  app.get('/api/admin/stats', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const currentYear = new Date().getFullYear();
    const currentMonth = new Date().getMonth() + 1;

    const totalUsers = db.users.length;
    const activeUsers = db.users.filter(u => u.isActive).length;
    const inactiveUsers = totalUsers - activeUsers;
    const canEditPlanningCount = db.users.filter(u => u.canEditPlanning).length;
    const canViewOverviewCount = db.users.filter(u => u.canViewOverview).length;
    const adminCount = db.users.filter(u => u.isAdmin).length;
    const totalPlanningsThisMonth = db.plannings.filter(p => p.year === currentYear && p.month === currentMonth).length;

    res.json({
      totalUsers,
      activeUsers,
      inactiveUsers,
      canEditPlanningCount,
      canViewOverviewCount,
      adminCount,
      totalPlanningsThisMonth,
    });
  });

  // Get all users (Admin)
  app.get('/api/admin/users', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const users = db.users.map(u => sanitizeUser(u));
    res.json({ users });
  });

  // Helper to generate code
  app.post('/api/admin/generate-code', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const prefix = typeof req.body.prefix === 'string' ? req.body.prefix : 'GBR';
    let code = generateFormattedCode(prefix);
    let attempts = 0;
    while (db.users.some(u => u.accessCodeHash === hashAccessCode(code)) && attempts < 20) {
      code = generateFormattedCode(prefix);
      attempts++;
    }
    res.json({ code });
  });

  // Create new user (Admin)
  app.post('/api/admin/users', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { name, role, accessCode, canViewOverview, canEditPlanning, canPlannerMode, isAdmin, isActive } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Naam is verplicht.' });
    }

    if (!accessCode || typeof accessCode !== 'string' || accessCode.trim().length < 4) {
      return res.status(400).json({ error: 'Voer een geldige toegangscode in van minimaal 4 tekens.' });
    }

    const normalizedCode = normalizeAccessCode(accessCode);
    const codeHash = hashAccessCode(normalizedCode);

    if (db.users.some(u => u.accessCodeHash === codeHash)) {
      return res.status(400).json({ error: 'Deze toegangscode is al in gebruik. Kies of genereer een andere code.' });
    }

    const now = new Date().toISOString();
    const initials = name.trim().split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() || 'US';

    const newUser: StoredUser = {
      id: `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      name: name.trim(),
      role: role && typeof role === 'string' ? role.trim() : 'Teamlid',
      avatar: initials,
      accessCodeHash: codeHash,
      rawCode: normalizedCode,
      isActive: isActive !== false,
      canViewOverview: Boolean(canViewOverview),
      canEditPlanning: Boolean(canEditPlanning),
      canPlannerMode: Boolean(canPlannerMode),
      isAdmin: Boolean(isAdmin),
      deploymentPriority: 'normal',
      createdAt: now,
      updatedAt: now,
    };

    db.users.push(newUser);
    saveDatabase(db);

    res.status(201).json({
      success: true,
      message: 'Gebruiker succesvol aangemaakt.',
      user: sanitizeUser(newUser),
      generatedCode: normalizedCode,
    });
  });

  // Update existing user (Admin)
  app.put('/api/admin/users/:id', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userIndex = db.users.findIndex(u => u.id === id);

    if (userIndex === -1) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
    }

    const { name, role, canViewOverview, canEditPlanning, canPlannerMode, isAdmin, isActive, deploymentPriority } = req.body;

    if (name && typeof name === 'string') {
      db.users[userIndex].name = name.trim();
    }
    if (role !== undefined) {
      db.users[userIndex].role = String(role).trim();
    }
    if (canViewOverview !== undefined) {
      db.users[userIndex].canViewOverview = Boolean(canViewOverview);
    }
    if (canEditPlanning !== undefined) {
      db.users[userIndex].canEditPlanning = Boolean(canEditPlanning);
    }
    if (canPlannerMode !== undefined) {
      db.users[userIndex].canPlannerMode = Boolean(canPlannerMode);
    }
    if (isAdmin !== undefined) {
      // Prevent removing admin right from the very last admin
      if (!isAdmin && db.users[userIndex].isAdmin) {
        const remainingAdmins = db.users.filter(u => u.isAdmin && u.id !== id && u.isActive);
        if (remainingAdmins.length === 0) {
          return res.status(400).json({ error: 'Je kunt het beheerder-recht niet weghalen van de enige actieve beheerder.' });
        }
      }
      db.users[userIndex].isAdmin = Boolean(isAdmin);
    }
    if (deploymentPriority !== undefined) {
      const allowedPriorities = ['high', 'normal', 'low', 'none'] as const;
      if (!allowedPriorities.includes(deploymentPriority)) {
        return res.status(400).json({ error: 'Ongeldige AI-inzetprioriteit.' });
      }
      db.users[userIndex].deploymentPriority = deploymentPriority;
    }

    if (isActive !== undefined) {
      if (!isActive && db.users[userIndex].isAdmin) {
        const remainingAdmins = db.users.filter(u => u.isAdmin && u.id !== id && u.isActive);
        if (remainingAdmins.length === 0) {
          return res.status(400).json({ error: 'Je kunt de enige actieve beheerder niet deactiveren.' });
        }
      }
      db.users[userIndex].isActive = Boolean(isActive);
    }

    db.users[userIndex].updatedAt = new Date().toISOString();
    saveDatabase(db);

    res.json({
      success: true,
      message: 'Gebruiker succesvol bijgewerkt.',
      user: sanitizeUser(db.users[userIndex]),
    });
  });

  // Change user access code (Admin)
  app.put('/api/admin/users/:id/code', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userIndex = db.users.findIndex(u => u.id === id);

    if (userIndex === -1) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
    }

    const { newAccessCode } = req.body;
    if (!newAccessCode || typeof newAccessCode !== 'string' || newAccessCode.trim().length < 4) {
      return res.status(400).json({ error: 'Voer een geldige toegangscode in van minimaal 4 tekens.' });
    }

    const normalizedCode = normalizeAccessCode(newAccessCode);
    const codeHash = hashAccessCode(normalizedCode);

    if (db.users.some(u => u.accessCodeHash === codeHash && u.id !== id)) {
      return res.status(400).json({ error: 'Deze toegangscode is al toegewezen aan een andere gebruiker.' });
    }

    db.users[userIndex].accessCodeHash = codeHash;
    db.users[userIndex].rawCode = normalizedCode;
    db.users[userIndex].updatedAt = new Date().toISOString();

    // Revoke any existing active session of this user so they must re-login with the new code
    for (const [token, session] of Object.entries(db.sessions)) {
      if (session.userId === id) {
        delete db.sessions[token];
      }
    }

    saveDatabase(db);

    res.json({
      success: true,
      message: 'Toegangscode succesvol gewijzigd. Vorige code is direct ongeldig gemaakt.',
      newCode: normalizedCode,
    });
  });

  // Delete user (Admin)
  app.delete('/api/admin/users/:id', authMiddleware, requireAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const user = db.users.find(u => u.id === id);

    if (!user) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
    }

    if (user.isAdmin) {
      const otherAdmins = db.users.filter(u => u.isAdmin && u.id !== id && u.isActive);
      if (otherAdmins.length === 0) {
        return res.status(400).json({ error: 'Kan de enige actieve beheerder niet verwijderen.' });
      }
    }

    // Delete user plannings and sessions
    db.users = db.users.filter(u => u.id !== id);
    db.plannings = db.plannings.filter(p => p.userId !== id);
    for (const [token, session] of Object.entries(db.sessions)) {
      if (session.userId === id) {
        delete db.sessions[token];
      }
    }

    saveDatabase(db);

    res.json({
      success: true,
      message: `Gebruiker ${user.name} is definitief verwijderd.`,
    });
  });

  // Get team members for planner roster overview (Planners & Admins)
  app.get('/api/planner/members', authMiddleware, requirePlannerOrAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    // Return all active members who are not planners themselves (or all active members)
    const members = db.users
      .filter(u => {
        if (!u.isActive) return false;
        const r = (u.role || '').trim().toLowerCase();
        return r !== 'planning' && r !== 'planner';
      })
      .map(u => sanitizeUser(u));
    res.json({ members });
  });

  // Get specific user's planning (Planner / Admin)
  app.get('/api/admin/users/:id/planning/:year/:month', authMiddleware, requirePlannerOrAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { id, year, month } = req.params;
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);

    const targetUser = db.users.find(u => u.id === id);
    if (!targetUser) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
    }

    const planning = db.plannings.find(p => p.userId === id && p.year === y && p.month === m);
    res.json({
      user: sanitizeUser(targetUser),
      planning: planning || {
        id: `pln-${id}-${y}-${m}`,
        userId: id,
        userName: targetUser.name,
        year: y,
        month: m,
        days: {},
        updatedAt: new Date().toISOString(),
        updatedBy: 'Nog niet ingevuld',
      },
    });
  });

  // Save specific user's planning as Planner / Admin
  app.post('/api/admin/users/:id/planning/:year/:month', authMiddleware, requirePlannerOrAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { id, year, month } = req.params;
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    const { days, secondChoices, thirdChoices } = req.body;

    const targetUser = db.users.find(u => u.id === id);
    if (!targetUser) {
      return res.status(404).json({ error: 'Gebruiker niet gevonden.' });
    }

    const cleanDays: Record<number, string> = {};
    const validCodes = ['V', 'D', 'L', 'R', 'X', ''];
    const cleanSecondChoices: Record<number, string> = {};
    const cleanThirdChoices: Record<number, string> = {};
for (const [key, value] of Object.entries(secondChoices || {})) {
  const dayNum = parseInt(key, 10);

  if (
    dayNum >= 1 &&
    dayNum <= 31 &&
    typeof value === 'string' &&
    validCodes.includes(value)
  ) {
    if (value !== '') {
      cleanSecondChoices[dayNum] = value;
    }
  }
}
    for (const [key, value] of Object.entries(days || {})) {
      const dayNum = parseInt(key, 10);
      if (dayNum >= 1 && dayNum <= 31 && typeof value === 'string' && validCodes.includes(value)) {
        if (value !== '') {
          cleanDays[dayNum] = value;
        }
      }
    }

    const now = new Date().toISOString();
    const existingIndex = db.plannings.findIndex(p => p.userId === id && p.year === y && p.month === m);

      if (existingIndex >= 0) {
        db.plannings[existingIndex].days = cleanDays;
        db.plannings[existingIndex].secondChoices = cleanSecondChoices;
        db.plannings[existingIndex].updatedAt = now;
        db.plannings[existingIndex].updatedBy = `${req.user!.name} (Planner Wijziging)`;
        } else {
        db.plannings.push({
          id: `pln-${id}-${y}-${m}`,
          userId: id,
          userName: targetUser.name,
          year: y,
          month: m,
          days: cleanDays,
          secondChoices: cleanSecondChoices,
          updatedAt: now,
          updatedBy: `${req.user!.name} (Planner Ingevuld)`,
          isFinal: false,
        });
      }

    saveDatabase(db);
    res.json({
      success: true,
      message: `Planning voor ${targetUser.name} succesvol opgeslagen.`,
      planning: existingIndex >= 0 ? db.plannings[existingIndex] : db.plannings[db.plannings.length - 1],
    });
  });

  // Apply an approved AI proposal to the first-choice planning. Second and third choices stay untouched.
  app.post('/api/admin/planning/:year/:month/apply-ai-proposal', authMiddleware, requirePlannerOrAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const y = Number.parseInt(req.params.year, 10);
    const m = Number.parseInt(req.params.month, 10);
    const assignments = req.body?.assignments;
    const requestedDays = req.body?.days;

    if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) {
      return res.status(400).json({ error: 'Ongeldig jaar of maand.' });
    }
    if (!Array.isArray(assignments) || assignments.length === 0 || assignments.length > 1000) {
      return res.status(400).json({ error: 'Geen geldige AI-toewijzingen ontvangen.' });
    }
    const daysInMonth = new Date(y, m, 0).getDate();
    if (!Array.isArray(requestedDays) || requestedDays.length === 0 || requestedDays.length > daysInMonth) {
      return res.status(400).json({ error: 'Geen geldige werkdagen ontvangen.' });
    }

    const days = [...new Set<number>(requestedDays)];
    if (days.length !== requestedDays.length || days.some(day => !Number.isInteger(day) || day < 1 || day > daysInMonth)) {
      return res.status(400).json({ error: 'De lijst met werkdagen bevat ongeldige of dubbele dagen.' });
    }
    const daySet = new Set(days);
    const seenSlots = new Set<string>();
    const seenMembers = new Set<string>();
    for (const item of assignments) {
      if (!item || typeof item.memberId !== 'string' || !Number.isInteger(item.day) || item.day < 1 || item.day > daysInMonth || !['V', 'D', 'L'].includes(item.shift) || !daySet.has(item.day)) {
        return res.status(400).json({ error: 'Een of meer toewijzingen bevatten ongeldige gegevens.' });
      }
      const slot = `${item.day}:${item.shift}`;
      const memberDay = `${item.memberId}:${item.day}`;
      if (seenSlots.has(slot) || seenMembers.has(memberDay)) {
        return res.status(400).json({ error: 'Dubbele dienst of dubbele toewijzing voor hetzelfde teamlid op één dag.' });
      }
      seenSlots.add(slot);
      seenMembers.add(memberDay);
    }

    // Gebruik exact dezelfde actieve teamleden als het teamoverzicht.
    const activeUsers = db.users.filter(u => {
      if (!u.isActive) return false;
      const role = (u.role || '').trim().toLowerCase();
      return role !== 'planning' && role !== 'planner';
    });
    const activeIds = new Set(activeUsers.map(u => u.id));

    // Controleer alles vóór de eerste wijziging. Definitieve dagen blijven onaangeroerd.
    for (const item of assignments) {
      if (!activeIds.has(item.memberId)) {
        return res.status(400).json({ error: `Actief teamlid niet gevonden (${item.memberId}).` });
      }
    }
    for (const user of activeUsers) {
      const existing = db.plannings.find(p => p.userId === user.id && p.year === y && p.month === m);
      for (const day of days) {
        if (existing?.isFinal || (existing?.finalDays && Object.prototype.hasOwnProperty.call(existing.finalDays, day))) {
          return res.status(409).json({ error: `De planning van ${user.name} bevat een definitieve dag (${day}). Het AI-voorstel is niet toegepast.` });
        }
      }
    }

    const assignmentByMemberDay = new Map<string, string>();
    for (const item of assignments) assignmentByMemberDay.set(`${item.memberId}:${item.day}`, item.shift);

    const now = new Date().toISOString();
    for (const user of activeUsers) {
      let planning = db.plannings.find(p => p.userId === user.id && p.year === y && p.month === m);
      if (!planning) {
        planning = {
          id: `pln-${user.id}-${y}-${m}`,
          userId: user.id,
          userName: user.name,
          year: y,
          month: m,
          days: {},
          secondChoices: {},
          thirdChoices: {},
          aiDays: {},
          isFinal: false,
          updatedAt: now,
          updatedBy: `${req.user!.name} (AI Koerplanner)`,
        };
        db.plannings.push(planning);
      }
      const cleanDays = { ...(planning.days || {}) };
      for (const day of days) {
        // De AI-uitkomst vervangt alleen de eerste keuze. Niet-toegewezen teamleden krijgen X.
        cleanDays[day] = assignmentByMemberDay.get(`${user.id}:${day}`) || 'X';
      }
      planning.days = cleanDays;
      planning.updatedAt = now;
      planning.updatedBy = `${req.user!.name} (AI Koerplanner)`;
    }

    saveDatabase(db);
    return res.json({
      success: true,
      updated: assignments.length,
      markedUnavailable: activeUsers.length * days.length - assignments.length,
      message: `AI-planning toegepast: ${assignments.length} diensten toegewezen. De eerste keuze is bijgewerkt; tweede en derde keuzes zijn behouden. Niet-ingezette teamleden kregen X. De planning is nog niet definitief.`,
    });
  });

  // Finalize all team planning (Planner / Admin)
  app.post('/api/admin/planning/:year/:month/finalize', authMiddleware, requirePlannerOrAdminMiddleware, (req: AuthenticatedRequest, res: Response) => {
    const { year, month } = req.params;
    const { week } = req.body;
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);

    db.plannings.forEach(p => {
        if(p.year === y && p.month === m) {
            console.log('Finalizing planning for:', p.userId, y, m);
            p.isFinal = true;
            p.finalDays = { ...p.days };
            p.updatedAt = new Date().toISOString();
            p.updatedBy = `${req.user!.name} (Planner Afgesloten)`;
        }
    });

    saveDatabase(db);

    // Send Telegram notification
    const monthNames = ['Januari', 'Februari', 'Maart', 'April', 'Mei', 'Juni', 'Juli', 'Augustus', 'September', 'Oktober', 'November', 'December'];
    const monthName = monthNames[m - 1];
    let message = ''
    if(week){
      message = `De planning voor ${monthName} ${y}, week ${week} is zojuist afgerond door ${req.user!.name}, koerwerking.capturedcode.com/FL-planning`;
    }
    else{
      message = `De planning voor ${monthName} ${y} is zojuist afgerond door ${req.user!.name}, koerwerking.capturedcode.com/FL-planning`;
    }
    sendTelegramNotification(message);

    res.json({ success: true, message: 'Planning voor iedereen succesvol afgesloten als definitief.' });
  });

  // Firebase status endpoint
  app.get('/api/firebase/status', (_req, res) => {
    res.json({
      connected: isFirebaseConnected(),
      projectId: firebaseConfig.projectId,
      authDomain: firebaseConfig.authDomain,
      storageBucket: firebaseConfig.storageBucket,
      lastSyncAt: new Date().toISOString(),
    });
  });

  // Manual Firebase force-sync endpoint (for Admin)
  app.post('/api/firebase/sync', authMiddleware, requireAdminMiddleware, async (_req, res) => {
    try {
      const success = await saveRemoteDatabase(db);
      res.json({
        success,
        message: success ? 'Live database succesvol gesynchroniseerd met Cloud Firestore.' : 'Firebase synchronisatie is gestart of in wachtrij.',
        projectId: firebaseConfig.projectId,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'Fout bij synchroniseren naar Firebase: ' + (err?.message || 'Onbekende fout') });
    }
  });

  // === VITE MIDDLEWARE / STATIC ASSETS ===

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  startOCPlanningMonitor();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Neon Tokyo Planner server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();