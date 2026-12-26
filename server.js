const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

// Load environment variables from .env file when running locally
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    for (const line of envContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx !== -1) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch(e) {}

// Safe image parser: prevents breaking Data URIs which contain commas (e.g. data:image/jpeg;base64,...)
function parseImageList(images, fallbackSingle, defaultImg) {
  let list = [];
  if (Array.isArray(images)) {
    for (let i = 0; i < images.length; i++) {
      const cur = String(images[i]).trim();
      if (!cur) continue;
      if (cur.startsWith('data:') && !cur.includes(',') && i + 1 < images.length) {
        list.push(cur + ',' + String(images[i + 1]).trim());
        i++;
      } else {
        list.push(cur);
      }
    }
  } else if (typeof images === 'string' && images.trim()) {
    const raw = images.trim();
    if (raw.startsWith('[') && raw.endsWith(']')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parseImageList(parsed, fallbackSingle, defaultImg);
      } catch(e) {}
    }
    if (raw.startsWith('data:')) {
      const parts = raw.split(/\|\|\|/);
      if (parts.length > 1) {
        list = parts.map(p => p.trim()).filter(Boolean);
      } else {
        const matches = raw.match(/data:image\/[a-zA-Z0-9.+_-]+;base64,[A-Za-z0-9+/=]+|\/[^\s,]+|https?:\/\/[^\s,]+|assets\/[^\s,]+/g);
        if (matches && matches.length) list = matches;
        else list = [raw];
      }
    } else {
      list = raw.split(/\|\|\||,/).map(s => s.trim()).filter(Boolean);
    }
  }
  if (!list.length && fallbackSingle) {
    const single = String(fallbackSingle).trim();
    if (single) list = [single];
  }
  if (!list.length && defaultImg) {
    list = [defaultImg];
  }
  return list;
}

const app = express();
const PORT = process.env.PORT || 3001;

// ── MongoDB / Mongoose ──────────────────────────────────────────────────────
const {
  connectDB,
  getLastError,
  Settings, Milestone, Team, News, Event,
  Product, Newsletter, Subscriber, Contact, Volunteer, Donation, Order, AuditReport, HeroSlide, FileChunk,
} = require('./db');

const UPLOADS_FALLBACK_DIR = path.join(__dirname, 'data', 'uploads');
try {
  if (!fs.existsSync(UPLOADS_FALLBACK_DIR)) fs.mkdirSync(UPLOADS_FALLBACK_DIR, { recursive: true });
} catch(e) {}

// Ensure database is connected before handling API requests (critical for serverless / Vercel)
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  }
  if (req.path.startsWith('/api') || req.path === '/admin' || req.path.startsWith('/assets/images/')) {
    try {
      await connectDB();
    } catch(e) {}
  }
  next();
});

// Connect to MongoDB at startup (non-blocking for local server)
connectDB().catch(() => {});

// Middlewares - Support large uploads for user's own photos
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

function hasMongoConfigured() {
  return Boolean(process.env.MONGO_URI);
}

function ensureMongoOr503(res) {
  if (hasMongoConfigured() && !isMongoReady()) {
    res.status(503).json({ ok: false, error: 'Database connecting, please retry.' });
    return true;
  }
  return false;
}

function parseDataUri(dataUri) {
  if (!dataUri || typeof dataUri !== 'string' || !dataUri.startsWith('data:')) return null;
  const commaIdx = dataUri.indexOf(',');
  if (commaIdx === -1) return null;
  const meta = dataUri.slice(5, commaIdx);
  const b64 = dataUri.slice(commaIdx + 1);
  const mime = (meta.split(';')[0] || 'application/octet-stream').trim();
  return { mime, buffer: Buffer.from(b64, 'base64') };
}

function quickVersionHash(str) {
  let h = str.length;
  const sample = str.slice(0, 64) + str.slice(-64);
  for (let i = 0; i < sample.length; i++) {
    h = ((h << 5) - h + sample.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function sanitizeSitePhotosMap(sitePhotos) {
  if (!sitePhotos || typeof sitePhotos !== 'object') return {};
  const out = {};
  for (const [slot, val] of Object.entries(sitePhotos)) {
    if (typeof val === 'string' && val.startsWith('data:') && SITE_SLOT_MAP[slot]) {
      out[slot] = `/api/site-photo/${slot}?v=${quickVersionHash(val)}`;
    } else if (typeof val === 'string' && val.startsWith('/assets/images/') && SITE_SLOT_MAP[slot]) {
      out[slot] = `/api/site-photo/${slot}`;
    } else {
      out[slot] = val;
    }
  }
  return out;
}

function sanitizeImageListForApi(type, id, images, fallbackSingle) {
  const raw = Array.isArray(images) && images.length ? images : (fallbackSingle ? [fallbackSingle] : []);
  return raw.map((img, idx) => {
    if (typeof img === 'string' && img.startsWith('data:')) {
      return `/api/media/${type}/${id}/${idx}?v=${quickVersionHash(img)}`;
    }
    return img;
  });
}

function sanitizeNewsDoc(n) {
  if (!n) return n;
  const imgs = sanitizeImageListForApi('news', n.id, n.images, n.image);
  return { ...n, image: imgs[0] || n.image, images: imgs };
}

function sanitizeProductDoc(p) {
  if (!p) return p;
  const imgs = sanitizeImageListForApi('products', p.id, p.images, p.image);
  return { ...p, image: imgs[0] || p.image, images: imgs };
}

function sanitizeHeroSlideDoc(s) {
  if (!s) return s;
  const img = (typeof s.image === 'string' && s.image.startsWith('data:'))
    ? `/api/media/hero-slides/${s.id}/0?v=${quickVersionHash(s.image)}`
    : s.image;
  return { ...s, image: img };
}

async function deleteStoredFileIfChunked(urlOrList) {
  const urls = Array.isArray(urlOrList) ? urlOrList : [urlOrList];
  for (const url of urls) {
    if (!url || typeof url !== 'string' || !url.startsWith('/api/files/')) continue;
    const fileId = url.replace('/api/files/', '').split('?')[0].replace(/[^a-zA-Z0-9_-]/g, '');
    if (!fileId) continue;
    try {
      if (isMongoReady()) await FileChunk.deleteMany({ fileId });
    } catch (e) {}
    try {
      const files = fs.readdirSync(UPLOADS_FALLBACK_DIR).filter(f => f.startsWith(fileId + '.'));
      for (const f of files) fs.unlinkSync(path.join(UPLOADS_FALLBACK_DIR, f));
    } catch (e) {}
  }
}

// ── STATIC FILE SERVING (must be early so Vercel serves assets correctly) ──
const SITE_SLOT_MAP = {
  monogram: 'roshni_logo.jpg',
  village: 'village_community.jpg',
  school: 'green_earth_school.jpg',
  bakery: 'organic_bakery.jpg',
  farm: 'organic_farm.jpg',
  crafts: 'crafts_workshop.jpg',
  textile: 'textile_workshop.jpg',
  woodwork: 'woodwork_workshop.jpg',
  art: 'art_workshop.jpg',
  about: 'about_page.jpg',
  volunteer: 'volunteer_page.jpg',
  cbr: 'cbr_program.jpg'
};
const SITE_SLOT_FALLBACKS = {
  monogram: '/assets/images/roshni_logo.jpg',
  village: '/assets/images/village_community.jpg',
  school: '/assets/images/green_earth_school.jpg',
  bakery: '/assets/images/organic_bakery.jpg',
  farm: '/assets/images/organic_farm.jpg',
  crafts: '/assets/images/crafts_workshop.jpg',
  textile: '/assets/images/crafts_workshop.jpg',
  woodwork: '/assets/images/crafts_workshop.jpg',
  art: '/assets/images/crafts_workshop.jpg',
  about: '/assets/images/village_community.jpg',
  volunteer: '/assets/images/crafts_workshop.jpg',
  cbr: '/assets/images/village_community.jpg'
};
const FILENAME_TO_SLOT = Object.fromEntries(Object.entries(SITE_SLOT_MAP).map(([k, v]) => [v, k]));

app.get('/assets/images/:filename', async (req, res, next) => {
  const slot = FILENAME_TO_SLOT[req.params.filename];
  if (!slot) return next();
  try {
    if (isMongoReady()) {
      const settings = await Settings.findOne().lean();
      const dataUri = settings && settings.sitePhotos && settings.sitePhotos[slot];
      const parsed = parseDataUri(dataUri);
      if (parsed) {
        res.set('Content-Type', parsed.mime);
        res.set('Cache-Control', req.query.v ? 'public, max-age=86400' : 'no-cache, must-revalidate');
        return res.send(parsed.buffer);
      }
    }
  } catch (e) { console.error('[SitePhoto GET]', e.message); }
  next();
});

app.use(express.static(path.join(__dirname)));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// Helper to safely read and write JSON files (fallback / seed)
const DATA_DIR = path.join(__dirname, 'data');
const IMAGES_DIR = path.join(__dirname, 'assets', 'images');
const DOCS_DIR = path.join(__dirname, 'assets', 'documents');

try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
} catch(e) {}
try {
  if (!fs.existsSync(IMAGES_DIR)) fs.mkdirSync(IMAGES_DIR, { recursive: true });
} catch(e) {}
try {
  if (!fs.existsSync(DOCS_DIR)) fs.mkdirSync(DOCS_DIR, { recursive: true });
} catch(e) {}

function readData(file, defaultVal = []) {
  const filePath = path.join(DATA_DIR, file);
  try {
    if (!fs.existsSync(filePath)) {
      try {
        fs.writeFileSync(filePath, JSON.stringify(defaultVal, null, 2), 'utf-8');
      } catch(wErr) {}
      return defaultVal;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Error reading ${file}:`, err.message);
    return defaultVal;
  }
}

function writeData(file, data) {
  const filePath = path.join(DATA_DIR, file);
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.error(`Error writing ${file}:`, err.message);
    return false;
  }
}

// Helper: check if mongoose is connected
function isMongoReady() {
  const mongoose = require('mongoose');
  return mongoose.connection.readyState === 1;
}

// ── API ROUTES ─────────────────────────────────────────────────────────────

// 1. Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Roshni Association API',
    mongoReady: isMongoReady(),
    hasMongoUri: Boolean(process.env.MONGO_URI),
    mongoError: getLastError(),
    timestamp: new Date().toISOString()
  });
});

// 2. Real-Time Settings & Verified Organizational Figures
app.get('/api/settings', async (req, res) => {
  const defaults = {
    foundedYear: 1991, specialResidentsCount: 42, studentsEnrolledCount: 400,
    activeWorkshopsCount: 5, residentialHousesCount: 4,
    organizationName: 'Roshni Association',
    tagline: 'Society for the Welfare of Special Persons',
    phone: '+92 42 37167791', whatsapp: '+92 322 4767808',
    email: 'pr@roshni.org.pk', address: 'Karbath Soling, Bedian Road, Lahore, Pakistan'
  };
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      let doc = await Settings.findOne().lean();
      if (!doc) doc = (await Settings.create(defaults)).toObject();
      if (doc.sitePhotos) doc.sitePhotos = sanitizeSitePhotosMap(doc.sitePhotos);
      return res.json(doc);
    }
  } catch(e) { console.error('[Settings GET]', e.message); }
  const localDoc = readData('settings.json', defaults);
  if (localDoc && localDoc.sitePhotos) localDoc.sitePhotos = sanitizeSitePhotosMap(localDoc.sitePhotos);
  res.json(localDoc);
});

app.put('/api/settings', async (req, res) => {
  try {
    if (isMongoReady()) {
      const doc = await Settings.findOneAndUpdate({}, { $set: req.body }, { new: true, upsert: true });
      const obj = doc.toObject();
      writeData('settings.json', obj);
      if (obj.sitePhotos) obj.sitePhotos = sanitizeSitePhotosMap(obj.sitePhotos);
      return res.json({ ok: true, data: obj });
    }
  } catch(e) { console.error('[Settings PUT]', e.message); }
  const existing = readData('settings.json', {});
  const updated = { ...existing, ...req.body };
  writeData('settings.json', updated);
  res.json({ ok: true, data: updated });
});

// 3. User Photo, Monogram & Chunked PDF Upload / Serving
app.post('/api/upload', async (req, res) => {
  const { slot, base64Data, filename } = req.body;
  if (!base64Data) {
    return res.status(400).json({ ok: false, error: 'base64Data is required.' });
  }

  const parsed = parseDataUri(base64Data);
  const buffer = parsed ? parsed.buffer : Buffer.from(base64Data, 'base64');
  const mime = parsed ? parsed.mime : (filename && filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
  const dataUri = parsed ? base64Data : `data:${mime};base64,${buffer.toString('base64')}`;

  const slotMap = SITE_SLOT_MAP;

  const isPdf = (filename && filename.toLowerCase().endsWith('.pdf')) || (mime === 'application/pdf');
  const cleanName = filename ? path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') : (isPdf ? `document_${Date.now()}.pdf` : `upload_${Date.now()}.jpg`);
  const targetFilename = (slot && slotMap[slot]) ? slotMap[slot] : cleanName;

  if (slot && slotMap[slot] && isMongoReady()) {
    try {
      await Settings.findOneAndUpdate(
        {},
        { $set: { [`sitePhotos.${slot}`]: dataUri } },
        { upsert: true, new: true }
      );
    } catch (e) {
      console.error('[Upload Slot MongoDB]', e.message);
    }
  }

  try {
    const destDir = isPdf ? DOCS_DIR : IMAGES_DIR;
    const targetPath = path.join(destDir, targetFilename);
    fs.writeFileSync(targetPath, buffer);
  } catch(e) {}

  const publicUrl = (slot && slotMap[slot]) ? `/api/site-photo/${slot}?v=${quickVersionHash(dataUri)}` : dataUri;
  res.json({ ok: true, slot, url: publicUrl, dataUri, filename: targetFilename });
});

app.get('/api/site-photo/:slot', async (req, res) => {
  const slot = String(req.params.slot || '').trim();
  if (!SITE_SLOT_MAP[slot]) return res.status(404).send('Unknown photo slot');
  if (ensureMongoOr503(res)) return;
  try {
    let val = null;
    if (isMongoReady()) {
      const settings = await Settings.findOne({}, { [`sitePhotos.${slot}`]: 1 }).lean();
      val = settings && settings.sitePhotos && settings.sitePhotos[slot];
    } else {
      const localDoc = readData('settings.json', {});
      val = localDoc && localDoc.sitePhotos && localDoc.sitePhotos[slot];
    }
    const parsed = parseDataUri(val);
    if (parsed) {
      res.setHeader('Content-Type', parsed.mime || 'image/jpeg');
      res.setHeader('Cache-Control', req.query.v ? 'public, max-age=86400' : 'no-cache, must-revalidate');
      return res.send(parsed.buffer);
    }
    if (val && typeof val === 'string' && !val.startsWith('/assets/images/about_page') && !val.startsWith('/assets/images/volunteer_page') && !val.startsWith('/assets/images/cbr_program')) {
      return res.redirect(val.startsWith('/') || val.startsWith('http') ? val : '/' + val);
    }
  } catch (e) {
    console.error('[SitePhoto API GET]', e.message);
  }
  return res.redirect(SITE_SLOT_FALLBACKS[slot] || '/assets/images/village_community.jpg');
});

app.post('/api/upload-chunk', async (req, res) => {
  const { fileId, chunkIndex, totalChunks, filename, mimeType, data } = req.body;
  if (!fileId || chunkIndex === undefined || !totalChunks || !data) {
    return res.status(400).json({ ok: false, error: 'Missing chunk upload parameters.' });
  }
  const safeId = String(fileId).replace(/[^a-zA-Z0-9_-]/g, '');
  const idx = Number(chunkIndex);
  const total = Number(totalChunks);
  const cleanFilename = filename ? path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') : 'document.pdf';
  const mime = mimeType || 'application/pdf';

  try {
    if (isMongoReady()) {
      await FileChunk.findOneAndUpdate(
        { fileId: safeId, chunkIndex: idx },
        { $set: { fileId: safeId, chunkIndex: idx, totalChunks: total, filename: cleanFilename, mimeType: mime, data: String(data) } },
        { upsert: true, new: true }
      );
      return res.json({ ok: true, fileId: safeId, chunkIndex: idx, url: `/api/files/${safeId}` });
    }
  } catch (e) {
    console.error('[Upload Chunk MongoDB]', e.message);
    return res.status(500).json({ ok: false, error: 'Failed to store file chunk: ' + e.message });
  }

  try {
    fs.writeFileSync(
      path.join(UPLOADS_FALLBACK_DIR, `${safeId}.part${idx}.json`),
      JSON.stringify({ chunkIndex: idx, totalChunks: total, filename: cleanFilename, mimeType: mime, data: String(data) })
    );
    return res.json({ ok: true, fileId: safeId, chunkIndex: idx, url: `/api/files/${safeId}` });
  } catch (e) {
    return res.status(500).json({ ok: false, error: 'Failed to write file chunk.' });
  }
});

app.get('/api/files/:fileId', async (req, res) => {
  const safeId = String(req.params.fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return res.status(400).send('Invalid file ID');

  let chunks = [];
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      chunks = await FileChunk.find({ fileId: safeId }).sort({ chunkIndex: 1 }).lean();
    }
  } catch (e) {
    console.error('[File GET]', e.message);
  }

  if (!chunks.length) {
    try {
      const partFiles = fs.readdirSync(UPLOADS_FALLBACK_DIR)
        .filter(f => f.startsWith(safeId + '.part'))
        .map(f => JSON.parse(fs.readFileSync(path.join(UPLOADS_FALLBACK_DIR, f), 'utf8')))
        .sort((a, b) => a.chunkIndex - b.chunkIndex);
      chunks = partFiles;
    } catch (e) {}
  }

  if (!chunks.length) return res.status(404).send('Uploaded file not found');

  const meta = chunks[0];
  const fullBuffer = Buffer.concat(chunks.map(c => Buffer.from(c.data || '', 'base64')));
  res.setHeader('Content-Type', meta.mimeType || 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${meta.filename || 'document.pdf'}"`);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(fullBuffer);
});

app.get('/api/media/:type/:id/:idx?', async (req, res) => {
  const { type } = req.params;
  const id = Number(req.params.id);
  const idx = Number(req.params.idx || 0);
  if (ensureMongoOr503(res)) return;

  const modelMap = { news: News, products: Product, team: Team, 'hero-slides': HeroSlide };
  const fileMap = { news: 'news.json', products: 'products.json', team: 'team.json', 'hero-slides': 'hero_slides.json' };
  const Model = modelMap[type];
  if (!Model) return res.status(404).send('Unknown media type');

  let item = null;
  try {
    if (isMongoReady()) item = await Model.findOne({ id }).lean();
  } catch (e) {}
  if (!item && fileMap[type]) {
    item = readData(fileMap[type], []).find(x => Number(x.id) === id);
  }
  if (!item) return res.status(404).send('Media not found');

  let src = '';
  if (Array.isArray(item.images) && item.images.length) {
    src = item.images[idx] || item.images[0] || '';
  } else {
    src = item.image || '';
  }

  const parsed = parseDataUri(src);
  if (parsed) {
    res.setHeader('Content-Type', parsed.mime || 'image/jpeg');
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=86400' : 'no-cache, must-revalidate');
    return res.send(parsed.buffer);
  }
  if (!src) return res.status(404).send('Image not found');
  const redirectTarget = (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('/')) ? src : '/' + src;
  return res.redirect(redirectTarget);
});

// 4. Milestones CRUD
app.get('/api/milestones', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) return res.json(await Milestone.find().sort({ year: 1 }).lean());
  } catch(e) { console.error('[Milestones GET]', e.message); }
  res.json(readData('milestones.json'));
});

app.post('/api/milestones', async (req, res) => {
  const { year, title, description } = req.body;
  if (!year || !title) return res.status(400).json({ ok: false, error: 'Year and title are required.' });
  const doc = { id: Date.now(), year: String(year).trim(), title: String(title).trim(), description: description ? String(description).trim() : '' };
  try {
    if (isMongoReady()) {
      const saved = await Milestone.create(doc);
      return res.status(201).json({ ok: true, data: saved.toObject() });
    }
  } catch(e) { console.error('[Milestones POST]', e.message); }
  const list = readData('milestones.json'); list.push(doc); writeData('milestones.json', list);
  res.status(201).json({ ok: true, data: doc });
});

