import { MongoClient } from 'mongodb';

let client = null;
let db = null;
let writeQueue = Promise.resolve();

function enqueue(fn) {
  writeQueue = writeQueue.then(fn).catch((err) => {
    console.error('[MongoDB] Write error:', err.message);
  });
  return writeQueue;
}

export function isMongoConnected() {
  return Boolean(db);
}

export async function initMongo() {
  const uri = (process.env.MONGODB_URI || '').trim();
  if (!uri) return false;
  if (db) return true;

  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    db = client.db();

    await Promise.all([
      db.collection('clients').createIndex({ id: 1 }, { unique: true }),
      db.collection('call_memories').createIndex({ phoneKey: 1 }, { unique: true }),
      db.collection('settings').createIndex({ key: 1 }, { unique: true }),
    ]);

    console.log(`[MongoDB] Connected to database "${db.databaseName}"`);
    return true;
  } catch (err) {
    console.error('[MongoDB] Connection failed (using local storage):', err.message);
    db = null;
    return false;
  }
}

export async function loadClientsFromMongo() {
  if (!db) return null;
  const docs = await db
    .collection('clients')
    .find({}, { projection: { _id: 0 } })
    .sort({ id: 1 })
    .toArray();
  return docs;
}

export function upsertClientInMongo(row) {
  if (!db || !row) return;
  const clean = { ...row };
  delete clean._id;
  enqueue(() =>
    db
      .collection('clients')
      .updateOne({ id: clean.id }, { $set: clean }, { upsert: true })
  );
}

export function deleteClientsFromMongo(ids) {
  if (!db || !ids?.length) return;
  enqueue(() => db.collection('clients').deleteMany({ id: { $in: ids } }));
}
export function replaceAllClientsInMongo(rows) {
  if (!db) return;
  const cleanRows = rows.map((r) => {
    const c = { ...r };
    delete c._id;
    return c;
  });
  enqueue(async () => {
    const col = db.collection('clients');
    await col.deleteMany({});
    if (cleanRows.length > 0) {
      await col.insertMany(cleanRows);
    }
  });
}

export async function loadAllCallMemoryFromMongo() {
  if (!db) return null;
  const docs = await db
    .collection('call_memories')
    .find({}, { projection: { _id: 0 } })
    .toArray();
  const map = {};
  for (const doc of docs) {
    if (doc.phoneKey) {
      map[doc.phoneKey] = Array.isArray(doc.entries) ? doc.entries : [];
    }
  }
  return map;
}

export function upsertCallMemoryInMongo(phoneKey, entries) {
  if (!db || !phoneKey) return;
  enqueue(() =>
    db
      .collection('call_memories')
      .updateOne(
        { phoneKey },
        { $set: { phoneKey, entries } },
        { upsert: true }
      )
  );
}

export async function loadSettingFromMongo(key) {
  if (!db) return null;
  const doc = await db.collection('settings').findOne({ key }, { projection: { _id: 0 } });
  return doc ? doc.value : null;
}

export function saveSettingToMongo(key, value) {
  if (!db || !key) return;
  enqueue(() =>
    db
      .collection('settings')
      .updateOne({ key }, { $set: { key, value } }, { upsert: true })
  );
}

export function deleteSettingFromMongo(key) {
  if (!db || !key) return;
  enqueue(() => db.collection('settings').deleteOne({ key }));
}
