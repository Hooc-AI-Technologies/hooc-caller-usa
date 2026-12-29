import { Worker } from 'node:worker_threads';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import * as XLSX from 'xlsx';
import { normalizeImportedPhone } from './phone.js';
import {
  isMongoConnected,
  loadClientsFromMongo,
  upsertClientInMongo,
  replaceAllClientsInMongo,
  deleteClientsFromMongo,
} from './mongoStore.js';

const DATA_DIR = path.resolve('data');
const EXCEL_PATH = path.join(DATA_DIR, 'clients.xlsx');

export const STANDARD_COLUMNS = [
  'Name',
  'Phone',
  'Email',
  'Company',
  'Notes',
  'Status',
  'Interested',
  'Service_Type',
  'Budget',
  'Timeline',
  'Callback_Time',
  'Meeting_Time',
  'Meeting_Link',
  'Rating',
  'Rating_Asked',
  'Requirements',
  'Call_Summary',
  'Last_Called',
];

const COLUMN_ALIASES = {
  name: 'Name',
  clientname: 'Name',
  fullname: 'Name',
  decisionmakername: 'Name',
  phone: 'Phone',
  phonenumber: 'Phone',
  publicphone: 'Phone',
  mobile: 'Phone',
  mobilenumber: 'Phone',
  contact: 'Phone',
  number: 'Phone',
  email: 'Email',
  emailaddress: 'Email',
  publicbusinessemail: 'Email',
  businessemail: 'Email',
  mail: 'Email',
  company: 'Company',
  business: 'Company',
  businessname: 'Company',
  companyname: 'Company',
  shopname: 'Company',
  storename: 'Company',
  organization: 'Company',
  notes: 'Notes',
  note: 'Notes',
  status: 'Status',
  interested: 'Interested',
  servicetype: 'Service_Type',
  service: 'Service_Type',
  budget: 'Budget',
  timeline: 'Timeline',
  callbacktime: 'Callback_Time',
  callback: 'Callback_Time',
  meetingtime: 'Meeting_Time',
  meetinglink: 'Meeting_Link',
  meetlink: 'Meeting_Link',
  rating: 'Rating',
  callrating: 'Rating',
  ratingasked: 'Rating_Asked',
  askedonetime: 'Rating_Asked',
  requirements: 'Requirements',
  requirement: 'Requirements',
  callsummary: 'Call_Summary',
  summary: 'Call_Summary',
  lastcalled: 'Last_Called',
};