app.delete('/api/milestones/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) await Milestone.deleteOne({ id });
  } catch(e) { console.error('[Milestones DELETE]', e.message); }
  let list = readData('milestones.json'); writeData('milestones.json', list.filter(m => m.id !== id));
  res.json({ ok: true, message: 'Milestone deleted.' });
});

// 4b. Team & Profiles CRUD
function sanitizeTeamListForResponse(list) {
  return (list || []).map(item => ({
    ...item,
    image: (typeof item.image === 'string' && item.image.startsWith('data:'))
      ? `/api/media/team/${item.id}/0?v=${quickVersionHash(item.image)}`
      : (item.image || '/assets/images/roshni_logo.jpg'),
    pdfUrl: (item.pdfUrl && item.pdfUrl.startsWith('data:')) ? `/api/team/${item.id}/pdf` : (item.pdfUrl || '')
  }));
}

app.get('/api/team', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const list = await Team.aggregate([
        { $sort: { createdAt: -1 } },
        {
          $project: {
            _id: 1, id: 1, name: 1, role: 1, category: 1, bio: 1, createdAt: 1,
            image: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$image', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/media/team/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/0?v=', { $toString: { $strLenCP: { $ifNull: ['$image', ''] } } }] },
                { $ifNull: ['$image', '/assets/images/roshni_logo.jpg'] }
              ]
            },
            pdfUrl: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$pdfUrl', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/team/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/pdf'] },
                { $ifNull: ['$pdfUrl', ''] }
              ]
            }
          }
        }
      ]);
      return res.json(list);
    }
  } catch(e) { console.error('[Team GET]', e.message); }
  res.json(sanitizeTeamListForResponse(readData('team.json')));
});

app.get('/api/team/:id/pdf', async (req, res) => {
  const id = Number(req.params.id);
  let item = null;
  try {
    if (isMongoReady()) item = await Team.findOne({ id }).lean();
  } catch(e) {}
  if (!item) {
    const list = readData('team.json');
    item = list.find(t => t.id === id);
  }
  if (!item || !item.pdfUrl) return res.status(404).send('Profile PDF document not found');

  if (item.pdfUrl.startsWith('data:')) {
    const matches = item.pdfUrl.match(/^data:application\/pdf;base64,(.+)$/);
    const buf = matches ? Buffer.from(matches[1], 'base64') : Buffer.from(item.pdfUrl.split(',')[1] || '', 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${(item.name || 'profile').replace(/[^a-zA-Z0-9_-]/g, '_')}_profile.pdf"`);
    return res.send(buf);
  }
  res.redirect(item.pdfUrl);
});

app.post('/api/team', async (req, res) => {
  const { name, role, category, bio, image, pdfUrl } = req.body;
  if (!name || !role) return res.status(400).json({ ok: false, error: 'Name and role are required.' });
  const doc = {
    id: Date.now(),
    name: String(name).trim(),
    role: String(role).trim(),
    category: category || 'staff',
    bio: bio ? String(bio).trim() : '',
    image: image ? String(image).trim() : '/assets/images/roshni_logo.jpg',
    pdfUrl: pdfUrl ? String(pdfUrl).trim() : '',
    createdAt: new Date()
  };
  try {
    if (isMongoReady()) {
      const saved = await Team.create(doc);
      return res.status(201).json({ ok: true, data: sanitizeTeamListForResponse([saved.toObject()])[0] });
    }
  } catch(e) { console.error('[Team POST]', e.message); }
  const list = readData('team.json'); list.push(doc); writeData('team.json', list);
  res.status(201).json({ ok: true, data: sanitizeTeamListForResponse([doc])[0] });
});

app.put('/api/team/:id', async (req, res) => {
  const id = Number(req.params.id);
  const { name, role, category, bio, image, pdfUrl } = req.body;
  if (!name || !role) return res.status(400).json({ ok: false, error: 'Name and role are required.' });
  const updateFields = {
    name: String(name).trim(),
    role: String(role).trim(),
    category: category || 'staff',
    bio: bio ? String(bio).trim() : ''
  };
  const trimmedImage = image !== undefined ? String(image).trim() : '';
  if (!trimmedImage.startsWith(`/api/media/team/${id}/`)) {
    updateFields.image = trimmedImage || '/assets/images/roshni_logo.jpg';
  }
  const trimmedPdf = pdfUrl !== undefined ? String(pdfUrl).trim() : '';
  // Preserve existing stored Data URI if the edit form kept the virtual /api/team/:id/pdf path
  if (!trimmedPdf.startsWith(`/api/team/${id}/pdf`)) {
    updateFields.pdfUrl = trimmedPdf;
  }
  try {
    if (isMongoReady()) {
      const updated = await Team.findOneAndUpdate({ id }, { $set: updateFields }, { new: true }).lean();
      if (updated) return res.json({ ok: true, data: sanitizeTeamListForResponse([updated])[0] });
    }
  } catch(e) { console.error('[Team PUT]', e.message); }
  let list = readData('team.json');
  list = list.map(t => t.id === id ? { ...t, ...updateFields } : t);
  writeData('team.json', list);
  res.json({ ok: true });
});

app.delete('/api/team/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await Team.findOne({ id }).lean();
      if (existing) await deleteStoredFileIfChunked([existing.pdfUrl, existing.image]);
      await Team.deleteOne({ id });
    }
  } catch(e) { console.error('[Team DELETE]', e.message); }
  let list = readData('team.json');
  const existingLocal = list.find(t => t.id === id);
  if (existingLocal) await deleteStoredFileIfChunked([existingLocal.pdfUrl, existingLocal.image]);
  writeData('team.json', list.filter(t => t.id !== id));
  res.json({ ok: true, message: 'Team member deleted.' });
});

// 5. Live Real-Time Statistics
app.get('/api/stats', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const [contacts, volunteers, donations, orders, subscribers, news, events, products, milestones, settings] = await Promise.all([
        Contact.countDocuments(), Volunteer.countDocuments(), Donation.find().lean(),
        Order.find().lean(), Subscriber.countDocuments(), News.countDocuments(),
        Event.countDocuments(), Product.countDocuments(), Milestone.countDocuments(),
        Settings.findOne({}, { sitePhotos: 0 }).lean()
      ]);
      const s = settings || { foundedYear: 1991, specialResidentsCount: 42, studentsEnrolledCount: 400, activeWorkshopsCount: 5, residentialHousesCount: 4 };
      const totalDonationAmount = donations.reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
      const totalSalesAmount = orders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
      const yearsOfService = new Date().getFullYear() - (Number(s.foundedYear) || 1991);
      return res.json({ yearsOfService, foundedYear: s.foundedYear, specialResidentsCount: Number(s.specialResidentsCount) || 42, studentsEnrolledCount: Number(s.studentsEnrolledCount) || 400, activeWorkshopsCount: Number(s.activeWorkshopsCount) || 5, residentialHousesCount: Number(s.residentialHousesCount) || 4, totalMilestones: milestones, totalVolunteers: volunteers, totalContacts: contacts, totalDonations: donations.length, totalDonationAmount, totalOrders: orders.length, totalSalesAmount, totalSubscribers: subscribers, totalNews: news, totalEvents: events, totalProducts: products });
    }
  } catch(e) { console.error('[Stats GET]', e.message); }
  // JSON fallback
  const contacts = readData('contacts.json');
  const volunteers = readData('volunteers.json');
  const donations = readData('donations.json');
  const orders = readData('orders.json');
  const subscribers = readData('subscribers.json');
  const news = readData('news.json');
  const events = readData('events.json');
  const products = readData('products.json');
  const milestones = readData('milestones.json');
  const settings = readData('settings.json', { foundedYear: 1991, specialResidentsCount: 42, studentsEnrolledCount: 400, activeWorkshopsCount: 5, residentialHousesCount: 4 });
  const totalDonationAmount = donations.reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
  const totalSalesAmount = orders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
  const yearsOfService = new Date().getFullYear() - (Number(settings.foundedYear) || 1991);
  res.json({ yearsOfService, foundedYear: settings.foundedYear, specialResidentsCount: Number(settings.specialResidentsCount) || 42, studentsEnrolledCount: Number(settings.studentsEnrolledCount) || 400, activeWorkshopsCount: Number(settings.activeWorkshopsCount) || 5, residentialHousesCount: Number(settings.residentialHousesCount) || 4, totalMilestones: milestones.length, totalVolunteers: volunteers.length, totalContacts: contacts.length, totalDonations: donations.length, totalDonationAmount, totalOrders: orders.length, totalSalesAmount, totalSubscribers: subscribers.length, totalNews: news.length, totalEvents: events.length, totalProducts: products.length });
});

// 6. News & Media CRUD
app.get('/api/news', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const list = await News.aggregate([
        { $sort: { createdAt: -1 } },
        {
          $project: {
            _id: 1, id: 1, title: 1, category: 1, date: 1, summary: 1, content: 1, video: 1, createdAt: 1,
            image: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$image', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/media/news/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/0?v=', { $toString: { $strLenCP: { $ifNull: ['$image', ''] } } }] },
                '$image'
              ]
            },
            images: {
              $map: {
                input: { $range: [0, { $size: { $ifNull: ['$images', []] } }] },
                as: 'idx',
                in: {
                  $let: {
                    vars: { item: { $arrayElemAt: ['$images', '$$idx'] } },
                    in: {
                      $cond: [
                        { $eq: [{ $substrCP: [{ $ifNull: ['$$item', ''] }, 0, 5] }, 'data:'] },
                        { $concat: ['/api/media/news/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/', { $toString: '$$idx' }, '?v=', { $toString: { $strLenCP: { $ifNull: ['$$item', ''] } } }] },
                        '$$item'
                      ]
                    }
                  }
                }
              }
            }
          }
        }
      ]);
      return res.json(list);
    }
  } catch(e) { console.error('[News GET]', e.message); }
  res.json(readData('news.json').map(sanitizeNewsDoc));
});

app.post('/api/news', async (req, res) => {
  const { title, category, date, image, images, video, summary, content } = req.body;
  if (!title || !summary) return res.status(400).json({ ok: false, error: 'Title and summary are required.' });
  const imgList = parseImageList(images, image, 'assets/images/village_community.jpg');
  const doc = { id: Date.now(), title: String(title).trim(), category: category || 'Village Life', date: date || new Date().toISOString().split('T')[0], image: imgList[0], images: imgList, video: video ? String(video).trim() : '', summary: String(summary).trim(), content: content ? String(content).trim() : String(summary).trim(), createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await News.create(doc);
      return res.status(201).json({ ok: true, data: sanitizeNewsDoc(saved.toObject()) });
    }
  } catch(e) { console.error('[News POST]', e.message); }
  const list = readData('news.json'); list.unshift(doc); writeData('news.json', list);
  res.status(201).json({ ok: true, data: sanitizeNewsDoc(doc) });
});

app.delete('/api/news/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await News.findOne({ id }).lean();
      if (existing) await deleteStoredFileIfChunked([existing.image, existing.video, ...(existing.images || [])]);
      await News.deleteOne({ id });
    }
  } catch(e) { console.error('[News DELETE]', e.message); }
  let list = readData('news.json');
  const existingLocal = list.find(n => n.id === id);
  if (existingLocal) await deleteStoredFileIfChunked([existingLocal.image, ...(existingLocal.images || [])]);
  writeData('news.json', list.filter(n => n.id !== id));
  res.json({ ok: true, message: 'News item deleted.' });
});

// 7. Events CRUD
app.get('/api/events', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) return res.json(await Event.find().sort({ createdAt: -1 }).lean());
  } catch(e) { console.error('[Events GET]', e.message); }
  res.json(readData('events.json'));
});

app.post('/api/events', async (req, res) => {
  const { title, date, time, location, category, image, images, description } = req.body;
  if (!title || !date) return res.status(400).json({ ok: false, error: 'Title and date are required.' });
  const imgList = parseImageList(images, image, '');
  const doc = { id: Date.now(), title: String(title).trim(), date: String(date).trim(), time: time || '10:00 AM', location: location || 'Roshni Village, Bedian Road, Lahore', category: category || 'Community Event', image: imgList[0] || '', images: imgList, description: description ? String(description).trim() : '', createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Event.create(doc);
      return res.status(201).json({ ok: true, data: saved.toObject() });
    }
  } catch(e) { console.error('[Events POST]', e.message); }
  const list = readData('events.json'); list.unshift(doc); writeData('events.json', list);
  res.status(201).json({ ok: true, data: doc });
});

app.delete('/api/events/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await Event.findOne({ id }).lean();
      if (existing) await deleteStoredFileIfChunked([existing.image, ...(existing.images || [])]);
      await Event.deleteOne({ id });
    }
  } catch(e) { console.error('[Events DELETE]', e.message); }
  let list = readData('events.json'); writeData('events.json', list.filter(e => e.id !== id));
  res.json({ ok: true, message: 'Event deleted.' });
});

// 8. Products CRUD
app.get('/api/products', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const list = await Product.aggregate([
        { $sort: { createdAt: -1 } },
        {
          $project: {
            _id: 1, id: 1, category: 1, title: 1, workshop: 1, price: 1, icon: 1, desc: 1, inStock: 1, createdAt: 1,
            image: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$image', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/media/products/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/0?v=', { $toString: { $strLenCP: { $ifNull: ['$image', ''] } } }] },
                '$image'
              ]
            },
            images: {
              $map: {
                input: { $range: [0, { $size: { $ifNull: ['$images', []] } }] },
                as: 'idx',
                in: {
                  $let: {
                    vars: { item: { $arrayElemAt: ['$images', '$$idx'] } },
                    in: {
                      $cond: [
                        { $eq: [{ $substrCP: [{ $ifNull: ['$$item', ''] }, 0, 5] }, 'data:'] },
                        { $concat: ['/api/media/products/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/', { $toString: '$$idx' }, '?v=', { $toString: { $strLenCP: { $ifNull: ['$$item', ''] } } }] },
                        '$$item'
                      ]
                    }
                  }
                }
              }
            }
          }
        }
      ]);
      return res.json(list);
    }
  } catch(e) { console.error('[Products GET]', e.message); }
  res.json(readData('products.json').map(sanitizeProductDoc));
});

app.post('/api/products', async (req, res) => {
  const { title, category, workshop, price, icon, image, images, desc } = req.body;
  if (!title || !price) return res.status(400).json({ ok: false, error: 'Product title and price are required.' });
  const imgList = parseImageList(images, image, 'assets/images/crafts_workshop.jpg');
  const doc = { id: Date.now(), category: category || 'bakery', title: String(title).trim(), workshop: workshop || 'Roshni Workshop', price: Number(price) || 500, icon: icon || '🎁', image: imgList[0], images: imgList, desc: desc ? String(desc).trim() : '', inStock: true, createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Product.create(doc);
      return res.status(201).json({ ok: true, data: sanitizeProductDoc(saved.toObject()) });
    }
  } catch(e) { console.error('[Products POST]', e.message); }
  const list = readData('products.json'); list.unshift(doc); writeData('products.json', list);
  res.status(201).json({ ok: true, data: sanitizeProductDoc(doc) });
});

app.delete('/api/products/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await Product.findOne({ id }).lean();
      if (existing) await deleteStoredFileIfChunked([existing.image, ...(existing.images || [])]);
      await Product.deleteOne({ id });
    }
  } catch(e) { console.error('[Products DELETE]', e.message); }
  let list = readData('products.json');
  const existingLocal = list.find(p => p.id === id);
  if (existingLocal) await deleteStoredFileIfChunked([existingLocal.image, ...(existingLocal.images || [])]);
  writeData('products.json', list.filter(p => p.id !== id));
  res.json({ ok: true, message: 'Product deleted.' });
});

// 9. Newsletters CRUD
app.get('/api/newsletters', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const list = await Newsletter.aggregate([
        { $sort: { createdAt: -1 } },
        {
          $project: {
            _id: 1, id: 1, subject: 1, issueTitle: 1, sentDate: 1, previewText: 1, content: 1, sentToCount: 1, createdAt: 1,
            pdfUrl: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$pdfUrl', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/newsletters/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/pdf'] },
                { $ifNull: ['$pdfUrl', ''] }
              ]
            }
          }
        }
      ]);
      return res.json(list);
    }
  } catch(e) { console.error('[Newsletters GET]', e.message); }
  res.json(readData('newsletters.json'));
});

app.post('/api/newsletters', async (req, res) => {
  const { subject, issueTitle, previewText, content, pdfUrl } = req.body;
  if (!subject) return res.status(400).json({ ok: false, error: 'Subject is required.' });
  let subCount = 0;
  try {
    subCount = isMongoReady() ? await Subscriber.countDocuments() : readData('subscribers.json').length;
  } catch(e) {}
  const nlCount = isMongoReady() ? (await Newsletter.countDocuments().catch(() => 0)) : readData('newsletters.json').length;
  let cleanPdf = pdfUrl ? String(pdfUrl).trim() : '';
  if (cleanPdf.startsWith('//')) cleanPdf = cleanPdf.replace(/^\/+/, '/');
  const doc = { id: Date.now(), subject: String(subject).trim(), issueTitle: issueTitle || `Roshni Chronicle #${nlCount + 1}`, sentDate: new Date().toISOString().split('T')[0], previewText: previewText ? String(previewText).trim() : '', content: content ? String(content).trim() : '', pdfUrl: cleanPdf, sentToCount: subCount, createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Newsletter.create(doc);
      return res.status(201).json({ ok: true, data: saved.toObject() });
    }
  } catch(e) { console.error('[Newsletters POST]', e.message); }
  const list = readData('newsletters.json'); list.unshift(doc); writeData('newsletters.json', list);
  res.status(201).json({ ok: true, data: doc });
});

app.delete('/api/newsletters/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await Newsletter.findOne({ id }).lean();
      if (existing && existing.pdfUrl) await deleteStoredFileIfChunked(existing.pdfUrl);
      await Newsletter.deleteOne({ id });
    }
  } catch(e) { console.error('[Newsletters DELETE]', e.message); }
  let list = readData('newsletters.json');
  const existingLocal = list.find(n => n.id === id);
  if (existingLocal && existingLocal.pdfUrl) await deleteStoredFileIfChunked(existingLocal.pdfUrl);
  writeData('newsletters.json', list.filter(n => n.id !== id));
  res.json({ ok: true, message: 'Newsletter deleted.' });
});

// 9b. Audit Reports CRUD
app.get('/api/audit-reports', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      const list = await AuditReport.aggregate([
        { $sort: { fiscalYear: -1, createdAt: -1 } },
        {
          $project: {
            _id: 1, id: 1, title: 1, fiscalYear: 1, auditorName: 1, publishedDate: 1, summary: 1, fileSize: 1, createdAt: 1,
            pdfUrl: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$pdfUrl', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/audit-reports/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/pdf'] },
                { $ifNull: ['$pdfUrl', ''] }
              ]
            }
          }
        }
      ]);
      return res.json(list);
    }
  } catch(e) { console.error('[AuditReports GET]', e.message); }
  res.json(readData('audit_reports.json'));
});

app.post('/api/audit-reports', async (req, res) => {
  const { title, fiscalYear, auditorName, publishedDate, summary, pdfUrl, fileSize } = req.body;
  if (!title || !pdfUrl) return res.status(400).json({ ok: false, error: 'Title and PDF file URL are required.' });
  let cleanPdf = String(pdfUrl).trim();
  if (cleanPdf.startsWith('//')) cleanPdf = cleanPdf.replace(/^\/+/, '/');
  const doc = {
    id: Date.now(),
    title: String(title).trim(),
    fiscalYear: fiscalYear ? String(fiscalYear).trim() : 'FY ' + new Date().getFullYear(),
    auditorName: auditorName ? String(auditorName).trim() : 'Independent Chartered Accountants',
    publishedDate: publishedDate || new Date().toISOString().split('T')[0],
    summary: summary ? String(summary).trim() : '',
    pdfUrl: cleanPdf,
    fileSize: fileSize ? String(fileSize).trim() : 'PDF Document',
    createdAt: new Date()
  };
  try {
    if (isMongoReady()) {
      const saved = await AuditReport.create(doc);
      return res.status(201).json({ ok: true, data: saved.toObject() });
    }
  } catch(e) { console.error('[AuditReports POST]', e.message); }
  const list = readData('audit_reports.json'); list.unshift(doc); writeData('audit_reports.json', list);
  res.status(201).json({ ok: true, data: doc });
});

