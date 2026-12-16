// Local, read-only Goodreads ratings lookup backed by a SQLite file on a volume.
// The file is pulled from an S3-compatible bucket at startup and re-checked on a timer.
//
// npm install better-sqlite3 @aws-sdk/client-s3
//
// Environment:
//   RATINGS_DIR            volume mount path (default /data)
//   S3_ENDPOINT S3_BUCKET  bucket endpoint URL and bucket name
//   S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY
//   S3_REGION              (default auto)
//   RATINGS_RECHECK_HOURS  how often to look for a new version (default 6, 0 disables)

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');

const DIR = process.env.RATINGS_DIR || '/data';
const DB_PATH = path.join(DIR, 'ratings.db');
const TMP_PATH = path.join(DIR, 'ratings.db.tmp');
const VERSION_PATH = path.join(DIR, 'ratings.version');
const BUCKET = process.env.S3_BUCKET;
const RECHECK_HOURS = Number(process.env.RATINGS_RECHECK_HOURS ?? 6);
const SPACE_MARGIN = 200 * 1024 * 1024;

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || 'auto',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  },
});

let db = null;
let syncing = false;
const statements = new Map(); // prepared statements keyed by number of variants

function openDb() {
  db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  statements.clear();
}

function closeDb() {
  if (db) db.close();
  db = null;
  statements.clear();
}

function localVersion() {
  try {
    return JSON.parse(fs.readFileSync(VERSION_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function remoteVersion() {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: 'ratings.version' }));
  return JSON.parse(await res.Body.transformToString());
}

async function download(remote) {
  fs.rmSync(TMP_PATH, { force: true });

  // On a small volume the old and new files may not fit side by side.
  // If so, drop the old one first; lookups return null until the download finishes.
  const stat = fs.statfsSync(DIR);
  const free = stat.bavail * stat.bsize;
  if (free < remote.bytes + SPACE_MARGIN) {
    console.log('[ratings] not enough room for both files, removing the old one first');
    closeDb();
    fs.rmSync(DB_PATH, { force: true });
    fs.rmSync(VERSION_PATH, { force: true });
  }

  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: 'ratings.db' }));
  await pipeline(res.Body, fs.createWriteStream(TMP_PATH));

  const got = fs.statSync(TMP_PATH).size;
  if (got !== remote.bytes) {
    fs.rmSync(TMP_PATH, { force: true });
    throw new Error(`size mismatch: got ${got} bytes, expected ${remote.bytes}`);
  }

  closeDb();
  fs.renameSync(TMP_PATH, DB_PATH);
  fs.writeFileSync(VERSION_PATH, JSON.stringify(remote));
  openDb();
}

// Makes sure the newest ratings file is on the volume and open.
// Safe to call repeatedly; failures leave the current file in service.
async function syncRatingsDb() {
  if (syncing) return;
  syncing = true;
  try {
    const remote = await remoteVersion();
    const local = localVersion();
    const current = local && local.version === remote.version && fs.existsSync(DB_PATH);
    if (current) {
      if (!db) openDb();
      return;
    }
    console.log(`[ratings] downloading version ${remote.version} (${Math.round(remote.bytes / 1e6)} MB)`);
    await download(remote);
    console.log(`[ratings] now serving version ${remote.version}, ${remote.rows} rows`);
  } catch (err) {
    console.error('[ratings] sync failed:', err.message);
    if (!db && fs.existsSync(DB_PATH)) {
      try { openDb(); } catch (e) { console.error('[ratings] could not open existing file:', e.message); }
    }
  } finally {
    syncing = false;
  }
}

// Call once at startup. Resolves when the first sync attempt is finished.
async function initRatingsDb() {
  fs.mkdirSync(DIR, { recursive: true });
  await syncRatingsDb();
  if (RECHECK_HOURS > 0) {
    setInterval(syncRatingsDb, RECHECK_HOURS * 3600 * 1000).unref();
  }
}

// Same result shape as the old MariaDB lookup. Returns null when no variant
// matches or the file is not available.
function lookupRating(variants) {
  if (!db || !variants || variants.length === 0) return null;

  let stmt = statements.get(variants.length);
  if (!stmt) {
    const placeholders = variants.map(() => '?').join(',');
    stmt = db.prepare(
      `SELECT isbn, star_rating, num_ratings FROM ratings WHERE isbn IN (${placeholders}) LIMIT 1`
    );
    statements.set(variants.length, stmt);
  }

  const row = stmt.get(...variants);
  if (!row) return null;
  return {
    rating: parseFloat(row.star_rating) || 0,
    ratingsCount: parseInt(row.num_ratings) || 0,
    matchedIsbn: row.isbn || variants[0],
    source: 'goodreads',
  };
}

function ratingsReady() {
  return db !== null;
}

module.exports = { initRatingsDb, syncRatingsDb, lookupRating, ratingsReady };