function normalizeKey(key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function normalizeRow(rawRow, fallbackId) {
  const row = {};
  for (const col of STANDARD_COLUMNS) {
    row[col] = '';
  }

  const extraContext = [];
  for (const [k, v] of Object.entries(rawRow)) {
    const val = v == null ? '' : String(v).trim();
    const normKey = normalizeKey(k);
    const mapped = COLUMN_ALIASES[normKey];
    if (mapped) {
      row[mapped] = val;
    } else if (
      val &&
      val !== 'N/A' &&
      [
        'category',
        'industry',
        'area',
        'website',
        'leadpainpoint',
        'automationopportunity',
        'operationalsignalhypothesisunlessverified',
        'potentialaicustomsoftwaresolution',
      ].includes(normKey)
    ) {
      extraContext.push(`${k}: ${val}`);
    } else if (k) {
      row[k] = val;
    }
  }

  if (!row.Notes && extraContext.length > 0) {
    row.Notes = extraContext.join(' | ');
  }
  if (row.Phone) {
    row.Phone = normalizeImportedPhone(row.Phone);
  }

  if (!row.Status) {
    row.Status = 'Pending';
  }
  row.id = fallbackId;
  return row;
}

class ExcelStore extends EventEmitter {
  constructor() {
    super();
    this.rows = [];
    this.init();
  }

  init() {
    ensureDataDir();
    if (fs.existsSync(EXCEL_PATH)) {
      this.loadFromDisk();
    } else {
      this.rows = [
        normalizeRow(
          {
            Name: 'Rahul Sharma',
            Phone: '+919876543210',
            Company: 'Sharma Electronics',
            Notes: 'Asked about online store last month',
            Status: 'Pending',
          },
          1
        ),
        normalizeRow(
          {
            Name: 'Priya Verma',
            Phone: '+919811122233',
            Company: 'Verma Fitness Studio',
            Notes: 'Looking to grow local bookings',
            Status: 'Pending',
          },
          2
        ),
      ];
      this.saveToDisk();
    }
  }

  loadFromDisk() {
    const buf = fs.readFileSync(EXCEL_PATH);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheetName = wb.SheetNames[0];
    const sheet = wb.Sheets[sheetName];
    const raw = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    this.rows = raw.map((r, idx) => normalizeRow(r, idx + 1));
  }

  saveToDisk() {
    this.dirty = true;
    this.emit('change', this.getClients());
    if (!this.writing && !this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 120);
  }

  flush() {
    this.flushTimer = null;
    if (!this.dirty || this.writing) return;
    this.dirty = false;
    this.writing = true;
    const writer = this.writer ||= new Worker(new URL('./workbookWriter.js', import.meta.url), { execArgv: [] });
    writer.ref();
    const done = error => {
      writer.off('error', failed);
      writer.off('message', done);
      writer.unref();
      this.writing = false;
      if (error) {
        this.dirty = true;
        console.error('[Excel] Save failed, retrying:', error);
      }
      if (this.dirty) this.flushTimer = setTimeout(() => this.flush(), error ? 3000 : 120);
    };
    const failed = err => { this.writer = null; done(err.message); };
    writer.once('error', failed);
    writer.once('message', done);
    const rows = this.rows.map(row => Object.fromEntries(STANDARD_COLUMNS.map(col => [col, row[col] ?? ''])));
    writer.postMessage({ rows, columns: STANDARD_COLUMNS, file: EXCEL_PATH });
  }

  async initFromMongo() {
    if (!isMongoConnected()) return;
    const docs = await loadClientsFromMongo();
    if (docs && docs.length > 0) {
      this.rows = docs.map((r, idx) => normalizeRow(r, r.id ?? idx + 1));
      this.saveToDisk();
    } else if (this.rows.length > 0) {
      replaceAllClientsInMongo(this.rows);
    }
  }

  getClients() {
    return this.rows.map((r) => ({ ...r }));
  }

  getClientById(id) {
    const numId = Number(id);
    const row = this.rows.find((r) => r.id === numId);
    return row ? { ...row } : null;
  }

  findClientByPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    const key = digits.length > 10 ? digits.slice(-10) : digits;
    if (!key) return null;
    const row = this.rows.find((r) => {
      const d = String(r.Phone || '').replace(/\D/g, '');
      const rKey = d.length > 10 ? d.slice(-10) : d;
      return rKey === key;
    });
    return row ? { ...row } : null;
  }

  getNextPendingClient() {
    const row = this.rows.find((r) => r.Status.toLowerCase() === 'pending');
    return row ? { ...row } : null;
  }

  addClient(data) {
    const nextId = this.rows.length > 0 ? Math.max(...this.rows.map((r) => r.id)) + 1 : 1;
    const row = normalizeRow(data, nextId);
    this.rows.push(row);
    this.saveToDisk();
    upsertClientInMongo(row);
    return { ...row };
  }

  updateClient(id, updates) {
    const numId = Number(id);
    const idx = this.rows.findIndex((r) => r.id === numId);
    if (idx === -1) return null;

    const current = this.rows[idx];
    for (const [k, v] of Object.entries(updates)) {
      if (k === 'id') continue;
      if (v !== undefined && v !== null) {
        current[k] = String(v).trim();
      }
    }
    this.saveToDisk();
    upsertClientInMongo(current);
    return { ...current };
  }

  deleteClients(ids) {
    const drop = new Set((ids || []).map(Number));
    const removed = this.rows.filter((r) => drop.has(r.id));
    if (!removed.length) return [];
    this.rows = this.rows.filter((r) => !drop.has(r.id));
    this.saveToDisk();
    deleteClientsFromMongo(removed.map((r) => r.id));
    return removed.map((r) => ({ ...r }));
  }
  importFromBuffer(buffer, { mode = 'replace' } = {}) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) {
      throw new Error('Uploaded Excel file has no sheets.');
    }
    const sheet = wb.Sheets[sheetName];
    const raw = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    if (raw.length === 0) {
      throw new Error('Uploaded Excel sheet is empty.');
    }

    if (mode === 'append') {
      const existingPhones = new Set(
        this.rows
          .map((r) => String(r.Phone || '').replace(/\D/g, '').slice(-10))
          .filter(Boolean)
      );
      let nextId = this.rows.length > 0 ? Math.max(...this.rows.map((r) => r.id)) + 1 : 1;
      let added = 0;
      for (const r of raw) {
        const normalized = normalizeRow(r, nextId);
        const phoneKey = String(normalized.Phone || '').replace(/\D/g, '').slice(-10);
        if (!phoneKey || existingPhones.has(phoneKey)) continue;
        existingPhones.add(phoneKey);
        this.rows.push(normalized);
        upsertClientInMongo(normalized);
        nextId += 1;
        added += 1;
      }
      this.saveToDisk();
      return { clients: this.getClients(), addedCount: added };
    }

    this.rows = raw.map((r, idx) => normalizeRow(r, idx + 1));
    this.saveToDisk();
    replaceAllClientsInMongo(this.rows);
    return { clients: this.getClients(), addedCount: this.rows.length };
  }

  exportToBuffer() {
    const cleanRows = this.rows.map((r) => {
      const out = {};
      for (const col of STANDARD_COLUMNS) {
        out[col] = r[col] ?? '';
      }
      return out;
    });
    const ws = XLSX.utils.json_to_sheet(cleanRows, { header: STANDARD_COLUMNS });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Clients');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  createTemplateBuffer() {
    const sample = [
      {
        Name: 'Amit Patel',
        Phone: '+919876543210',
        Email: '',
        Company: 'Patel Textiles',
        Notes: 'Inbound inquiry from Instagram',
        Status: 'Pending',
        Interested: '',
        Service_Type: '',
        Budget: '',
        Timeline: '',
        Requirements: '',
        Call_Summary: '',
        Last_Called: '',
      },
    ];
    const ws = XLSX.utils.json_to_sheet(sample, { header: STANDARD_COLUMNS });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Clients');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
}

export const excelStore = new ExcelStore();