app.delete('/api/audit-reports/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await AuditReport.findOne({ id }).lean();
      if (existing && existing.pdfUrl) await deleteStoredFileIfChunked(existing.pdfUrl);
      await AuditReport.deleteOne({ id });
    }
  } catch(e) { console.error('[AuditReports DELETE]', e.message); }
  let list = readData('audit_reports.json');
  const existingLocal = list.find(a => a.id === id);
  if (existingLocal && existingLocal.pdfUrl) await deleteStoredFileIfChunked(existingLocal.pdfUrl);
  writeData('audit_reports.json', list.filter(a => a.id !== id));
  res.json({ ok: true, message: 'Audit report deleted.' });
});

app.get('/api/audit-reports/:id/pdf', async (req, res) => {
  const id = Number(req.params.id);
  let item = null;
  try {
    if (isMongoReady()) item = await AuditReport.findOne({ id }).lean();
  } catch(e) {}
  if (!item) {
    const list = readData('audit_reports.json');
    item = list.find(a => a.id === id);
  }
  if (!item || !item.pdfUrl) return res.status(404).send('PDF document not found');

  if (item.pdfUrl.startsWith('data:')) {
    const matches = item.pdfUrl.match(/^data:application\/pdf;base64,(.+)$/);
    const buf = matches ? Buffer.from(matches[1], 'base64') : Buffer.from(item.pdfUrl.split(',')[1] || '', 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${(item.title || 'audit_report').replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf"`);
    return res.send(buf);
  }
  res.redirect(item.pdfUrl);
});

app.get('/api/newsletters/:id/pdf', async (req, res) => {
  const id = Number(req.params.id);
  let item = null;
  try {
    if (isMongoReady()) item = await Newsletter.findOne({ id }).lean();
  } catch(e) {}
  if (!item) {
    const list = readData('newsletters.json');
    item = list.find(n => n.id === id);
  }
  if (!item || !item.pdfUrl) return res.status(404).send('PDF newsletter not found');

  if (item.pdfUrl.startsWith('data:')) {
    const matches = item.pdfUrl.match(/^data:application\/pdf;base64,(.+)$/);
    const buf = matches ? Buffer.from(matches[1], 'base64') : Buffer.from(item.pdfUrl.split(',')[1] || '', 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${(item.issueTitle || item.subject || 'newsletter').replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf"`);
    return res.send(buf);
  }
  res.redirect(item.pdfUrl);
});

// 9c. Hero Slides CRUD
const DEFAULT_HERO_SLIDES = [
  {
    id: 1,
    title: 'Roshni Village',
    tag: '🏡 Roshni Village • Bedian Road Lahore',
    quote: '"A peaceful family community where adults with special needs live in dignity, self-respect, and creative expression."',
    image: '/assets/images/village_community.jpg',
    badge1Val: '35+', badge1Lbl: 'Years of Service',
    badge2Val: '42', badge2Lbl: 'Residents in Care',
    badge3Val: '165', badge3Lbl: 'Pupils Enrolled',
    order: 0
  },
  {
    id: 2,
    title: 'Green Earth School',
    tag: '🏫 Green Earth Waldorf School • Free Education',
    quote: '"Nurturing head, heart, and hands with 100% free Waldorf-inspired schooling for rural children."',
    image: '/assets/images/green_earth_school.jpg',
    badge1Val: 'Free', badge1Lbl: 'Tuition & Uniforms',
    badge2Val: 'Daily', badge2Lbl: 'Organic Meals',
    badge3Val: 'KG - Grade 8', badge3Lbl: 'Holistic Curriculum',
    order: 1
  },
  {
    id: 3,
    title: 'Organic Bakery',
    tag: '🍞 Traditional Stone-Oven Bakery',
    quote: '"Baking pure sourdough loaves with local grains, giving special bakers true pride and livelihood."',
    image: '/assets/images/organic_bakery.jpg',
    badge1Val: '100%', badge1Lbl: 'Chemical-Free',
    badge2Val: '24h', badge2Lbl: 'Slow Ferment',
    badge3Val: 'Stone-Hearth', badge3Lbl: 'Wood-Fired',
    order: 2
  },
  {
    id: 4,
    title: 'Organic Farm',
    tag: '🌾 Biodynamic Farm & Dairy',
    quote: '"Working in rhythm with the soil, harvesting clean seasonal vegetables, wheat, and dairy."',
    image: '/assets/images/organic_farm.jpg',
    badge1Val: 'Bio-Dynamic', badge1Lbl: 'Eco-Agriculture',
    badge2Val: 'Natural', badge2Lbl: 'Dairy Herd',
    badge3Val: 'Zero', badge3Lbl: 'Pesticides',
    order: 3
  },
  {
    id: 5,
    title: 'Craft Studios',
    tag: '🧵 Textile Handloom & Woodcraft',
    quote: '"Preserving timeless artisanal traditions with handwoven cotton, shisham wood, and beeswax candles."',
    image: '/assets/images/crafts_workshop.jpg',
    badge1Val: 'Handloom', badge1Lbl: 'Pure Cotton',
    badge2Val: 'Carpentry', badge2Lbl: 'Solid Shisham',
    badge3Val: 'Beeswax', badge3Lbl: 'Natural Candles',
    order: 4
  }
];

app.get('/api/hero-slides', async (req, res) => {
  try {
    if (ensureMongoOr503(res)) return;
    if (isMongoReady()) {
      let slides = await HeroSlide.aggregate([
        { $sort: { order: 1, createdAt: 1 } },
        {
          $project: {
            _id: 1, id: 1, title: 1, tag: 1, quote: 1, video: 1, badge1Val: 1, badge1Lbl: 1,
            badge2Val: 1, badge2Lbl: 1, badge3Val: 1, badge3Lbl: 1, order: 1, createdAt: 1,
            image: {
              $cond: [
                { $eq: [{ $substrCP: [{ $ifNull: ['$image', ''] }, 0, 5] }, 'data:'] },
                { $concat: ['/api/media/hero-slides/', { $toString: { $toLong: { $ifNull: ['$id', 0] } } }, '/0?v=', { $toString: { $strLenCP: { $ifNull: ['$image', ''] } } }] },
                '$image'
              ]
            }
          }
        }
      ]);
      if (!slides || !slides.length) {
        await HeroSlide.insertMany(DEFAULT_HERO_SLIDES);
        slides = (await HeroSlide.find().sort({ order: 1, createdAt: 1 }).lean()).map(sanitizeHeroSlideDoc);
      }
      return res.json(slides);
    }
  } catch(e) { console.error('[HeroSlides GET]', e.message); }
  const list = readData('hero_slides.json', DEFAULT_HERO_SLIDES);
  res.json((list.length ? list : DEFAULT_HERO_SLIDES).map(sanitizeHeroSlideDoc));
});

app.post('/api/hero-slides', async (req, res) => {
  const { title, tag, quote, image, video, badge1Val, badge1Lbl, badge2Val, badge2Lbl, badge3Val, badge3Lbl, order } = req.body;
  if (!title || (!image && !video)) return res.status(400).json({ ok: false, error: 'Title and photo or video are required.' });
  const doc = {
    id: Date.now(),
    title: String(title).trim(),
    tag: tag ? String(tag).trim() : '',
    quote: quote ? String(quote).trim() : '',
    image: image ? String(image).trim() : '/assets/images/village_community.jpg',
    video: video ? String(video).trim() : '',
    badge1Val: badge1Val || '', badge1Lbl: badge1Lbl || '',
    badge2Val: badge2Val || '', badge2Lbl: badge2Lbl || '',
    badge3Val: badge3Val || '', badge3Lbl: badge3Lbl || '',
    order: Number(order) || 0,
    createdAt: new Date()
  };
  try {
    if (isMongoReady()) {
      const saved = await HeroSlide.create(doc);
      return res.status(201).json({ ok: true, data: sanitizeHeroSlideDoc(saved.toObject()) });
    }
  } catch(e) { console.error('[HeroSlide POST]', e.message); }
  const list = readData('hero_slides.json', DEFAULT_HERO_SLIDES);
  list.push(doc);
  writeData('hero_slides.json', list);
  res.status(201).json({ ok: true, data: sanitizeHeroSlideDoc(doc) });
});

app.put('/api/hero-slides/:id', async (req, res) => {
  const id = Number(req.params.id);
  const patch = { ...req.body };
  if (typeof patch.image === 'string' && patch.image.startsWith(`/api/media/hero-slides/${id}/`)) {
    delete patch.image;
  }
  try {
    if (isMongoReady()) {
      const updated = await HeroSlide.findOneAndUpdate({ id }, { $set: patch }, { new: true });
      if (updated) return res.json({ ok: true, data: sanitizeHeroSlideDoc(updated.toObject()) });
    }
  } catch(e) { console.error('[HeroSlide PUT]', e.message); }
  let list = readData('hero_slides.json', DEFAULT_HERO_SLIDES);
  list = list.map(s => s.id === id ? { ...s, ...patch } : s);
  writeData('hero_slides.json', list);
  res.json({ ok: true });
});

app.delete('/api/hero-slides/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) {
      const existing = await HeroSlide.findOne({ id }).lean();
      if (existing) await deleteStoredFileIfChunked([existing.image, existing.video]);
      await HeroSlide.deleteOne({ id });
    }
  } catch(e) { console.error('[HeroSlide DELETE]', e.message); }
  let list = readData('hero_slides.json', DEFAULT_HERO_SLIDES);
  const existingLocal = list.find(s => s.id === id);
  if (existingLocal) await deleteStoredFileIfChunked(existingLocal.image);
  writeData('hero_slides.json', list.filter(s => s.id !== id));
  res.json({ ok: true, message: 'Hero slide deleted.' });
});

// 10. Contact Inquiries
app.get('/api/contacts', async (req, res) => {
  try {
    if (isMongoReady()) return res.json(await Contact.find().sort({ createdAt: -1 }).lean());
  } catch(e) { console.error('[Contacts GET]', e.message); }
  res.json(readData('contacts.json'));
});

app.post('/api/contact', async (req, res) => {
  const { name, email, phone, subject, message } = req.body;
  if (!name || !email || !message) return res.status(400).json({ ok: false, error: 'Missing required fields.' });
  const doc = { id: Date.now(), name: String(name).trim(), email: String(email).trim(), phone: phone ? String(phone).trim() : 'N/A', subject: subject || 'General Inquiry', message: String(message).trim(), createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Contact.create(doc);
      return res.status(201).json({ ok: true, id: saved.id, message: 'Inquiry received!' });
    }
  } catch(e) { console.error('[Contact POST]', e.message); }
  const list = readData('contacts.json'); list.unshift(doc); writeData('contacts.json', list);
  res.status(201).json({ ok: true, id: doc.id, message: 'Inquiry received!' });
});

app.delete('/api/contacts/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) await Contact.deleteOne({ id });
  } catch(e) { console.error('[Contacts DELETE]', e.message); }
  let list = readData('contacts.json'); writeData('contacts.json', list.filter(c => c.id !== id));
  res.json({ ok: true, message: 'Contact deleted.' });
});

// 11. Volunteer Applications
app.get('/api/volunteers', async (req, res) => {
  try {
    if (isMongoReady()) return res.json(await Volunteer.find().sort({ createdAt: -1 }).lean());
  } catch(e) { console.error('[Volunteers GET]', e.message); }
  res.json(readData('volunteers.json'));
});

async function notifyVolunteerEmail(doc) {
  try {
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: `"Roshni Website" <${process.env.SMTP_USER}>`,
      to: 'pr@roshni.org.pk',
      replyTo: doc.email,
      subject: `New Volunteer Application: ${doc.name} (${doc.volunteerType})`,
      text: `Name: ${doc.name}\nAge: ${doc.age}\nEmail: ${doc.email}\nPhone: ${doc.phone}\nCity: ${doc.city}\nFormat: ${doc.volunteerType}\nInterest: ${doc.areaOfInterest}\n\nMotivation:\n${doc.motivation}`
    });
  } catch (err) {
    console.warn('[Volunteer Email]', err.message);
  }
}

app.post('/api/volunteer', async (req, res) => {
  const { name, age, email, phone, city, volunteerType, areaOfInterest, motivation } = req.body;
  if (!name || !email || !phone) return res.status(400).json({ ok: false, error: 'Missing required fields.' });
  const doc = { id: Date.now(), name: String(name).trim(), age: age || 'N/A', email: String(email).trim(), phone: String(phone).trim(), city: city || 'Lahore', volunteerType: volunteerType || 'General Volunteer', areaOfInterest: areaOfInterest || 'General Support', motivation: motivation ? String(motivation).trim() : '', createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Volunteer.create(doc);
      notifyVolunteerEmail(doc);
      return res.status(201).json({ ok: true, id: saved.id, message: 'Volunteer application submitted!' });
    }
  } catch(e) { console.error('[Volunteer POST]', e.message); }
  const list = readData('volunteers.json'); list.unshift(doc); writeData('volunteers.json', list);
  notifyVolunteerEmail(doc);
  res.status(201).json({ ok: true, id: doc.id, message: 'Volunteer application submitted!' });
});

app.delete('/api/volunteers/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) await Volunteer.deleteOne({ id });
  } catch(e) { console.error('[Volunteers DELETE]', e.message); }
  let list = readData('volunteers.json'); writeData('volunteers.json', list.filter(v => v.id !== id));
  res.json({ ok: true, message: 'Volunteer deleted.' });
});

// 12. Donations & Pledges
app.get('/api/donations', async (req, res) => {
  try {
    if (isMongoReady()) return res.json(await Donation.find().sort({ createdAt: -1 }).lean());
  } catch(e) { console.error('[Donations GET]', e.message); }
  res.json(readData('donations.json'));
});

app.post('/api/donate', async (req, res) => {
  const { name, email, phone, purpose, amount, paymentMethod } = req.body;
  if (!name || !email || !amount) return res.status(400).json({ ok: false, error: 'Missing required fields.' });
  const doc = { id: Date.now(), name: String(name).trim(), email: String(email).trim(), phone: phone ? String(phone).trim() : 'N/A', purpose: purpose || 'General Donation', amount: Number(amount) || amount, paymentMethod: paymentMethod || 'Direct Bank Transfer', createdAt: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Donation.create(doc);
      return res.status(201).json({ ok: true, id: saved.id, message: 'Donation recorded!' });
    }
  } catch(e) { console.error('[Donate POST]', e.message); }
  const list = readData('donations.json'); list.unshift(doc); writeData('donations.json', list);
  res.status(201).json({ ok: true, id: doc.id, message: 'Donation recorded!' });
});

app.delete('/api/donations/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) await Donation.deleteOne({ id });
  } catch(e) { console.error('[Donations DELETE]', e.message); }
  let list = readData('donations.json'); writeData('donations.json', list.filter(d => d.id !== id));
  res.json({ ok: true, message: 'Donation deleted.' });
});

// 13. Shop Orders
app.get('/api/orders', async (req, res) => {
  try {
    if (isMongoReady()) return res.json(await Order.find().sort({ orderDate: -1 }).lean());
  } catch(e) { console.error('[Orders GET]', e.message); }
  res.json(readData('orders.json'));
});

app.post('/api/shop/order', async (req, res) => {
  const { customerName, customerPhone, deliveryAddress, items, total } = req.body;
  if (!customerName || !customerPhone || !deliveryAddress || !items || !items.length)
    return res.status(400).json({ ok: false, error: 'Customer details, delivery address, and items are required.' });
  const doc = { id: Date.now(), customerName: String(customerName).trim(), customerPhone: String(customerPhone).trim(), deliveryAddress: String(deliveryAddress).trim(), items, total: total || 0, status: 'Pending Dispatch', orderDate: new Date() };
  try {
    if (isMongoReady()) {
      const saved = await Order.create(doc);
      return res.status(201).json({ ok: true, id: saved.id, message: 'Order placed!' });
    }
  } catch(e) { console.error('[Orders POST]', e.message); }
  const list = readData('orders.json'); list.unshift(doc); writeData('orders.json', list);
  res.status(201).json({ ok: true, id: doc.id, message: 'Order placed!' });
});

app.put('/api/orders/:id/status', async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body;
  try {
    if (isMongoReady()) {
      const doc = await Order.findOneAndUpdate({ id }, { $set: { status } }, { new: true });
      return res.json({ ok: true, data: doc });
    }
  } catch(e) { console.error('[Orders PUT]', e.message); }
  const orders = readData('orders.json');
  const order = orders.find(o => o.id === id);
  if (!order) return res.status(404).json({ ok: false, error: 'Order not found.' });
  order.status = status || order.status; writeData('orders.json', orders);
  res.json({ ok: true, data: order });
});

app.delete('/api/orders/:id', async (req, res) => {
  const id = Number(req.params.id);
  try {
    if (isMongoReady()) await Order.deleteOne({ id });
  } catch(e) { console.error('[Orders DELETE]', e.message); }
  let list = readData('orders.json'); writeData('orders.json', list.filter(o => o.id !== id));
  res.json({ ok: true, message: 'Order deleted.' });
});

// 14. Newsletter Subscribers
app.get('/api/subscribers', async (req, res) => {
  try {
    if (isMongoReady()) return res.json(await Subscriber.find().sort({ subscribedAt: -1 }).lean());
  } catch(e) { console.error('[Subscribers GET]', e.message); }
  res.json(readData('subscribers.json'));
});

app.post('/api/newsletter', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) return res.status(400).json({ ok: false, error: 'Valid email required.' });
  const normalized = email.toLowerCase().trim();
  try {
    if (isMongoReady()) {
      const existing = await Subscriber.findOne({ email: normalized });
      if (!existing) await Subscriber.create({ id: Date.now(), email: normalized, subscribedAt: new Date() });
      return res.status(200).json({ ok: true, message: 'Subscribed successfully!' });
    }
  } catch(e) { console.error('[Subscribe POST]', e.message); }
  const subscribers = readData('subscribers.json');
  if (!subscribers.some(s => s.email.toLowerCase() === normalized)) {
    subscribers.unshift({ id: Date.now(), email: normalized, subscribedAt: new Date().toISOString() });
    writeData('subscribers.json', subscribers);
  }
  res.status(200).json({ ok: true, message: 'Subscribed successfully!' });
});

// ── FULL ADMIN MANAGEMENT DASHBOARD ─────────────────────────────────────────
const crypto = require('crypto');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'RoshniAdmin@2026';
const ADMIN_COOKIE_TOKEN = crypto.createHmac('sha256', ADMIN_PASSWORD + '_roshni_secret').update('roshni-admin').digest('hex');

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (rc) {
    rc.split(';').forEach(cookie => {
      const parts = cookie.split('=');
      list[parts.shift().trim()] = decodeURIComponent(parts.join('='));
    });
  }
  return list;
}

function isAdminAuthenticated(req) {
  const cookies = parseCookies(req);
  return cookies.roshni_admin_auth === ADMIN_COOKIE_TOKEN;
}

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (password === ADMIN_PASSWORD) {
    res.setHeader('Set-Cookie', `roshni_admin_auth=${ADMIN_COOKIE_TOKEN}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`);
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: 'Incorrect password.' });
});

app.get('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'roshni_admin_auth=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.redirect('/admin');
});

app.get('/admin', (req, res) => {
  if (!isAdminAuthenticated(req)) {
    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Admin Login | Roshni Association</title>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800&display=swap" rel="stylesheet">
  <style>
    body { margin:0; font-family:'Plus Jakarta Sans',sans-serif; background:linear-gradient(135deg,#0F172A 0%,#1E3A8A 100%); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:1rem; }
    .login-card { background:#fff; border-radius:1.25rem; padding:2.5rem 2rem; width:100%; max-width:380px; box-shadow:0 20px 50px rgba(0,0,0,0.3); text-align:center; }
    .login-card h1 { margin:0 0 0.4rem; font-size:1.5rem; color:#1E3A8A; font-weight:800; }
    .login-card p { margin:0 0 1.5rem; color:#64748B; font-size:0.88rem; }
    .login-card input { width:100%; box-sizing:border-box; padding:0.8rem 1rem; border:1px solid #CBD5E1; border-radius:0.75rem; font-size:0.95rem; margin-bottom:1rem; outline:none; }
    .login-card input:focus { border-color:#2563EB; box-shadow:0 0 0 3px rgba(37,99,235,0.15); }
    .login-card button { width:100%; padding:0.85rem; border:none; border-radius:0.75rem; background:linear-gradient(135deg,#1E40AF,#3B82F6); color:#fff; font-weight:700; font-size:0.95rem; cursor:pointer; }
    .login-card button:hover { opacity:0.95; }
    .err { color:#DC2626; font-size:0.82rem; font-weight:600; margin-top:0.75rem; min-height:1.2em; }
  </style>
</head>
<body>
  <div class="login-card">
    <h1>Roshni Admin Panel</h1>
    <p>Enter the administrator password to continue.</p>
    <form onsubmit="handleLogin(event)">
      <input type="password" id="adminPwd" placeholder="Admin Password" required autofocus>
      <button type="submit">Sign In</button>
    </form>
    <div class="err" id="loginErr"></div>
  </div>
  <script>
    async function handleLogin(e) {
      e.preventDefault();
      const errEl = document.getElementById('loginErr');
      errEl.textContent = '';
      try {
        const res = await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: document.getElementById('adminPwd').value })
        });
        const data = await res.json();
        if (res.ok && data.ok) { window.location.reload(); }
        else { errEl.textContent = data.error || 'Invalid password'; }
      } catch (err) { errEl.textContent = 'Network error. Please try again.'; }
    }
  </script>
</body>
</html>`);
  }
  const html = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Admin Portal | Roshni Association Lahore</title>
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">
    <link rel="stylesheet" href="/assets/css/shared.css">
    <style>
      body { background-color: #F8FAFC; }
      .admin-top-bar {
        background: linear-gradient(135deg, #1E40AF 0%, #3B82F6 50%, #F97316 100%);
        color: #fff; padding: 2rem 1.5rem; box-shadow: 0 4px 20px rgba(30,64,175,0.2);
      }
      .admin-nav { display: flex; gap: 0.5rem; flex-wrap: wrap; margin: 1.5rem 0; }
      .admin-tab {
        padding: 0.65rem 1.25rem; border-radius: 9999px; font-size: 0.82rem; font-weight: 700;
        border: 1px solid #CBD5E1; background: #fff; color: #475569; cursor: pointer;
        transition: all 0.2s; display: inline-flex; align-items: center; gap: 0.5rem;
      }
      .admin-tab:hover, .admin-tab.active {
        background: linear-gradient(135deg, #1E40AF, #F97316); color: #fff; border-color: transparent;
        box-shadow: 0 4px 12px rgba(30,64,175,0.25);
      }
      .admin-card {
        background: #fff; border-radius: 1.25rem; border: 1px solid #E2E8F0;
        padding: 2rem; box-shadow: 0 2px 10px rgba(0,0,0,0.03); margin-bottom: 2rem;
      }
      .admin-stat-box {
        background: #fff; border-radius: 1rem; padding: 1.25rem 1.5rem; border: 1px solid #E2E8F0;
      }
      .admin-stat-num { font-size: 2rem; font-weight: 800; color: #1E40AF; line-height: 1.1; margin-top: 0.35rem; }
      .data-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
      .data-table th {
        background: #F8FAFC; color: #1E3A8A; text-align: left; padding: 0.85rem 1rem;
        font-weight: 700; border-bottom: 2px solid #E2E8F0;
      }
      .data-table td { padding: 0.85rem 1rem; border-bottom: 1px solid #E2E8F0; color: #334155; }
      .data-table tr:hover { background: #F8FAFC; }
      .btn-del {
        background: #FEE2E2; color: #DC2626; border: 1px solid #FECACA;
        padding: 0.35rem 0.75rem; border-radius: 6px; font-size: 0.75rem; font-weight: 700;
        cursor: pointer; transition: background 0.2s;
      }
      .btn-del:hover { background: #DC2626; color: #fff; }
      .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem; margin-bottom: 1rem; }
      .img-preview-thumb { width: 50px; height: 50px; border-radius: 8px; object-fit: cover; }
      .upload-slot-card {
        background: #F8FAFC; border: 2px dashed #CBD5E1; border-radius: 1rem; padding: 1.5rem;
        text-align: center; transition: border-color 0.2s;
      }
      .upload-slot-card:hover { border-color: #3B82F6; background: #EFF6FF; }
    </style>
  </head>
  <body>
    <!-- Top Bar -->
    <div class="admin-top-bar">
      <div class="container" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:1.5rem;">
        <div style="display:flex;align-items:center;gap:1rem;">
          <img id="adminHeaderLogo" src="/assets/images/roshni_logo.jpg" alt="Roshni Monogram" style="width:55px;height:55px;border-radius:50%;background:#fff;padding:3px;box-shadow:0 4px 10px rgba(0,0,0,0.15);object-fit:cover;">
          <div>
            <div style="font-size:0.75rem;text-transform:uppercase;letter-spacing:0.12em;opacity:0.85;">Administration &amp; Real Data Management</div>
            <h1 class="serif-heading" style="font-size:1.9rem;margin:0.2rem 0;">Roshni Association Admin Portal</h1>
            <p style="font-size:0.85rem;opacity:0.9;margin:0;">Milestones &bull; Multi-Picture News &amp; Products &bull; Real Figures &bull; Media Uploader</p>
          </div>
        </div>
        <div style="display:flex;gap:0.75rem;">
          <a href="/" target="_blank" style="background:#fff;color:#1E40AF;padding:0.65rem 1.4rem;border-radius:9999px;font-weight:700;font-size:0.82rem;text-decoration:none;display:inline-flex;align-items:center;gap:6px;box-shadow:0 4px 12px rgba(0,0,0,0.1);">
            <i class="fas fa-globe"></i> Open Website
          </a>
          <button onclick="loadAllData()" style="background:rgba(255,255,255,0.2);color:#fff;border:1px solid rgba(255,255,255,0.4);padding:0.65rem 1.2rem;border-radius:9999px;font-weight:700;font-size:0.82rem;cursor:pointer;">
            <i class="fas fa-sync-alt"></i> Refresh
          </button>
          <a href="/api/admin/logout" style="background:#EF4444;color:#fff;padding:0.65rem 1.25rem;border-radius:9999px;font-weight:700;font-size:0.82rem;text-decoration:none;display:inline-flex;align-items:center;gap:6px;box-shadow:0 4px 12px rgba(239,68,68,0.25);">
            <i class="fas fa-sign-out-alt"></i> Logout
          </a>
        </div>
      </div>
    </div>

    <div class="container" style="padding-top:1.5rem;">
      <!-- Real-Time Metrics Overview -->
      <div class="grid-4" style="margin-bottom:2rem;">
        <div class="admin-stat-box">
          <div style="font-size:0.75rem;font-weight:700;color:#64748B;text-transform:uppercase;">Special Adult Residents</div>
          <div class="admin-stat-num" id="statResidentsCount">0</div>
          <div style="font-size:0.72rem;color:#94A3B8;margin-top:2px;">Real-Time Community Living</div>
        </div>
        <div class="admin-stat-box">
          <div style="font-size:0.75rem;font-weight:700;color:#64748B;text-transform:uppercase;">Enrolled Students</div>
          <div class="admin-stat-num" id="statStudentsCount" style="color:#EA580C;">0</div>
          <div style="font-size:0.72rem;color:#94A3B8;margin-top:2px;">Green Earth Waldorf School</div>
        </div>
        <div class="admin-stat-box">
          <div style="font-size:0.75rem;font-weight:700;color:#64748B;text-transform:uppercase;">Active Volunteers</div>
          <div class="admin-stat-num" id="statVolunteersCount" style="color:#16A34A;">0</div>
          <div style="font-size:0.72rem;color:#94A3B8;margin-top:2px;">Registered in System</div>
        </div>
        <div class="admin-stat-box">
          <div style="font-size:0.75rem;font-weight:700;color:#64748B;text-transform:uppercase;">Total Donations Recorded</div>
          <div class="admin-stat-num" id="statDonationsAmount" style="color:#7C3AED;">PKR 0</div>
          <div style="font-size:0.72rem;color:#94A3B8;margin-top:2px;" id="statDonationsCount">0 Pledges</div>
        </div>
      </div>

      <!-- Navigation Tabs -->
      <div class="admin-nav">
        <button class="admin-tab active" onclick="switchTab('milestones', this)"><i class="fas fa-flag-checkered"></i> 🏆 Milestones &amp; History</button>
        <button class="admin-tab" onclick="switchTab('team', this)"><i class="fas fa-users-cog"></i> 👥 Board, Staff &amp; Living</button>
        <button class="admin-tab" onclick="switchTab('upload', this)"><i class="fas fa-camera"></i> 📸 Upload Monogram &amp; Pictures</button>
        <button class="admin-tab" onclick="switchTab('figures', this)"><i class="fas fa-chart-line"></i> 📊 Real-Time Figures</button>
        <button class="admin-tab" onclick="switchTab('slider', this)"><i class="fas fa-images"></i> 🖼️ Home Slider Pics &amp; Text</button>
        <button class="admin-tab" onclick="switchTab('news', this)"><i class="fas fa-newspaper"></i> News (Multi-Photo)</button>
        <button class="admin-tab" onclick="switchTab('products', this)"><i class="fas fa-shopping-bag"></i> Products (Multi-Photo)</button>
        <button class="admin-tab" onclick="switchTab('events', this)"><i class="fas fa-calendar-alt"></i> Events &amp; Festivals</button>
        <button class="admin-tab" onclick="switchTab('newsletter', this)"><i class="fas fa-paper-plane"></i> Newsletter</button>
        <button class="admin-tab" onclick="switchTab('audit', this)"><i class="fas fa-file-invoice-dollar"></i> 📑 Audit Reports (<span id="tabAuditCount">0</span>)</button>
        <button class="admin-tab" onclick="switchTab('orders', this)"><i class="fas fa-box"></i> Orders (<span id="tabOrderCount">0</span>)</button>
        <button class="admin-tab" onclick="switchTab('volunteers', this)"><i class="fas fa-hands-helping"></i> Volunteers (<span id="tabVolCount">0</span>)</button>
        <button class="admin-tab" onclick="switchTab('donations', this)"><i class="fas fa-heart"></i> Donations (<span id="tabDonCount">0</span>)</button>
        <button class="admin-tab" onclick="switchTab('contacts', this)"><i class="fas fa-envelope"></i> Inquiries (<span id="tabContactCount">0</span>)</button>
      </div>

      <!-- TAB 1: MILESTONES & HISTORY (REAL DATA) -->
      <div id="view-milestones" class="admin-card">
        <div style="margin-bottom:1.5rem;">
          <span class="tag-gradient" style="margin-bottom:0.5rem;">Authentic Timeline</span>
          <h2 class="serif-heading" style="font-size:1.5rem;color:#1E3A8A;margin:0.25rem 0;">Manage Real Milestones &amp; History</h2>
          <p style="color:#64748B;font-size:0.88rem;margin:0;">Add, update, or remove real historical milestones. These immediately display on the About Us page timeline.</p>
        </div>

        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-plus-circle" style="color:#F97316;"></i> Add New Milestone</h3>
          <form id="formAddMilestone" onsubmit="handleAddMilestone(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Year / Date *</label>
                <input type="text" name="year" required placeholder="e.g. 1991 or 2006" class="form-control">
              </div>
              <div class="form-group" style="margin:0;grid-column:span 2;">
                <label>Milestone Title *</label>
                <input type="text" name="title" required placeholder="e.g. Foundation of Roshni Village on Bedian Road" class="form-control">
              </div>
            </div>
            <div class="form-group">
              <label>Milestone Description *</label>
              <textarea name="description" rows="2" required placeholder="Describe the historical achievement, land acquisition, or program launch..." class="form-control"></textarea>
            </div>
            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-save" style="margin-right:6px;"></i> Add Milestone to Timeline
            </button>
          </form>
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Year</th><th>Title</th><th>Description</th><th>Action</th></tr>
            </thead>
            <tbody id="milestonesTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 1b: BOARD, STAFF & COMMUNITY LIVING PROFILES -->
      <div id="view-team" class="admin-card" style="display:none;">
        <div style="margin-bottom:1.5rem;">
          <span class="tag-gradient" style="margin-bottom:0.5rem;">Leadership &amp; Community Care</span>
          <h2 class="serif-heading" style="font-size:1.5rem;color:#1E3A8A;margin:0.25rem 0;">Board, Staff &amp; Community Living Profiles</h2>
          <p style="color:#64748B;font-size:0.88rem;margin:0;">Add authentic profiles of Board members, workshop master staff, and residential house parents living with special friends. Displays dynamically on the About Us page.</p>
        </div>

        <!-- Add / Edit Profile Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 id="teamFormHeading" style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-user-plus" style="color:#F97316;"></i> Add Person Profile</h3>
          <form id="formAddTeam" onsubmit="handleAddTeam(event)">
            <input type="hidden" id="teamEditId" value="">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Full Name *</label>
                <input type="text" id="teamNameInput" name="name" required placeholder="e.g. Dr. Shahida Perveen" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Designation / Role *</label>
                <input type="text" id="teamRoleInput" name="role" required placeholder="e.g. General Secretary / House Mother" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Category *</label>
                <select id="teamCategoryInput" name="category" class="form-control">
                  <option value="board">🏛️ Board of Trustees / Governance</option>
                  <option value="living">🏡 Community Living / House Parents</option>
                  <option value="staff">🛠️ Master Craftspeople &amp; Teachers / Staff</option>
                </select>
              </div>
            </div>

            <div class="form-grid" style="margin-top:1rem;">
              <div class="form-group" style="margin:0;">
                <label>Profile Picture (Upload from Device or Paste URL)</label>
                <div style="display:flex;gap:0.75rem;align-items:center;margin-bottom:0.5rem;flex-wrap:wrap;">
                  <input type="file" id="file-team-photo" accept="image/*" style="display:none;" onchange="handleTeamPhotoUpload(this)">
                  <button type="button" onclick="document.getElementById('file-team-photo').click()" class="btn-gradient" style="padding:0.5rem 1.15rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
                    <i class="fas fa-camera" style="margin-right:4px;"></i> Upload Profile Picture
                  </button>
                  <div id="teamPhotoPreview" style="display:inline-flex;align-items:center;"></div>
                  <span id="teamPhotoStatus" style="font-size:0.75rem;color:#1E40AF;font-weight:600;"></span>
                </div>
                <input type="text" id="teamImageInput" name="image" placeholder="/assets/images/roshni_logo.jpg or upload photo above" class="form-control">
              </div>

              <div class="form-group" style="margin:0;">
                <label>Detailed Profile PDF (Optional - Opens on "View More")</label>
                <div style="display:flex;gap:0.5rem;align-items:center;margin-bottom:0.5rem;flex-wrap:wrap;">
                  <input type="file" id="file-team-pdf" accept=".pdf,application/pdf" style="display:none;" onchange="handleTeamPdfUpload(this)">
                  <button type="button" onclick="document.getElementById('file-team-pdf').click()" style="background:#EF4444;color:#fff;border:none;padding:0.5rem 1.15rem;border-radius:9999px;font-weight:700;font-size:0.8rem;cursor:pointer;display:inline-flex;align-items:center;gap:6px;">
                    <i class="fas fa-file-pdf"></i> Upload PDF File
                  </button>
                  <button type="button" id="btnClearTeamPdf" onclick="clearTeamPdf()" style="display:none;background:#E2E8F0;color:#334155;border:none;padding:0.45rem 0.9rem;border-radius:9999px;font-weight:600;font-size:0.75rem;cursor:pointer;">
                    Clear PDF
                  </button>
                  <span id="teamPdfStatus" style="font-size:0.75rem;color:#16A34A;font-weight:600;"></span>
                </div>
                <input type="text" id="teamPdfInput" name="pdfUrl" placeholder="Upload PDF above or paste PDF URL" class="form-control">
              </div>
            </div>

            <div class="form-group" style="margin-top:1rem;">
              <label>Brief Summary *</label>
              <textarea id="teamBioInput" name="bio" rows="2" required placeholder="Brief introduction shown on the About Us card (full details go in the uploaded PDF)..." class="form-control"></textarea>
            </div>
            <div style="display:flex;gap:0.75rem;align-items:center;flex-wrap:wrap;">
              <button type="submit" id="btnSaveTeam" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
                <i class="fas fa-save" style="margin-right:6px;"></i> Save Profile
              </button>
              <button type="button" id="btnCancelTeamEdit" onclick="resetTeamForm()" style="display:none;background:#E2E8F0;color:#334155;border:none;padding:0.75rem 1.4rem;border-radius:0.75rem;font-weight:700;cursor:pointer;">
                Cancel Edit
              </button>
            </div>
          </form>
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Photo</th><th>Name</th><th>Designation</th><th>Category</th><th>Brief</th><th>PDF Profile</th><th>Action</th></tr>
            </thead>
            <tbody id="teamTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 2: UPLOAD OWN MONOGRAM & REAL PICTURES -->
      <div id="view-upload" class="admin-card" style="display:none;">
        <div style="margin-bottom:1.5rem;">
          <span class="tag-gradient" style="margin-bottom:0.5rem;">Custom Media Upload</span>
          <h2 class="serif-heading" style="font-size:1.5rem;color:#1E3A8A;margin:0.25rem 0;">Upload Your Own Monogram &amp; Real Photographs</h2>
          <p style="color:#64748B;font-size:0.88rem;margin:0;">Select your actual files from your computer. Once uploaded, they will immediately replace the images across all website pages in real time.</p>
        </div>

        <div class="grid-3" style="gap:1.5rem;">
          <!-- Slot 1: Monogram / Logo -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-certificate" style="color:#F97316;"></i> Official Roshni Monogram</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Your organization's official logo / emblem file (PNG, JPG, or SVG).</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-monogram" src="/assets/images/roshni_logo.jpg" style="width:90px;height:90px;border-radius:50%;object-fit:cover;border:3px solid #BFDBFE;margin:0 auto;display:block;">
            </div>
            <input type="file" id="file-monogram" accept="image/*" style="display:none;" onchange="handleFileSelected('monogram', this)">
            <button onclick="document.getElementById('file-monogram').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Our Monogram
            </button>
          </div>

          <!-- Slot 2: Roshni Village -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-home" style="color:#1E40AF;"></i> Roshni Village Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Actual picture of Roshni Village residential houses or grounds.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-village" src="/assets/images/village_community.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-village" accept="image/*" style="display:none;" onchange="handleFileSelected('village', this)">
            <button onclick="document.getElementById('file-village').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Village Photo
            </button>
          </div>

          <!-- Slot 3: Green Earth School -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-graduation-cap" style="color:#16A34A;"></i> Green Earth School Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Actual picture of children, teachers, or classrooms.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-school" src="/assets/images/green_earth_school.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-school" accept="image/*" style="display:none;" onchange="handleFileSelected('school', this)">
            <button onclick="document.getElementById('file-school').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload School Photo
            </button>
          </div>

          <!-- Slot 4: Bakery -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-bread-slice" style="color:#D97706;"></i> Bakery Workshop Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Actual picture of our sourdough bread, bakers, or oven.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-bakery" src="/assets/images/organic_bakery.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-bakery" accept="image/*" style="display:none;" onchange="handleFileSelected('bakery', this)">
            <button onclick="document.getElementById('file-bakery').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Bakery Photo
            </button>
          </div>

          <!-- Slot 5: Organic Farm -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-seedling" style="color:#059669;"></i> Biodynamic Farm Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Actual picture of our crops, cows, vegetables, or fields.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-farm" src="/assets/images/organic_farm.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-farm" accept="image/*" style="display:none;" onchange="handleFileSelected('farm', this)">
            <button onclick="document.getElementById('file-farm').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Farm Photo
            </button>
          </div>

          <!-- Slot 6: Textile Workshop -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-tshirt" style="color:#1E40AF;"></i> Textile &amp; Handloom Workshop</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Photo for the Textile &amp; Handloom Workshop.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-textile" src="/assets/images/crafts_workshop.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-textile" accept="image/*" style="display:none;" onchange="handleFileSelected('textile', this)">
            <button onclick="document.getElementById('file-textile').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Textile Photo
            </button>
          </div>

          <!-- Slot 6b: Carpentry & Wood Workshop -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-hammer" style="color:#B45309;"></i> Carpentry &amp; Wood Workshop</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Photo for the Carpentry &amp; Wood Workshop.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-woodwork" src="/assets/images/crafts_workshop.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-woodwork" accept="image/*" style="display:none;" onchange="handleFileSelected('woodwork', this)">
            <button onclick="document.getElementById('file-woodwork').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Woodwork Photo
            </button>
          </div>

          <!-- Slot 6c: Art & Candle Workshop -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-palette" style="color:#9333EA;"></i> Art &amp; Candle Workshop</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Photo for the Art &amp; Candle Workshop.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-art" src="/assets/images/crafts_workshop.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-art" accept="image/*" style="display:none;" onchange="handleFileSelected('art', this)">
            <button onclick="document.getElementById('file-art').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Art Photo
            </button>
          </div>

          <!-- Slot 7: About Page -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-info-circle" style="color:#2563EB;"></i> About Page Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Main community photo shown on the About Us page.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-about" src="/assets/images/village_community.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-about" accept="image/*" style="display:none;" onchange="handleFileSelected('about', this)">
            <button onclick="document.getElementById('file-about').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload About Photo
            </button>
          </div>

          <!-- Slot 8: Volunteer Page -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-hands-helping" style="color:#EA580C;"></i> Volunteer Page Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Featured photo shown on the Volunteer With Us page.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-volunteer" src="/assets/images/crafts_workshop.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-volunteer" accept="image/*" style="display:none;" onchange="handleFileSelected('volunteer', this)">
            <button onclick="document.getElementById('file-volunteer').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload Volunteer Photo
            </button>
          </div>

          <!-- Slot 9: CBR Program -->
          <div class="upload-slot-card">
            <h4 style="font-weight:700;color:#1E3A8A;margin-bottom:0.5rem;"><i class="fas fa-heartbeat" style="color:#0D9488;"></i> CBR Program Photo</h4>
            <p style="font-size:0.75rem;color:#64748B;margin-bottom:1rem;">Community Based Rehabilitation (CBR) outreach photo.</p>
            <div style="margin-bottom:1rem;">
              <img id="preview-cbr" src="/assets/images/village_community.jpg" style="width:100%;height:110px;border-radius:8px;object-fit:cover;border:1px solid #E2E8F0;display:block;">
            </div>
            <input type="file" id="file-cbr" accept="image/*" style="display:none;" onchange="handleFileSelected('cbr', this)">
            <button onclick="document.getElementById('file-cbr').click()" class="btn-gradient" style="padding:0.55rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
              <i class="fas fa-upload"></i> Upload CBR Photo
            </button>
          </div>
        </div>

        <!-- Universal Multi-Image File Uploader Tool for Non-Technical Staff -->
        <div style="margin-top:2.5rem;background:#EFF6FF;border:2px dashed #93C5FD;border-radius:1rem;padding:2rem;">
          <div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.75rem;">
            <div style="font-size:1.8rem;color:#1E40AF;"><i class="fas fa-cloud-upload-alt"></i></div>
            <div>
              <h3 style="font-size:1.2rem;font-weight:700;color:#1E3A8A;margin:0;">Instant Picture Uploader (For Any Page or Device)</h3>
              <p style="font-size:0.82rem;color:#64748B;margin:0;">Select photos directly from your computer or phone. They will be saved to your website library instantly.</p>
            </div>
          </div>
          <div style="margin-top:1.25rem;display:flex;gap:1rem;align-items:center;flex-wrap:wrap;">
            <input type="file" id="file-universal" accept="image/*" multiple style="display:none;" onchange="handleUniversalFileUpload(this)">
            <button onclick="document.getElementById('file-universal').click()" class="btn-gradient" style="padding:0.75rem 1.8rem;border-radius:9999px;font-size:0.88rem;font-weight:700;">
              <i class="fas fa-folder-open" style="margin-right:6px;"></i> Choose Pictures From Computer / Phone
            </button>
            <span id="universalUploadStatus" style="font-size:0.85rem;color:#1E40AF;font-weight:600;"></span>
          </div>
          <div id="universalUploadPreviews" style="display:flex;gap:0.75rem;flex-wrap:wrap;margin-top:1.25rem;"></div>
        </div>
      </div>

      <!-- TAB 3: REAL-TIME FIGURES & SETTINGS -->
      <div id="view-figures" class="admin-card" style="display:none;">
        <div style="margin-bottom:1.5rem;">
          <span class="tag-gradient" style="margin-bottom:0.5rem;">Real-Time Data Engine</span>
          <h2 class="serif-heading" style="font-size:1.5rem;color:#1E3A8A;margin:0.25rem 0;">Edit Verified Organizational Figures</h2>
          <p style="color:#64748B;font-size:0.88rem;margin:0;">These numbers are served live to the home page, project pages, and impact counters via the real-time API. No dummy numbers!</p>
        </div>

        <form id="formSettings" onsubmit="handleSaveSettings(event)" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:2rem;">
          <div class="form-grid">
            <div class="form-group">
              <label>Founded Year *</label>
              <input type="number" id="settingFoundedYear" name="foundedYear" required class="form-control" placeholder="1991">
            </div>
            <div class="form-group">
              <label>Special Adults in Residential Care *</label>
              <input type="number" id="settingSpecialResidents" name="specialResidentsCount" required class="form-control" placeholder="42">
            </div>
            <div class="form-group">
              <label>Students Enrolled (Green Earth School) *</label>
              <input type="number" id="settingStudentsEnrolled" name="studentsEnrolledCount" required class="form-control" placeholder="165">
            </div>
            <div class="form-group">
              <label>Therapeutic Workshops Operating *</label>
              <input type="number" id="settingWorkshopsCount" name="activeWorkshopsCount" required class="form-control" placeholder="5">
            </div>
            <div class="form-group">
              <label>Residential Family Houses *</label>
              <input type="number" id="settingHousesCount" name="residentialHousesCount" required class="form-control" placeholder="4">
            </div>
          </div>

          <div class="form-grid">
            <div class="form-group">
              <label>Official Phone Number</label>
              <input type="text" id="settingPhone" name="phone" class="form-control">
            </div>
            <div class="form-group">
              <label>Official WhatsApp Number</label>
              <input type="text" id="settingWhatsApp" name="whatsapp" class="form-control">
            </div>
            <div class="form-group">
              <label>Official Email</label>
              <input type="email" id="settingEmail" name="email" class="form-control">
            </div>
          </div>

          <button type="submit" class="btn-submit" style="width:auto;padding:0.8rem 2.5rem;">
            <i class="fas fa-save" style="margin-right:6px;"></i> Save Real-Time Figures
          </button>
        </form>
      </div>

      <!-- TAB: HOME PAGE SLIDER PICTURES & TEXT -->
      <div id="view-slider" class="admin-card" style="display:none;">
        <div style="margin-bottom:1.5rem;">
          <span class="tag-gradient" style="margin-bottom:0.5rem;">Hero Section Customization</span>
          <h2 class="serif-heading" style="font-size:1.5rem;color:#1E3A8A;margin:0.25rem 0;">Homepage Slider Pictures &amp; Text</h2>
          <p style="color:#64748B;font-size:0.88rem;margin:0;">Control the pictures, titles, badges, and quotes displayed on the large homepage top slider. Upload photos and customize your messaging directly.</p>
        </div>

        <!-- Add New Slide Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-plus-circle" style="color:#F97316;"></i> Add / Update Slide</h3>
          <form id="formAddHeroSlide" onsubmit="handleAddHeroSlide(event)">
            <input type="hidden" name="slideId" id="slideEditId" value="">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Slide Title *</label>
                <input type="text" name="title" id="slideTitleInput" required placeholder="e.g. Roshni Village" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Top Tag / Pill</label>
                <input type="text" name="tag" id="slideTagInput" placeholder="e.g. 🏡 Roshni Village • Bedian Road Lahore" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Order (0, 1, 2...)</label>
                <input type="number" name="order" id="slideOrderInput" value="0" class="form-control">
              </div>
            </div>

            <div class="form-group" style="margin-top:1rem;">
              <label>Quote / Subtitle Text *</label>
              <textarea name="quote" id="slideQuoteInput" rows="2" required placeholder="e.g. A peaceful family community where adults with special needs live in dignity..." class="form-control"></textarea>
            </div>

            <div class="form-group" style="margin-top:1rem;">
              <label>Slide Photo *</label>
              <div style="display:flex;gap:0.75rem;align-items:center;flex-wrap:wrap;margin-bottom:0.5rem;">
                <input type="file" id="slidePhotoFile" accept="image/*" style="display:none;" onchange="handleSlidePhotoUpload(this)">
                <button type="button" onclick="document.getElementById('slidePhotoFile').click()" class="btn-gradient" style="padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
                  <i class="fas fa-camera" style="margin-right:4px;"></i> Choose Photo from Computer / Phone
                </button>
                <span id="slideUploadStatus" style="font-size:0.75rem;color:#1E40AF;font-weight:600;"></span>
              </div>
              <input type="text" name="image" id="slideImageInput" placeholder="/assets/images/village_community.jpg or upload above" class="form-control">
              <div id="slidePhotoPreview" style="margin-top:0.5rem;"></div>
            </div>

            <div class="form-group" style="margin-top:1rem;">
              <label>Slide Video (Optional - MP4 / WebM)</label>
              <div style="display:flex;gap:0.75rem;align-items:center;flex-wrap:wrap;margin-bottom:0.5rem;">
                <input type="file" id="slideVideoFile" accept="video/*" style="display:none;" onchange="handleSlideVideoUpload(this)">
                <button type="button" onclick="document.getElementById('slideVideoFile').click()" style="background:#7C3AED;color:#fff;border:none;padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;cursor:pointer;">
                  <i class="fas fa-video" style="margin-right:4px;"></i> Upload Slide Video
                </button>
                <span id="slideVideoStatus" style="font-size:0.75rem;color:#7C3AED;font-weight:600;"></span>
              </div>
              <input type="text" name="video" id="slideVideoInput" placeholder="Upload video above or paste MP4 URL (optional)" class="form-control">
            </div>

            <div style="margin-top:1rem;background:#fff;border:1px solid #E2E8F0;border-radius:0.75rem;padding:1rem;">
              <h4 style="font-size:0.85rem;font-weight:700;color:#1E40AF;margin:0 0 0.75rem;"><i class="fas fa-tags"></i> Slide Stat Badges (Optional 3 Highlights at Bottom of Slide)</h4>
              <div class="form-grid">
                <div class="form-group" style="margin:0;">
                  <label style="font-size:0.75rem;">Badge 1 Value &amp; Label</label>
                  <input type="text" name="badge1Val" id="slideB1Val" placeholder="35+" class="form-control" style="margin-bottom:4px;">
                  <input type="text" name="badge1Lbl" id="slideB1Lbl" placeholder="Years of Service" class="form-control">
                </div>
                <div class="form-group" style="margin:0;">
                  <label style="font-size:0.75rem;">Badge 2 Value &amp; Label</label>
                  <input type="text" name="badge2Val" id="slideB2Val" placeholder="42" class="form-control" style="margin-bottom:4px;">
                  <input type="text" name="badge2Lbl" id="slideB2Lbl" placeholder="Residents in Care" class="form-control">
                </div>
                <div class="form-group" style="margin:0;">
                  <label style="font-size:0.75rem;">Badge 3 Value &amp; Label</label>
                  <input type="text" name="badge3Val" id="slideB3Val" placeholder="165" class="form-control" style="margin-bottom:4px;">
                  <input type="text" name="badge3Lbl" id="slideB3Lbl" placeholder="Pupils Enrolled" class="form-control">
                </div>
              </div>
            </div>

            <div style="margin-top:1.25rem;display:flex;gap:0.75rem;align-items:center;">
              <button type="submit" id="btnSaveHeroSlide" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
                <i class="fas fa-save" style="margin-right:6px;"></i> Save Slide to Homepage
              </button>
              <button type="button" onclick="resetSlideForm()" class="btn-gradient" style="background:#64748B;padding:0.75rem 1.5rem;border-radius:0.75rem;font-size:0.85rem;">
                Cancel / Reset
              </button>
            </div>
          </form>
        </div>

        <h3 style="font-size:1.1rem;font-weight:700;color:#1E3A8A;margin:1.5rem 0 0.75rem;">Active Homepage Slides</h3>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Photo</th><th>Order</th><th>Title &amp; Tag</th><th>Quote Text</th><th>Badges</th><th>Action</th></tr>
            </thead>
            <tbody id="heroSlidesTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 4: NEWS & MEDIA (MULTI-PICTURE) -->
      <div id="view-news" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">News &amp; Media Articles (Multiple Pictures Option)</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Publish real news and media stories with one or multiple photos.</p>

        <!-- Add News Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-plus-circle" style="color:#F97316;"></i> Add Article / Press Release</h3>
          <form id="formAddNews" onsubmit="handleAddNews(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Article Title *</label>
                <input type="text" name="title" required placeholder="e.g. Winter Open Day & Bread Festival" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Category *</label>
                <select name="category" class="form-control">
                  <option value="Village Life">Village Life</option>
                  <option value="Workshop Update">Workshop Update</option>
                  <option value="Waldorf Education">Waldorf Education</option>
                  <option value="Volunteers">Volunteers</option>
                  <option value="Press & Media">Press &amp; Media</option>
                </select>
              </div>
              <div class="form-group" style="margin:0;">
                <label>Date *</label>
                <input type="date" name="date" class="form-control" value="${new Date().toISOString().split('T')[0]}">
              </div>
            </div>
            
            <div class="form-group">
              <label>Pictures (Upload Files Directly or Paste Paths) *</label>
              <div style="display:flex;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap;align-items:center;">
                <input type="file" id="file-news-upload" accept="image/*" multiple style="display:none;" onchange="handleNewsPhotoUpload(this)">
                <button type="button" onclick="document.getElementById('file-news-upload').click()" class="btn-gradient" style="padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
                  <i class="fas fa-camera" style="margin-right:4px;"></i> Upload Photos from Computer / Phone
                </button>
                <span id="newsUploadStatus" style="font-size:0.75rem;color:#1E40AF;font-weight:600;"></span>
              </div>
              <input type="text" id="newsImagesInput" name="images" value="" class="form-control" placeholder="Upload photos above — paths fill in automatically">
              <div id="newsUploadThumbs" style="display:flex;gap:6px;margin-top:0.5rem;flex-wrap:wrap;"></div>
              <small style="color:#64748B;font-size:0.75rem;">Click the button to select photos from your device — paths will automatically fill in above.</small>
            </div>

            <div class="form-group">
              <label>News Video (Optional - MP4 / WebM)</label>
              <div style="display:flex;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap;align-items:center;">
                <input type="file" id="newsVideoFile" accept="video/*" style="display:none;" onchange="handleNewsVideoUpload(this)">
                <button type="button" onclick="document.getElementById('newsVideoFile').click()" style="background:#7C3AED;color:#fff;border:none;padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;cursor:pointer;">
                  <i class="fas fa-video" style="margin-right:4px;"></i> Upload Video from Computer / Phone
                </button>
                <span id="newsVideoStatus" style="font-size:0.75rem;color:#7C3AED;font-weight:600;"></span>
              </div>
              <input type="text" id="newsVideoInput" name="video" value="" class="form-control" placeholder="Upload video above or paste video URL (optional)">
            </div>

            <div class="form-group">
              <label>Summary / Short Description *</label>
              <textarea name="summary" rows="2" required placeholder="Brief excerpt..." class="form-control"></textarea>
            </div>
            <div class="form-group">
              <label>Full Content</label>
              <textarea name="content" rows="3" placeholder="Full body content..." class="form-control"></textarea>
            </div>
            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-upload" style="margin-right:6px;"></i> Publish Live Article
            </button>
          </form>
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Pictures</th><th>Date</th><th>Category</th><th>Title</th><th>Summary</th><th>Action</th></tr>
            </thead>
            <tbody id="newsTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 5: SHOP PRODUCTS (MULTI-PICTURE) -->
      <div id="view-products" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Artisanal &amp; Bakery Products (Multiple Pictures Option)</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Add handcrafted products with multiple photos so customers can view different angles.</p>

        <!-- Add Product Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-cart-plus" style="color:#F97316;"></i> Add Shop Product</h3>
          <form id="formAddProduct" onsubmit="handleAddProduct(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Product Title *</label>
                <input type="text" name="title" required placeholder="e.g. Sourdough Loaf" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Category *</label>
                <select name="category" class="form-control">
                  <option value="bakery">Organic Bakery</option>
                  <option value="textile">Textiles &amp; Handloom</option>
                  <option value="wood">Woodwork</option>
                  <option value="candles">Beeswax Candles &amp; Art</option>
                  <option value="farm">Farm &amp; Honey</option>
                </select>
              </div>
              <div class="form-group" style="margin:0;">
                <label>Workshop *</label>
                <input type="text" name="workshop" required placeholder="e.g. Roshni Stone-Oven Bakery" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Price (PKR) *</label>
                <input type="number" name="price" required min="10" placeholder="e.g. 450" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Icon Emoji</label>
                <input type="text" name="icon" value="🍞" class="form-control">
              </div>
            </div>

            <div class="form-group">
              <label>Product Photos (Upload Files Directly or Paste Paths) *</label>
              <div style="display:flex;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap;align-items:center;">
                <input type="file" id="file-prod-upload" accept="image/*" multiple style="display:none;" onchange="handleProductPhotoUpload(this)">
                <button type="button" onclick="document.getElementById('file-prod-upload').click()" class="btn-gradient" style="padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
                  <i class="fas fa-camera" style="margin-right:4px;"></i> Upload Photos from Computer / Phone
                </button>
                <span id="prodUploadStatus" style="font-size:0.75rem;color:#1E40AF;font-weight:600;"></span>
              </div>
              <input type="text" id="prodImagesInput" name="images" value="" class="form-control" placeholder="Upload photos above — paths fill in automatically">
              <div id="prodUploadThumbs" style="display:flex;gap:6px;margin-top:0.5rem;flex-wrap:wrap;"></div>
              <small style="color:#64748B;font-size:0.75rem;">Click the button to select photos from your device — multiple photos can be selected at once.</small>
            </div>

            <div class="form-group">
              <label>Description *</label>
              <textarea name="desc" rows="2" required placeholder="Description of craftsmanship and materials..." class="form-control"></textarea>
            </div>
            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-plus" style="margin-right:6px;"></i> Add Product to Catalog
            </button>
          </form>
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Icon &amp; Photos</th><th>Title</th><th>Workshop</th><th>Category</th><th>Price</th><th>Description</th><th>Action</th></tr>
            </thead>
            <tbody id="productsTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 6: EVENTS -->
      <div id="view-events" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Upcoming Events &amp; Festivals</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Schedule real events and community gatherings on Bedian Road.</p>

        <!-- Add Event Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-calendar-plus" style="color:#F97316;"></i> Add New Event</h3>
          <form id="formAddEvent" onsubmit="handleAddEvent(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Event Title *</label>
                <input type="text" name="title" required placeholder="e.g. Winter Artisanal Craft Bazaar 2026" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Date *</label>
                <input type="date" name="date" required class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Time</label>
                <input type="text" name="time" placeholder="e.g. 10:00 AM – 4:00 PM" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Category</label>
                <select name="category" class="form-control">
                  <option value="Community Bazaar">Community Bazaar</option>
                  <option value="Educational Workshop">Educational Workshop</option>
                  <option value="Volunteer Gathering">Volunteer Gathering</option>
                  <option value="Cultural Festival">Cultural Festival</option>
                </select>
              </div>
            </div>
            <div class="form-group">
              <label>Location</label>
              <input type="text" name="location" value="Roshni Village, Karbath Soling, Bedian Road, Lahore" class="form-control">
            </div>
            <div class="form-group">
              <label>Event Photos (Optional)</label>
              <div style="display:flex;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap;align-items:center;">
                <input type="file" id="file-event-upload" accept="image/*" multiple style="display:none;" onchange="handleEventPhotoUpload(this)">
                <button type="button" onclick="document.getElementById('file-event-upload').click()" class="btn-gradient" style="padding:0.5rem 1.25rem;border-radius:9999px;font-size:0.8rem;font-weight:700;">
                  <i class="fas fa-camera" style="margin-right:4px;"></i> Upload Event Photos
                </button>
                <span id="eventUploadStatus" style="font-size:0.75rem;color:#1E40AF;font-weight:600;"></span>
              </div>
              <input type="text" id="eventImagesInput" name="images" value="" class="form-control" placeholder="Upload photos above — paths fill in automatically">
              <div id="eventUploadThumbs" style="display:flex;gap:6px;margin-top:0.5rem;flex-wrap:wrap;"></div>
            </div>
            <div class="form-group">
              <label>Description *</label>
              <textarea name="description" rows="2" required placeholder="Details..." class="form-control"></textarea>
            </div>
            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-plus" style="margin-right:6px;"></i> Schedule Event
            </button>
          </form>
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Date &amp; Time</th><th>Category</th><th>Title</th><th>Location</th><th>Description</th><th>Action</th></tr>
            </thead>
            <tbody id="eventsTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 7: NEWSLETTER CAMPAIGNS -->
      <div id="view-newsletter" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Newsletter Broadcasts &amp; Subscribers</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Broadcast community newsletters to real registered subscribers.</p>

        <!-- Broadcast Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-paper-plane" style="color:#F97316;"></i> Create &amp; Broadcast Newsletter</h3>
          <form id="formAddNewsletter" onsubmit="handleAddNewsletter(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Subject Line *</label>
                <input type="text" name="subject" required placeholder="e.g. Roshni Autumn Edition: Winter Bazaar Announcement" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Issue Title *</label>
                <input type="text" name="issueTitle" required placeholder="e.g. Issue #50 - Autumn 2026" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Newsletter PDF Document</label>
                <div style="display:flex;gap:0.5rem;align-items:center;">
                  <input type="text" name="pdfUrl" id="newsletterPdfInput" placeholder="/assets/documents/roshni_newsletter.pdf" class="form-control" style="flex:1;">
                  <input type="file" id="newsletterPdfFile" accept=".pdf,application/pdf" style="display:none;" onchange="handleNewsletterPdfUpload(this)">
                  <button type="button" onclick="document.getElementById('newsletterPdfFile').click()" style="background:#EF4444;color:#fff;border:none;padding:0.75rem 1rem;border-radius:0.75rem;font-weight:700;font-size:0.8rem;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;">
                    <i class="fas fa-file-pdf"></i> Upload PDF File
                  </button>
                </div>
                <div id="newsletterPdfStatus" style="font-size:0.72rem;color:#16A34A;margin-top:4px;font-weight:600;"></div>
              </div>
            </div>
            <div class="form-group">
              <label>Newsletter Preview / Summary *</label>
              <textarea name="previewText" rows="2" required placeholder="Summary sent to email subscribers and shown in newsletter cards..." class="form-control"></textarea>
            </div>
            <div class="form-group">
              <label>Full Newsletter Article Content (Optional - for web reading)</label>
              <textarea name="content" rows="4" placeholder="Full chronicle text for online reading on the website archive..." class="form-control"></textarea>
            </div>
            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-paper-plane" style="margin-right:6px;"></i> Broadcast to Subscribers &amp; Publish to Web
            </button>
          </form>
        </div>

        <h3 style="font-size:1.1rem;font-weight:700;color:#1E3A8A;margin:1.5rem 0 0.75rem;">Campaign History</h3>
        <div style="overflow-x:auto;margin-bottom:2rem;">
          <table class="data-table">
            <thead>
              <tr><th>Date</th><th>Issue</th><th>Subject</th><th>Content</th><th>Recipients</th><th>Action</th></tr>
            </thead>
            <tbody id="newsletterTableBody"></tbody>
          </table>
        </div>

        <h3 style="font-size:1.1rem;font-weight:700;color:#1E3A8A;margin:1.5rem 0 0.75rem;">Real Registered Subscribers (<span id="subscribersListCount">0</span>)</h3>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Date Subscribed</th><th>Email Address</th></tr>
            </thead>
            <tbody id="subscribersTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB: AUDIT REPORTS (PDF UPLOADS & MANAGEMENT) -->
      <div id="view-audit" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Audit &amp; Financial Reports</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Upload and manage official statutory audit reports in PDF format for public viewing on the website.</p>

        <!-- Upload & Add Audit Report Form -->
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:1rem;padding:1.5rem;margin-bottom:2rem;">
          <h3 style="font-size:1rem;font-weight:700;color:#1E3A8A;margin-bottom:1rem;"><i class="fas fa-file-pdf" style="color:#EF4444;"></i> Upload &amp; Publish New Audit Report (PDF)</h3>
          <form id="formAddAuditReport" onsubmit="handleAddAuditReport(event)">
            <div class="form-grid">
              <div class="form-group" style="margin:0;">
                <label>Report Title *</label>
                <input type="text" name="title" required placeholder="e.g. Annual Statutory Audit Report 2025-2026" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Fiscal Year *</label>
                <input type="text" name="fiscalYear" required placeholder="e.g. FY 2025 - 2026" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Auditor / Accounting Firm</label>
                <input type="text" name="auditorName" placeholder="e.g. Amin &amp; Co. Chartered Accountants" class="form-control">
              </div>
              <div class="form-group" style="margin:0;">
                <label>Publication Date</label>
                <input type="date" name="publishedDate" class="form-control">
              </div>
            </div>

            <div class="form-group" style="margin-top:1rem;">
              <label>Audit Report PDF Document *</label>
              <div style="display:flex;gap:0.5rem;align-items:center;">
                <input type="text" name="pdfUrl" id="auditPdfInput" required placeholder="/assets/documents/roshni_audit_report.pdf" class="form-control" style="flex:1;">
                <input type="file" id="auditPdfFile" accept=".pdf,application/pdf" style="display:none;" onchange="handleAuditPdfUpload(this)">
                <button type="button" onclick="document.getElementById('auditPdfFile').click()" style="background:#EF4444;color:#fff;border:none;padding:0.75rem 1.25rem;border-radius:0.75rem;font-weight:700;font-size:0.82rem;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;">
                  <i class="fas fa-upload"></i> Upload PDF Report
                </button>
              </div>
              <input type="hidden" name="fileSize" id="auditPdfSizeInput" value="">
              <div id="auditPdfStatus" style="font-size:0.75rem;color:#16A34A;margin-top:4px;font-weight:600;"></div>
            </div>

            <div class="form-group">
              <label>Executive Summary / Auditor's Opinion</label>
              <textarea name="summary" rows="3" placeholder="Summary of audit opinion (e.g. Unqualified audit opinion on financial statements, balance sheet, and fund utilization)..." class="form-control"></textarea>
            </div>

            <button type="submit" class="btn-submit" style="width:auto;padding:0.75rem 2rem;">
              <i class="fas fa-check-circle" style="margin-right:6px;"></i> Publish Audit Report to Website
            </button>
          </form>
        </div>

        <h3 style="font-size:1.1rem;font-weight:700;color:#1E3A8A;margin:1.5rem 0 0.75rem;">Published Audit Reports (<span id="auditReportsTableCount">0</span>)</h3>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Fiscal Year</th><th>Report Title</th><th>Auditors</th><th>Published Date</th><th>PDF Document</th><th>Action</th></tr>
            </thead>
            <tbody id="auditReportsTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 8: ORDERS -->
      <div id="view-orders" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Live Customer Orders</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Orders submitted via the online shop for Cash on Delivery.</p>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Order Date</th><th>Customer</th><th>Phone / WhatsApp</th><th>Delivery Address</th><th>Items</th><th>Total</th><th>Status</th><th>Action</th></tr>
            </thead>
            <tbody id="ordersTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 9: VOLUNTEERS -->
      <div id="view-volunteers" class="admin-card" style="display:none;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:1rem;margin-bottom:1.5rem;">
          <div>
            <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Volunteer Applications &amp; Google Form</h2>
            <p style="color:#64748B;font-size:0.85rem;margin:0;">Official Google Volunteer Form (responses sent to pr@roshni.org.pk) and recorded applications.</p>
          </div>
          <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
            <a href="https://docs.google.com/forms/d/e/1FAIpQLSdhccZbakLLECjm188F-3ws_C9sKgsTgLrHQSvGPD7hZEjeeg/viewform" target="_blank" rel="noopener" class="btn-gradient" style="padding:0.55rem 1.2rem;border-radius:9999px;font-size:0.8rem;font-weight:700;text-decoration:none;">
              <i class="fab fa-google" style="margin-right:4px;"></i> Open Google Form
            </a>
            <button type="button" onclick="downloadVolunteersPDF()" style="background:#EF4444;color:#fff;border:none;padding:0.55rem 1.2rem;border-radius:9999px;font-size:0.8rem;font-weight:700;cursor:pointer;">
              <i class="fas fa-file-pdf" style="margin-right:4px;"></i> Download PDF
            </button>
          </div>
        </div>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Date</th><th>Name</th><th>Age</th><th>Contact</th><th>City</th><th>Format</th><th>Interest</th><th>Motivation</th><th>Action</th></tr>
            </thead>
            <tbody id="volunteersTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 10: DONATIONS -->
      <div id="view-donations" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Live Donation Pledges</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Pledges received through Habib Bank &amp; JazzCash.</p>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Date</th><th>Donor</th><th>Email &amp; Phone</th><th>Purpose</th><th>Amount (PKR)</th><th>Payment Intent</th><th>Action</th></tr>
            </thead>
            <tbody id="donationsTableBody"></tbody>
          </table>
        </div>
      </div>

      <!-- TAB 11: CONTACT INQUIRIES -->
      <div id="view-contacts" class="admin-card" style="display:none;">
        <h2 class="serif-heading" style="font-size:1.4rem;color:#1E3A8A;margin-bottom:0.25rem;">Live Contact Inquiries</h2>
        <p style="color:#64748B;font-size:0.85rem;margin-bottom:1.5rem;">Messages and visit requests received via website.</p>
        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr><th>Date</th><th>Name</th><th>Contact</th><th>Subject</th><th>Message</th><th>Action</th></tr>
            </thead>
            <tbody id="contactsTableBody"></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Scripts -->
    <script>
      let currentTab = 'milestones';

      function switchTab(tab, btn) {
        currentTab = tab;
        document.querySelectorAll('.admin-tab').forEach(b => b.classList.remove('active'));
        if (btn) btn.classList.add('active');
        const views = ['milestones', 'team', 'upload', 'figures', 'slider', 'news', 'products', 'events', 'newsletter', 'audit', 'orders', 'volunteers', 'donations', 'contacts'];
        views.forEach(v => {
          const el = document.getElementById('view-' + v);
          if (el) el.style.display = (v === tab) ? 'block' : 'none';
        });
      }

      async function parseApiResponse(res) {
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch (e) {}
        if (!res.ok) {
          const msg = (json && (json.error || json.message)) || text.slice(0, 140) || ('HTTP ' + res.status);
          throw new Error(msg);
        }
        return json || {};
      }

      async function fetchJSON(url) {
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return await res.json();
          } catch(e) {
            if (attempt < 3) {
              await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
            } else {
              console.error(e);
              return [];
            }
          }
        }
        return [];
      }

      async function handleFileSelected(slot, input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        try {
          let base64Data = await compressImageClient(file, 1200, 0.78);
          if (base64Data.length > 2200000 && file.type && file.type.startsWith('image/')) {
            base64Data = await compressImageClient(file, 900, 0.65);
          }
          if (base64Data.length > 3000000) {
            alert('Please pick a smaller image (JPG/PNG/WebP under 3 MB after compression).');
            return;
          }
          const previewEl = document.getElementById('preview-' + slot);
          if (previewEl) previewEl.src = base64Data;
          if (slot === 'monogram') {
            const headerLogo = document.getElementById('adminHeaderLogo');
            if (headerLogo) headerLogo.src = base64Data;
          }

          const res = await fetch('/api/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot, base64Data, filename: file.name })
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            try { localStorage.removeItem('roshni_site_photos'); } catch(e) {}
            alert('✅ Your ' + slot + ' image was saved successfully and is now active across the website!');
          } else {
            alert('Upload failed: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Upload error: ' + err.message);
        }
      }

      // Helper to compress images client-side before sending to server (prevents Vercel 4.5MB limit error)
      function compressImageClient(file, maxDimension = 1200, quality = 0.78) {
        return new Promise((resolve) => {
          if (!file.type || !file.type.startsWith('image/')) {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.readAsDataURL(file);
            return;
          }
          const reader = new FileReader();
          reader.onload = function(e) {
            const img = new Image();
            img.onload = function() {
              let width = img.width;
              let height = img.height;
              if (width > maxDimension || height > maxDimension) {
                if (width > height) {
                  height = Math.round((height * maxDimension) / width);
                  width = maxDimension;
                } else {
                  width = Math.round((width * maxDimension) / height);
                  height = maxDimension;
                }
              }
              const canvas = document.createElement('canvas');
              canvas.width = width;
              canvas.height = height;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0, width, height);
              const dataUrl = canvas.toDataURL('image/jpeg', quality);
              resolve(dataUrl);
            };
            img.onerror = function() {
              resolve(e.target.result);
            };
            img.src = e.target.result;
          };
          reader.readAsDataURL(file);
        });
      }

      function dataUriToBlob(dataUri, fallbackMime = 'image/jpeg') {
        const commaIdx = dataUri.indexOf(',');
        const meta = commaIdx !== -1 ? dataUri.slice(5, commaIdx) : '';
        const mime = (meta.split(';')[0] || fallbackMime).trim();
        const b64 = commaIdx !== -1 ? dataUri.slice(commaIdx + 1) : dataUri;
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { blob: new Blob([bytes], { type: mime }), mime };
      }

      // Chunked uploader for PDFs and Photos — stays well below Vercel's 4.5MB request limit
      function readSliceAsBase64(blob) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = (e) => {
            const res = e.target.result || '';
            const idx = res.indexOf(',');
            resolve(idx !== -1 ? res.slice(idx + 1) : res);
          };
          reader.onerror = () => reject(new Error('Failed to read file slice'));
          reader.readAsDataURL(blob);
        });
      }

      async function uploadFileChunked(file, statusEl, prefix = 'f', overrideFilename = null, overrideMime = null) {
        const CHUNK_SIZE = 1572864; // 1.5 MB binary -> ~2.0 MB JSON per request
        const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
        const fileId = prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const fname = overrideFilename || file.name || 'file';
        const mime = overrideMime || file.type || 'application/octet-stream';
        let finalUrl = '/api/files/' + fileId;

        for (let i = 0; i < totalChunks; i++) {
          const start = i * CHUNK_SIZE;
          const end = Math.min(file.size, start + CHUNK_SIZE);
          const slice = file.slice(start, end);
          const b64 = await readSliceAsBase64(slice);
          if (statusEl && totalChunks > 1) {
            statusEl.textContent = '⏳ Uploading part ' + (i + 1) + '/' + totalChunks + '...';
          }

          let uploaded = false;
          let lastErr = null;
          for (let retry = 0; retry < 3 && !uploaded; retry++) {
            try {
              const res = await fetch('/api/upload-chunk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  fileId,
                  chunkIndex: i,
                  totalChunks,
                  filename: fname,
                  mimeType: mime,
                  data: b64
                })
              });
              const json = await parseApiResponse(res);
              if (!json.ok) throw new Error(json.error || 'Chunk upload failed');
              finalUrl = json.url || finalUrl;
              uploaded = true;
            } catch (err) {
              lastErr = err;
              if (retry < 2) await new Promise(r => setTimeout(r, 800));
            }
          }
          if (!uploaded) throw lastErr || new Error('Chunk upload failed');
        }
        return finalUrl;
      }

      async function uploadImageChunked(file, statusEl, maxDim = 1400, quality = 0.80) {
        let dataUri = await compressImageClient(file, maxDim, quality);
        if (dataUri.length > 2200000 && file.type && file.type.startsWith('image/')) {
          dataUri = await compressImageClient(file, 950, 0.68);
        }
        const { blob, mime } = dataUriToBlob(dataUri, file.type || 'image/jpeg');
        const url = await uploadFileChunked(blob, statusEl, 'img', file.name || 'photo.jpg', mime);
        return { url, previewSrc: dataUri };
      }

      // Universal Uploader (Tab 2)
      async function handleUniversalFileUpload(input) {
        if (!input.files || !input.files.length) return;
        const statusEl = document.getElementById('universalUploadStatus');
        const previewsEl = document.getElementById('universalUploadPreviews');
        statusEl.textContent = '⏳ Uploading ' + input.files.length + ' photo(s)...';

        const files = Array.from(input.files);
        let okCount = 0;
        let errMsgs = [];
        for (const file of files) {
          try {
            const { url, previewSrc } = await uploadImageChunked(file, statusEl);
            okCount++;
            const thumb = document.createElement('div');
            thumb.style.cssText = 'position:relative;background:#fff;padding:8px;border-radius:8px;border:1px solid #BFDBFE;box-shadow:0 2px 6px rgba(0,0,0,0.08);max-width:140px;';
            thumb.innerHTML = '<img src="' + previewSrc + '" style="width:120px;height:80px;object-fit:cover;border-radius:6px;display:block;margin:0 auto;">'
              + '<small style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:0.68rem;color:#1E40AF;margin-top:4px;">' + escapeHtml(file.name) + '</small>'
              + '<input type="text" readonly value="' + url + '" onclick="this.select()" style="width:100%;font-size:0.65rem;padding:2px 4px;margin-top:4px;border:1px solid #CBD5E1;border-radius:4px;color:#334155;">';
            previewsEl.appendChild(thumb);
          } catch(err) {
            console.error('File upload failed:', err);
            errMsgs.push(file.name + ': ' + err.message);
          }
        }
        if (okCount && !errMsgs.length) {
          statusEl.textContent = '✅ Uploaded ' + okCount + ' photo(s) permanently! Copy any URL below to use in Slides, News, Products, or Team.';
        } else if (okCount) {
          statusEl.textContent = '⚠️ Uploaded ' + okCount + ', failed ' + errMsgs.length + ': ' + errMsgs[0];
        } else {
          statusEl.textContent = '❌ Upload failed: ' + (errMsgs[0] || 'Unknown error');
        }
      }

      // News Photos Uploader
      window._newsUploadedUrls = [];
      async function handleNewsPhotoUpload(input) {
        if (!input.files || !input.files.length) return;
        const statusEl = document.getElementById('newsUploadStatus');
        const thumbsEl = document.getElementById('newsUploadThumbs');
        const inputEl = document.getElementById('newsImagesInput');
        statusEl.textContent = '⏳ Uploading ' + input.files.length + ' photo(s)...';

        const files = Array.from(input.files);
        const uploadedUrls = [];
        let errMsgs = [];
        thumbsEl.innerHTML = '';
        for (const file of files) {
          try {
            const { url, previewSrc } = await uploadImageChunked(file, statusEl);
            uploadedUrls.push(url);
            const img = document.createElement('img');
            img.src = previewSrc;
            img.className = 'img-preview-thumb';
            img.style.border = '2px solid #1E40AF';
            thumbsEl.appendChild(img);
          } catch(err) {
            console.error('News photo upload error:', err);
            errMsgs.push(err.message);
          }
        }
        window._newsUploadedUrls = uploadedUrls;
        if (uploadedUrls.length) {
          inputEl.value = uploadedUrls.join(', ');
          statusEl.textContent = errMsgs.length
            ? ('⚠️ ' + uploadedUrls.length + ' uploaded, ' + errMsgs.length + ' failed (' + errMsgs[0] + ')')
            : ('✅ ' + uploadedUrls.length + ' photo(s) uploaded and attached! Click "Publish Live Article" below.');
        } else {
          statusEl.textContent = '❌ Upload failed: ' + (errMsgs[0] || 'Could not upload photos');
        }
      }

      // Product Photos Uploader
      window._prodUploadedUrls = [];
      async function handleProductPhotoUpload(input) {
        if (!input.files || !input.files.length) return;
        const statusEl = document.getElementById('prodUploadStatus');
        const thumbsEl = document.getElementById('prodUploadThumbs');
        const inputEl = document.getElementById('prodImagesInput');
        statusEl.textContent = '⏳ Uploading ' + input.files.length + ' photo(s)...';

        const files = Array.from(input.files);
        const uploadedUrls = [];
        let errMsgs = [];
        thumbsEl.innerHTML = '';
        for (const file of files) {
          try {
            const { url, previewSrc } = await uploadImageChunked(file, statusEl);
            uploadedUrls.push(url);
            const img = document.createElement('img');
            img.src = previewSrc;
            img.className = 'img-preview-thumb';
            img.style.border = '2px solid #F97316';
            thumbsEl.appendChild(img);
          } catch(err) {
            console.error('Product photo upload error:', err);
            errMsgs.push(err.message);
          }
        }
        window._prodUploadedUrls = uploadedUrls;
        if (uploadedUrls.length) {
          inputEl.value = uploadedUrls.join(', ');
          statusEl.textContent = errMsgs.length
            ? ('⚠️ ' + uploadedUrls.length + ' uploaded, ' + errMsgs.length + ' failed (' + errMsgs[0] + ')')
            : ('✅ ' + uploadedUrls.length + ' photo(s) uploaded and attached! Click "Add Product to Catalog" below.');
        } else {
          statusEl.textContent = '❌ Upload failed: ' + (errMsgs[0] || 'Could not upload photos');
        }
      }

      // Newsletter PDF Uploader (chunked — works for large PDFs on Vercel)
      async function handleNewsletterPdfUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('newsletterPdfStatus');
        const inputEl = document.getElementById('newsletterPdfInput');
        statusEl.textContent = '⏳ Uploading PDF (' + file.name + ')...';
        try {
          const url = await uploadFileChunked(file, statusEl);
          inputEl.value = url;
          statusEl.innerHTML = '✅ <strong>PDF attached (' + escapeHtml(file.name) + ')!</strong><br><span style="color:#059669;font-weight:700;">👉 Now click "Broadcast to Subscribers & Publish to Web" to save!</span>';
        } catch(err) {
          statusEl.textContent = '❌ Upload failed: ' + err.message;
        }
      }

      // Audit Report PDF Uploader (chunked — works for large PDFs on Vercel)
      async function handleAuditPdfUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('auditPdfStatus');
        const inputEl = document.getElementById('auditPdfInput');
        const sizeEl = document.getElementById('auditPdfSizeInput');
        const titleInput = document.querySelector('#formAddAuditReport input[name="title"]');
        const yearInput = document.querySelector('#formAddAuditReport input[name="fiscalYear"]');

        statusEl.textContent = '⏳ Uploading PDF Report (' + file.name + ')...';
        try {
          const url = await uploadFileChunked(file, statusEl);
          inputEl.value = url;
          const sz = (file.size / (1024 * 1024)).toFixed(1) + ' MB';
          if (sizeEl) sizeEl.value = sz;

          if (titleInput && !titleInput.value) {
            titleInput.value = file.name.replace(/\.[^/.]+$/, '').replace(/[_-]/g, ' ');
          }
          if (yearInput && !yearInput.value) {
            yearInput.value = 'FY ' + new Date().getFullYear();
          }

          statusEl.innerHTML = '✅ <strong>PDF attached (' + escapeHtml(file.name) + ' - ' + sz + ')!</strong><br><span style="color:#059669;font-weight:700;">👉 Now click the green "Publish Audit Report to Website" button below to save!</span>';
        } catch(err) {
          statusEl.textContent = '❌ Upload failed: ' + err.message;
        }
      }

      async function loadAllData() {
        const [stats, settings, milestones, team, news, events, products, newsletters, orders, volunteers, donations, contacts, subscribers, auditReports, heroSlides] = await Promise.all([
          fetchJSON('/api/stats'),
          fetchJSON('/api/settings'),
          fetchJSON('/api/milestones'),
          fetchJSON('/api/team'),
          fetchJSON('/api/news'),
          fetchJSON('/api/events'),
          fetchJSON('/api/products'),
          fetchJSON('/api/newsletters'),
          fetchJSON('/api/orders'),
          fetchJSON('/api/volunteers'),
          fetchJSON('/api/donations'),
          fetchJSON('/api/contacts'),
          fetchJSON('/api/subscribers'),
          fetchJSON('/api/audit-reports'),
          fetchJSON('/api/hero-slides')
        ]);

        // Populate Real Figures Form
        document.getElementById('settingFoundedYear').value = settings.foundedYear || 1991;
        document.getElementById('settingSpecialResidents').value = settings.specialResidentsCount || 42;
        document.getElementById('settingStudentsEnrolled').value = settings.studentsEnrolledCount || 165;
        document.getElementById('settingWorkshopsCount').value = settings.activeWorkshopsCount || 5;
        document.getElementById('settingHousesCount').value = settings.residentialHousesCount || 4;
        document.getElementById('settingPhone').value = settings.phone || '+92 42 37167791';
        document.getElementById('settingWhatsApp').value = settings.whatsapp || '+92 322 4767808';
        document.getElementById('settingEmail').value = settings.email || 'pr@roshni.org.pk';

        // Update Site Photo Previews from MongoDB
        if (settings.sitePhotos) {
          Object.keys(settings.sitePhotos).forEach(slot => {
            const prev = document.getElementById('preview-' + slot);
            if (prev && settings.sitePhotos[slot]) prev.src = settings.sitePhotos[slot];
          });
        }

        // Update real-time overview counts
        document.getElementById('statResidentsCount').textContent = stats.specialResidentsCount;
        document.getElementById('statStudentsCount').textContent = stats.studentsEnrolledCount;
        document.getElementById('statVolunteersCount').textContent = volunteers.length;
        document.getElementById('statDonationsAmount').textContent = 'PKR ' + (stats.totalDonationAmount || 0).toLocaleString();
        document.getElementById('statDonationsCount').textContent = donations.length + ' Pledges Recorded';

        document.getElementById('tabOrderCount').textContent = orders.length;
        document.getElementById('tabVolCount').textContent = volunteers.length;
        document.getElementById('tabDonCount').textContent = donations.length;
        document.getElementById('tabContactCount').textContent = contacts.length;
        document.getElementById('subscribersListCount').textContent = subscribers.length;

        // Render Milestones
        document.getElementById('milestonesTableBody').innerHTML = milestones.map(m => \`
          <tr>
            <td><strong style="color:#1E40AF;font-size:1.1rem;">\${escapeHtml(m.year)}</strong></td>
            <td><strong>\${escapeHtml(m.title)}</strong></td>
            <td>\${escapeHtml(m.description)}</td>
            <td><button onclick="deleteItem('/api/milestones/\${m.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
          </tr>
        \`).join('') || '<tr><td colspan="4" style="text-align:center;color:#94A3B8;">No milestones recorded yet. Add your first above!</td></tr>';

        // Render Team & Profiles
        const categoryLabels = {
          board: '🏛️ Board of Trustees',
          living: '🏡 Community Living',
          staff: '🛠️ Master Staff / Teachers'
        };
        const categoryBadges = {
          board: 'badge-blue',
          living: 'badge-orange',
          staff: 'badge-green'
        };
        window._adminTeamList = team || [];
        const teamBody = document.getElementById('teamTableBody');
        if (teamBody) {
          teamBody.innerHTML = (team || []).map(t => {
            const pdfCell = t.pdfUrl
              ? \`<a href="/api/team/\${t.id}/pdf" target="_blank" style="color:#EF4444;font-weight:700;display:inline-flex;align-items:center;gap:4px;"><i class="fas fa-file-pdf"></i> View PDF</a>\`
              : '<span style="color:#94A3B8;">No PDF</span>';
            return \`
            <tr>
              <td>
                <img src="\${t.image || '/assets/images/roshni_logo.jpg'}" style="width:42px;height:42px;border-radius:50%;object-fit:cover;border:2px solid #BFDBFE;">
              </td>
              <td><strong>\${escapeHtml(t.name)}</strong></td>
              <td>\${escapeHtml(t.role)}</td>
              <td><span class="badge \${categoryBadges[t.category] || 'badge-blue'}">\${categoryLabels[t.category] || t.category}</span></td>
              <td>\${escapeHtml(t.bio || '')}</td>
              <td>\${pdfCell}</td>
              <td>
                <div style="display:flex;gap:4px;">
                  <button type="button" onclick="editTeamMember(\${t.id})" class="btn-gradient" style="padding:0.35rem 0.65rem;font-size:0.75rem;border-radius:6px;">
                    <i class="fas fa-edit"></i> Edit
                  </button>
                  <button type="button" onclick="deleteItem('/api/team/\${t.id}')" class="btn-del"><i class="fas fa-trash"></i></button>
                </div>
              </td>
            </tr>
          \`;
          }).join('') || '<tr><td colspan="7" style="text-align:center;color:#94A3B8;">No team profiles recorded. Add your first above!</td></tr>';
        }

        // Helper for admin images preview
        const getAdminThumbs = (rawImgs, singleImg, fallback) => {
          let list = [];
          if (Array.isArray(rawImgs) && rawImgs.length) {
            for (let i = 0; i < rawImgs.length; i++) {
              const cur = String(rawImgs[i]).trim();
              if (cur.startsWith('data:') && !cur.includes(',') && i + 1 < rawImgs.length) {
                list.push(cur + ',' + String(rawImgs[i+1]).trim());
                i++;
              } else if (cur) {
                list.push(cur);
              }
            }
          }
          if (!list.length && singleImg) list = [singleImg];
          if (!list.length) list = [fallback];
          return list;
        };

        // Render Hero Slides
        window._adminHeroSlides = heroSlides || [];
        const heroSlidesBody = document.getElementById('heroSlidesTableBody');
        if (heroSlidesBody) {
          heroSlidesBody.innerHTML = (heroSlides || []).map(s => \`
            <tr>
              <td>
                <img src="\${s.image || '/assets/images/village_community.jpg'}" style="width:70px;height:48px;border-radius:6px;object-fit:cover;border:1px solid #CBD5E1;">
              </td>
              <td><span style="font-weight:700;color:#1E40AF;">#\${s.order !== undefined ? s.order : 0}</span></td>
              <td>
                <strong>\${escapeHtml(s.title)}</strong><br>
                <small style="color:#64748B;">\${escapeHtml(s.tag || '')}</small>
              </td>
              <td style="max-width:240px;font-size:0.8rem;color:#334155;"><em>\${escapeHtml(s.quote || '')}</em></td>
              <td style="font-size:0.75rem;">
                \${s.badge1Val ? \`<div><strong>\${escapeHtml(s.badge1Val)}</strong>: \${escapeHtml(s.badge1Lbl)}</div>\` : ''}
                \${s.badge2Val ? \`<div><strong>\${escapeHtml(s.badge2Val)}</strong>: \${escapeHtml(s.badge2Lbl)}</div>\` : ''}
                \${s.badge3Val ? \`<div><strong>\${escapeHtml(s.badge3Val)}</strong>: \${escapeHtml(s.badge3Lbl)}</div>\` : ''}
              </td>
              <td>
                <div style="display:flex;gap:4px;">
                  <button type="button" onclick="editHeroSlide(\${s.id})" class="btn-gradient" style="padding:0.35rem 0.65rem;font-size:0.75rem;border-radius:6px;">
                    <i class="fas fa-edit"></i> Edit
                  </button>
                  <button type="button" onclick="deleteItem('/api/hero-slides/\${s.id}')" class="btn-del">
                    <i class="fas fa-trash"></i>
                  </button>
                </div>
              </td>
            </tr>
          \`).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No slides configured. Add one above!</td></tr>';
        }

        // Render News with Multiple Images
        document.getElementById('newsTableBody').innerHTML = news.map(n => {
          const imgs = getAdminThumbs(n.images, n.image, '/assets/images/village_community.jpg');
          const thumbs = imgs.map(src => \`<img src="\${src}" class="img-preview-thumb" style="margin-right:4px;" onerror="this.onerror=null;this.src='/assets/images/village_community.jpg';">\`).join('');
          return \`
            <tr>
              <td><div style="display:flex;gap:4px;flex-wrap:wrap;">\${thumbs}</div><small style="color:#64748B;">\${imgs.length} photo(s)</small></td>
              <td>\${n.date}</td>
              <td><span class="badge badge-blue">\${escapeHtml(n.category)}</span></td>
              <td><strong>\${escapeHtml(n.title)}</strong></td>
              <td>\${escapeHtml(n.summary)}</td>
              <td><button onclick="deleteItem('/api/news/\${n.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
            </tr>
          \`;
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No news stories.</td></tr>';

        // Render Products with Multiple Images
        document.getElementById('productsTableBody').innerHTML = products.map(p => {
          const imgs = getAdminThumbs(p.images, p.image, '/assets/images/crafts_workshop.jpg');
          const thumbs = imgs.map(src => \`<img src="\${src}" class="img-preview-thumb" style="margin-right:4px;" onerror="this.onerror=null;this.src='/assets/images/crafts_workshop.jpg';">\`).join('');
          return \`
            <tr>
              <td>
                <div style="font-size:1.5rem;margin-bottom:4px;">\${p.icon || '🎁'}</div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">\${thumbs}</div>
                <small style="color:#64748B;">\${imgs.length} photo(s)</small>
              </td>
              <td><strong>\${escapeHtml(p.title)}</strong></td>
              <td>\${escapeHtml(p.workshop || '')}</td>
              <td><span class="badge badge-blue">\${escapeHtml(p.category)}</span></td>
              <td style="font-weight:700;color:#EA580C;">PKR \${Number(p.price).toLocaleString()}</td>
              <td>\${escapeHtml(p.desc || '')}</td>
              <td><button onclick="deleteItem('/api/products/\${p.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
            </tr>
          \`;
        }).join('') || '<tr><td colspan="7" style="text-align:center;color:#94A3B8;">No products in catalog.</td></tr>';

        // Render Events
        document.getElementById('eventsTableBody').innerHTML = events.map(e => {
          const evImg = (e.images && e.images.length) ? e.images[0] : (e.image || '');
          const thumb = evImg ? \`<img src="\${evImg}" class="img-preview-thumb" style="margin-right:6px;vertical-align:middle;" onerror="this.style.display='none'">\` : '';
          return \`
          <tr>
            <td><strong>\${e.date}</strong><br><small style="color:#64748B;">\${escapeHtml(e.time || '')}</small></td>
            <td><span class="badge badge-orange">\${escapeHtml(e.category)}</span></td>
            <td>\${thumb}<strong>\${escapeHtml(e.title)}</strong></td>
            <td>\${escapeHtml(e.location)}</td>
            <td>\${escapeHtml(e.description)}</td>
            <td><button onclick="deleteItem('/api/events/\${e.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
          </tr>
        \`;
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No scheduled events.</td></tr>';

        // Render Newsletters
        document.getElementById('newsletterTableBody').innerHTML = newsletters.map(nl => {
          const pdfBtn = nl.pdfUrl ? '<br><a href="' + nl.pdfUrl + '" target="_blank" style="color:#1E40AF;font-size:0.75rem;font-weight:700;"><i class="fas fa-file-pdf" style="color:#EF4444;"></i> Open PDF Document</a>' : '';
          return \`
            <tr>
              <td>\${nl.sentDate}</td>
              <td><strong>\${escapeHtml(nl.issueTitle)}</strong></td>
              <td><strong>\${escapeHtml(nl.subject)}</strong>\${pdfBtn}</td>
              <td>\${escapeHtml(nl.previewText)}</td>
              <td><span class="badge badge-green">\${nl.sentToCount || 0} Sent</span></td>
              <td><button onclick="deleteItem('/api/newsletters/\${nl.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
            </tr>
          \`;
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No campaigns issued.</td></tr>';

        // Render Audit Reports
        document.getElementById('tabAuditCount').textContent = auditReports.length;
        document.getElementById('auditReportsTableCount').textContent = auditReports.length;
        document.getElementById('auditReportsTableBody').innerHTML = auditReports.map(ar => {
          const pdfLink = ar.pdfUrl ? \`<a href="/api/audit-reports/\${ar.id}/pdf" target="_blank" style="color:#EF4444;font-weight:700;display:inline-flex;align-items:center;gap:4px;"><i class="fas fa-file-pdf"></i> View / Download PDF (\${escapeHtml(ar.fileSize || 'PDF')})</a>\` : '<span style="color:#94A3B8;">No PDF</span>';
          return \`
            <tr>
              <td><span class="badge badge-blue"><strong>\${escapeHtml(ar.fiscalYear)}</strong></span></td>
              <td><strong>\${escapeHtml(ar.title)}</strong><br><small style="color:#64748B;">\${escapeHtml(ar.summary || '')}</small></td>
              <td>\${escapeHtml(ar.auditorName || 'Amin & Co. Chartered Accountants')}</td>
              <td>\${ar.publishedDate || 'N/A'}</td>
              <td>\${pdfLink}</td>
              <td><button onclick="deleteItem('/api/audit-reports/\${ar.id}')" class="btn-del"><i class="fas fa-trash"></i> Delete</button></td>
            </tr>
          \`;
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No audit reports uploaded yet.</td></tr>';

        // Render Subscribers
        document.getElementById('subscribersTableBody').innerHTML = subscribers.map(s => \`
          <tr>
            <td>\${new Date(s.subscribedAt).toLocaleDateString()}</td>
            <td><strong>\${escapeHtml(s.email)}</strong></td>
          </tr>
        \`).join('') || '<tr><td colspan="2" style="text-align:center;color:#94A3B8;">No subscribers yet.</td></tr>';

        // Render Orders
        document.getElementById('ordersTableBody').innerHTML = orders.map(o => \`
          <tr>
            <td>\${new Date(o.orderDate).toLocaleDateString()}</td>
            <td><strong>\${escapeHtml(o.customerName)}</strong></td>
            <td><a href="https://wa.me/\${(o.customerPhone||'').replace(/[^0-9]/g,'')}" target="_blank" style="color:#16A34A;font-weight:600;"><i class="fab fa-whatsapp"></i> \${escapeHtml(o.customerPhone)}</a></td>
            <td>\${escapeHtml(o.deliveryAddress)}</td>
            <td>
              <ul style="padding-left:1.2rem;margin:0;">
                \${(o.items || []).map(i => \`<li>\${escapeHtml(i.title)} x\${i.qty}</li>\`).join('')}
              </ul>
            </td>
            <td style="font-weight:700;color:#EA580C;">PKR \${Number(o.total).toLocaleString()}</td>
            <td>
              <select onchange="updateOrderStatus(\${o.id}, this.value)" style="padding:0.25rem 0.5rem;border-radius:4px;border:1px solid #CBD5E1;font-size:0.75rem;">
                <option value="Pending Dispatch" \${o.status === 'Pending Dispatch' ? 'selected' : ''}>Pending Dispatch</option>
                <option value="Out for Delivery" \${o.status === 'Out for Delivery' ? 'selected' : ''}>Out for Delivery</option>
                <option value="Delivered" \${o.status === 'Delivered' ? 'selected' : ''}>Delivered</option>
              </select>
            </td>
            <td><button onclick="deleteItem('/api/orders/\${o.id}')" class="btn-del"><i class="fas fa-trash"></i></button></td>
          </tr>
        \`).join('') || '<tr><td colspan="8" style="text-align:center;color:#94A3B8;">No orders yet.</td></tr>';

        // Render Volunteers
        document.getElementById('volunteersTableBody').innerHTML = volunteers.map(v => \`
          <tr>
            <td>\${new Date(v.createdAt).toLocaleDateString()}</td>
            <td><strong>\${escapeHtml(v.name)}</strong></td>
            <td>\${escapeHtml(v.age || '')}</td>
            <td>\${escapeHtml(v.email)}<br><a href="https://wa.me/\${(v.phone||'').replace(/[^0-9]/g,'')}" target="_blank" style="color:#16A34A;"><i class="fab fa-whatsapp"></i> \${escapeHtml(v.phone||'')}</a></td>
            <td>\${escapeHtml(v.city || '')}</td>
            <td><span class="badge badge-orange">\${escapeHtml(v.volunteerType || '')}</span></td>
            <td><span class="badge badge-blue">\${escapeHtml(v.areaOfInterest || '')}</span></td>
            <td>\${escapeHtml(v.motivation || '')}</td>
            <td><button onclick="deleteItem('/api/volunteers/\${v.id}')" class="btn-del"><i class="fas fa-trash"></i></button></td>
          </tr>
        \`).join('') || '<tr><td colspan="9" style="text-align:center;color:#94A3B8;">No volunteers yet.</td></tr>';

        // Render Donations
        document.getElementById('donationsTableBody').innerHTML = donations.map(d => \`
          <tr>
            <td>\${new Date(d.createdAt).toLocaleDateString()}</td>
            <td><strong>\${escapeHtml(d.name)}</strong></td>
            <td>\${escapeHtml(d.email)}<br><small>\${escapeHtml(d.phone || '')}</small></td>
            <td>\${escapeHtml(d.purpose || '')}</td>
            <td style="font-weight:700;color:#16A34A;">PKR \${Number(d.amount).toLocaleString()}</td>
            <td><span class="badge badge-green">\${escapeHtml(d.paymentMethod || '')}</span></td>
            <td><button onclick="deleteItem('/api/donations/\${d.id}')" class="btn-del"><i class="fas fa-trash"></i></button></td>
          </tr>
        \`).join('') || '<tr><td colspan="7" style="text-align:center;color:#94A3B8;">No donations recorded yet.</td></tr>';

        // Render Contacts
        document.getElementById('contactsTableBody').innerHTML = contacts.map(c => \`
          <tr>
            <td>\${new Date(c.createdAt).toLocaleDateString()}</td>
            <td><strong>\${escapeHtml(c.name)}</strong></td>
            <td>\${escapeHtml(c.email)}<br><a href="https://wa.me/\${(c.phone||'').replace(/[^0-9]/g,'')}" target="_blank" style="color:#16A34A;"><i class="fab fa-whatsapp"></i> \${escapeHtml(c.phone||'')}</a></td>
            <td><span class="badge badge-blue">\${escapeHtml(c.subject || '')}</span></td>
            <td>\${escapeHtml(c.message || '')}</td>
            <td><button onclick="deleteItem('/api/contacts/\${c.id}')" class="btn-del"><i class="fas fa-trash"></i></button></td>
          </tr>
        \`).join('') || '<tr><td colspan="6" style="text-align:center;color:#94A3B8;">No inquiries received yet.</td></tr>';
      }

      async function handleTeamPhotoUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('teamPhotoStatus');
        const imgInput = document.getElementById('teamImageInput');
        const previewEl = document.getElementById('teamPhotoPreview');
        statusEl.textContent = '⏳ Uploading photo...';
        try {
          const { url, previewSrc } = await uploadImageChunked(file, statusEl, 800, 0.85);
          imgInput.value = url;
          previewEl.innerHTML = '<img src="' + previewSrc + '" style="width:42px;height:42px;border-radius:50%;object-fit:cover;border:2px solid #1E40AF;">';
          statusEl.textContent = '✅ Photo uploaded & ready! Click Save Profile below.';
        } catch (err) {
          console.error(err);
          statusEl.textContent = '❌ Photo upload failed: ' + err.message;
        }
      }

      async function handleTeamPdfUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('teamPdfStatus');
        const pdfInput = document.getElementById('teamPdfInput');
        const clearBtn = document.getElementById('btnClearTeamPdf');
        statusEl.textContent = '⏳ Uploading PDF (' + file.name + ')...';
        try {
          const url = await uploadFileChunked(file, statusEl);
          pdfInput.value = url;
          if (clearBtn) clearBtn.style.display = 'inline-block';
          statusEl.textContent = '✅ PDF attached (' + file.name + ') — click Save Profile!';
        } catch (err) {
          statusEl.textContent = '❌ Upload failed: ' + err.message;
        }
      }

      function clearTeamPdf() {
        const pdfInput = document.getElementById('teamPdfInput');
        const fileEl = document.getElementById('file-team-pdf');
        const statusEl = document.getElementById('teamPdfStatus');
        const clearBtn = document.getElementById('btnClearTeamPdf');
        if (pdfInput) pdfInput.value = '';
        if (fileEl) fileEl.value = '';
        if (statusEl) statusEl.textContent = '';
        if (clearBtn) clearBtn.style.display = 'none';
      }

      function editTeamMember(id) {
        const t = (window._adminTeamList || []).find(item => Number(item.id) === Number(id));
        if (!t) return;
        document.getElementById('teamEditId').value = t.id;
        document.getElementById('teamNameInput').value = t.name || '';
        document.getElementById('teamRoleInput').value = t.role || '';
        document.getElementById('teamCategoryInput').value = t.category || 'board';
        document.getElementById('teamImageInput').value = t.image || '';
        document.getElementById('teamPdfInput').value = t.pdfUrl || '';
        document.getElementById('teamBioInput').value = t.bio || '';

        const prev = document.getElementById('teamPhotoPreview');
        if (prev) {
          prev.innerHTML = t.image ? '<img src="' + t.image + '" style="width:42px;height:42px;border-radius:50%;object-fit:cover;border:2px solid #1E40AF;">' : '';
        }
        document.getElementById('teamPhotoStatus').textContent = '';
        document.getElementById('teamPdfStatus').textContent = t.pdfUrl ? '✅ Existing PDF attached (upload new to replace)' : '';
        const clearBtn = document.getElementById('btnClearTeamPdf');
        if (clearBtn) clearBtn.style.display = t.pdfUrl ? 'inline-block' : 'none';
        document.getElementById('teamFormHeading').innerHTML = '<i class="fas fa-user-edit" style="color:#F97316;"></i> Edit Profile: ' + escapeHtml(t.name);
        document.getElementById('btnSaveTeam').innerHTML = '<i class="fas fa-save" style="margin-right:6px;"></i> Update Profile';
        document.getElementById('btnCancelTeamEdit').style.display = 'inline-block';

        const formEl = document.getElementById('formAddTeam');
        if (formEl) window.scrollTo({ top: formEl.offsetTop - 100, behavior: 'smooth' });
      }

      function resetTeamForm() {
        const formEl = document.getElementById('formAddTeam');
        if (formEl) formEl.reset();
        const editId = document.getElementById('teamEditId');
        if (editId) editId.value = '';
        const prev = document.getElementById('teamPhotoPreview');
        if (prev) prev.innerHTML = '';
        const photoStat = document.getElementById('teamPhotoStatus');
        if (photoStat) photoStat.textContent = '';
        clearTeamPdf();
        const heading = document.getElementById('teamFormHeading');
        if (heading) heading.innerHTML = '<i class="fas fa-user-plus" style="color:#F97316;"></i> Add Person Profile';
        const btn = document.getElementById('btnSaveTeam');
        if (btn) btn.innerHTML = '<i class="fas fa-save" style="margin-right:6px;"></i> Save Profile';
        const cancelBtn = document.getElementById('btnCancelTeamEdit');
        if (cancelBtn) cancelBtn.style.display = 'none';
      }

      async function handleAddTeam(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        const editId = document.getElementById('teamEditId').value;
        const url = editId ? ('/api/team/' + editId) : '/api/team';
        const method = editId ? 'PUT' : 'POST';
        try {
          const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert(editId ? '✅ Profile updated successfully!' : '✅ Profile added successfully! It will now appear on the About Us page.');
            resetTeamForm();
            loadAllData();
          } else {
            alert('Failed to save profile: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Save error: ' + err.message);
        }
      }

      async function handleAddMilestone(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        const res = await fetch('/api/milestones', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
        if (res.ok) {
          alert('✅ Milestone added to real timeline!');
          e.target.reset();
          loadAllData();
        } else {
          alert('Failed to add milestone.');
        }
      }

      async function handleSaveSettings(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        const res = await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
        if (res.ok) {
          alert('✅ Real-time figures saved! The website and API now reflect these figures.');
          loadAllData();
        } else {
          alert('Failed to save settings.');
        }
      }

      async function handleAddNews(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        if (window._newsUploadedUrls && window._newsUploadedUrls.length) {
          data.images = window._newsUploadedUrls;
          data.image = window._newsUploadedUrls[0];
        }
        try {
          const res = await fetch('/api/news', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert('✅ Article with pictures published successfully!');
            e.target.reset();
            window._newsUploadedUrls = [];
            const thumbs = document.getElementById('newsUploadThumbs');
            if (thumbs) thumbs.innerHTML = '';
            const status = document.getElementById('newsUploadStatus');
            if (status) status.textContent = '';
            const vidStat = document.getElementById('newsVideoStatus');
            if (vidStat) vidStat.textContent = '';
            loadAllData();
          } else {
            alert('Failed to publish article: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while publishing article: ' + err.message);
        }
      }

      async function handleAddProduct(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        if (window._prodUploadedUrls && window._prodUploadedUrls.length) {
          data.images = window._prodUploadedUrls;
          data.image = window._prodUploadedUrls[0];
        }
        try {
          const res = await fetch('/api/products', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert('✅ Product with pictures added to catalog!');
            e.target.reset();
            window._prodUploadedUrls = [];
            const thumbs = document.getElementById('prodUploadThumbs');
            if (thumbs) thumbs.innerHTML = '';
            const status = document.getElementById('prodUploadStatus');
            if (status) status.textContent = '';
            loadAllData();
          } else {
            alert('Failed to add product: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while adding product: ' + err.message);
        }
      }

      async function handleNewsVideoUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('newsVideoStatus');
        const inputEl = document.getElementById('newsVideoInput');
        statusEl.textContent = '⏳ Uploading video (' + file.name + ')...';
        try {
          const url = await uploadFileChunked(file, statusEl, 'vid', file.name, file.type || 'video/mp4');
          inputEl.value = url;
          statusEl.textContent = '✅ Video uploaded & attached! Click "Publish Live Article" below.';
        } catch (err) {
          statusEl.textContent = '❌ Video upload failed: ' + err.message;
        }
      }

      window._eventUploadedUrls = [];
      async function handleEventPhotoUpload(input) {
        if (!input.files || !input.files.length) return;
        const statusEl = document.getElementById('eventUploadStatus');
        const thumbsEl = document.getElementById('eventUploadThumbs');
        const inputEl = document.getElementById('eventImagesInput');
        statusEl.textContent = '⏳ Uploading ' + input.files.length + ' photo(s)...';
        const files = Array.from(input.files);
        const uploadedUrls = [];
        thumbsEl.innerHTML = '';
        for (const file of files) {
          try {
            const { url, previewSrc } = await uploadImageChunked(file, statusEl);
            uploadedUrls.push(url);
            const img = document.createElement('img');
            img.src = previewSrc;
            img.className = 'img-preview-thumb';
            img.style.border = '2px solid #F97316';
            thumbsEl.appendChild(img);
          } catch (err) { console.error(err); }
        }
        window._eventUploadedUrls = uploadedUrls;
        if (uploadedUrls.length) {
          inputEl.value = uploadedUrls.join(', ');
          statusEl.textContent = '✅ ' + uploadedUrls.length + ' photo(s) uploaded! Click "Schedule Event" below.';
        } else {
          statusEl.textContent = '❌ Could not upload event photos.';
        }
      }

      async function handleAddEvent(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        if (window._eventUploadedUrls && window._eventUploadedUrls.length) {
          data.images = window._eventUploadedUrls;
          data.image = window._eventUploadedUrls[0];
        }
        try {
          const res = await fetch('/api/events', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert('✅ Event scheduled successfully!');
            e.target.reset();
            window._eventUploadedUrls = [];
            const thumbs = document.getElementById('eventUploadThumbs');
            if (thumbs) thumbs.innerHTML = '';
            const status = document.getElementById('eventUploadStatus');
            if (status) status.textContent = '';
            loadAllData();
          } else {
            alert('Failed to schedule event: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while scheduling event: ' + err.message);
        }
      }

      async function handleAddNewsletter(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        try {
          const res = await fetch('/api/newsletters', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert('✅ Newsletter broadcast recorded and published!');
            e.target.reset();
            const pdfStatus = document.getElementById('newsletterPdfStatus');
            if (pdfStatus) pdfStatus.textContent = '';
            loadAllData();
          } else {
            alert('Failed to publish newsletter: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while broadcasting newsletter: ' + err.message);
        }
      }

      async function handleAddHeroSlide(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        if (!data.title || (!data.image && !data.video)) {
          alert('Title and Photo or Video are required.');
          return;
        }
        const editId = document.getElementById('slideEditId').value;
        const url = editId ? ('/api/hero-slides/' + editId) : '/api/hero-slides';
        const method = editId ? 'PUT' : 'POST';
        try {
          const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert(editId ? '✅ Slide updated successfully!' : '✅ Slide added to Homepage slider!');
            resetSlideForm();
            loadAllData();
          } else {
            alert('Failed to save slide: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while saving slide: ' + err.message);
        }
      }

      function editHeroSlide(idOrObj) {
        const s = (typeof idOrObj === 'object' && idOrObj)
          ? idOrObj
          : (window._adminHeroSlides || []).find(item => Number(item.id) === Number(idOrObj));
        if (!s) return;
        document.getElementById('slideEditId').value = s.id;
        document.getElementById('slideTitleInput').value = s.title || '';
        document.getElementById('slideTagInput').value = s.tag || '';
        document.getElementById('slideQuoteInput').value = s.quote || '';
        document.getElementById('slideOrderInput').value = s.order !== undefined ? s.order : 0;
        document.getElementById('slideImageInput').value = s.image || '';
        document.getElementById('slideVideoInput').value = s.video || '';
        document.getElementById('slideVideoStatus').textContent = s.video ? '✅ Video attached' : '';
        document.getElementById('slideB1Val').value = s.badge1Val || '';
        document.getElementById('slideB1Lbl').value = s.badge1Lbl || '';
        document.getElementById('slideB2Val').value = s.badge2Val || '';
        document.getElementById('slideB2Lbl').value = s.badge2Lbl || '';
        document.getElementById('slideB3Val').value = s.badge3Val || '';
        document.getElementById('slideB3Lbl').value = s.badge3Lbl || '';

        const prev = document.getElementById('slidePhotoPreview');
        if (prev && s.image) {
          prev.innerHTML = '<img src="' + s.image + '" style="max-height:120px;border-radius:8px;border:1px solid #CBD5E1;">';
        }
        document.getElementById('slideUploadStatus').textContent = '';
        document.getElementById('btnSaveHeroSlide').innerHTML = '<i class="fas fa-save" style="margin-right:6px;"></i> Update Slide #' + s.id;
        const formEl = document.getElementById('formAddHeroSlide');
        if (formEl) window.scrollTo({ top: formEl.offsetTop - 100, behavior: 'smooth' });
      }

      function resetSlideForm() {
        const formEl = document.getElementById('formAddHeroSlide');
        if (formEl) formEl.reset();
        const editId = document.getElementById('slideEditId');
        if (editId) editId.value = '';
        const imgInput = document.getElementById('slideImageInput');
        if (imgInput) imgInput.value = '';
        const vidInput = document.getElementById('slideVideoInput');
        if (vidInput) vidInput.value = '';
        const vidStat = document.getElementById('slideVideoStatus');
        if (vidStat) vidStat.textContent = '';
        const prev = document.getElementById('slidePhotoPreview');
        if (prev) prev.innerHTML = '';
        const stat = document.getElementById('slideUploadStatus');
        if (stat) stat.textContent = '';
        const btn = document.getElementById('btnSaveHeroSlide');
        if (btn) btn.innerHTML = '<i class="fas fa-save" style="margin-right:6px;"></i> Save Slide to Homepage';
      }

      async function handleSlideVideoUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('slideVideoStatus');
        const vidInput = document.getElementById('slideVideoInput');
        statusEl.textContent = '⏳ Uploading slide video (' + file.name + ')...';
        try {
          const url = await uploadFileChunked(file, statusEl, 'vid', file.name, file.type || 'video/mp4');
          vidInput.value = url;
          statusEl.innerHTML = '✅ <strong>Video uploaded &amp; ready!</strong> Now click <strong>Save / Update Slide</strong> below.';
        } catch(err) {
          console.error(err);
          statusEl.textContent = '❌ Video upload failed: ' + err.message;
        }
      }

      async function handleSlidePhotoUpload(input) {
        if (!input.files || !input.files[0]) return;
        const file = input.files[0];
        const statusEl = document.getElementById('slideUploadStatus');
        const imgInput = document.getElementById('slideImageInput');
        const previewEl = document.getElementById('slidePhotoPreview');
        statusEl.textContent = '⏳ Uploading slide photo...';

        try {
          const { url, previewSrc } = await uploadImageChunked(file, statusEl, 1400, 0.82);
          imgInput.value = url;
          previewEl.innerHTML = '<img src="' + previewSrc + '" style="max-height:120px;border-radius:8px;border:1px solid #CBD5E1;">';
          statusEl.innerHTML = '✅ <strong>Photo uploaded &amp; ready!</strong> Now click <strong>Save / Update Slide</strong> below to apply it to the Homepage.';
        } catch(err) {
          console.error(err);
          statusEl.textContent = '❌ Upload failed: ' + err.message;
        }
      }

      async function handleAddAuditReport(e) {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        if (!data.pdfUrl) {
          alert('Please upload or provide a PDF URL for the audit report.');
          return;
        }
        try {
          const res = await fetch('/api/audit-reports', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
          });
          const json = await parseApiResponse(res);
          if (json.ok) {
            alert('✅ Audit Report successfully published and available to public!');
            e.target.reset();
            const pdfStatus = document.getElementById('auditPdfStatus');
            if (pdfStatus) pdfStatus.textContent = '';
            loadAllData();
          } else {
            alert('Failed to publish audit report: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while publishing audit report: ' + err.message);
        }
      }

      async function deleteItem(url) {
        if (!confirm('Are you sure you want to delete this item?')) return;
        try {
          const res = await fetch(url, { method: 'DELETE' });
          const json = await res.json();
          if (res.ok && json.ok) {
            loadAllData();
          } else {
            alert('Failed to delete item: ' + (json.error || 'Server error'));
          }
        } catch(err) {
          alert('Network error while deleting item: ' + err.message);
        }
      }

      async function updateOrderStatus(id, status) {
        await fetch('/api/orders/' + id + '/status', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        });
      }

      function escapeHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
      }

      function downloadVolunteersPDF() {
        const w = window.open('', '_blank');
        if (!w) { alert('Please allow popups to download/print PDF.'); return; }
        const rows = document.getElementById('volunteersTableBody').innerHTML;
        w.document.write('<html><head><title>Roshni Volunteer Applications</title><style>body{font-family:Arial,sans-serif;padding:24px;}h1{color:#1E3A8A;}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:12px;}th,td{border:1px solid #CBD5E1;padding:8px;text-align:left;}th{background:#F1F5F9;}button,.btn-del{display:none;}</style></head><body><h1>Roshni Association — Volunteer Applications</h1><table><thead><tr><th>Date</th><th>Name</th><th>Age</th><th>Contact</th><th>City</th><th>Format</th><th>Interest</th><th>Motivation</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></body></html>');
        w.document.close();
        w.focus();
        setTimeout(() => { w.print(); }, 300);
      }

      window.addEventListener('DOMContentLoaded', loadAllData);
    </script>
  </body>
  </html>
  `;
  res.send(html);
});

// ── STATIC FILE SERVING ────────────────────────────────────────────────────
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Start server locally; export for Vercel serverless
if (process.env.VERCEL !== '1') {
  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`🚀 Roshni Association Web & Backend Server active!`);
    console.log(`🌐 Website URL:  http://localhost:${PORT}`);
    console.log(`📊 Admin Panel:  http://localhost:${PORT}/admin`);
    console.log(`📡 Real Stats:   http://localhost:${PORT}/api/stats`);
    console.log(`====================================================`);
  });
}

module.exports = app;
