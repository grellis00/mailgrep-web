// server.js
const express = require('express');
const imaps = require('imap-simple');
const { simpleParser } = require('mailparser');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

let imapConnection = null;
let cachedEmails = [];
let DETECTED_BODIES = null; // e.g. ['RFC822'] or ['BODY[]'] or ['BODY.PEEK[]'] or ['']

/* -------------------------- Utilities & Logging -------------------------- */
function log(...args) {
  const ts = new Date().toISOString();
  console.log(ts, '-', ...args);
}

function coerceText(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  try { return String(body); } catch { return ''; }
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Promisified expunge for node-imap
function expungeAsync(imap) {
  return new Promise((resolve, reject) => {
    imap.expunge((err) => (err ? reject(err) : resolve()));
  });
}

/* ------------------------------ IMAP Config ------------------------------ */
const getImapConfig = (credentials) => ({
  imap: {
    user: credentials.email,
    password: credentials.password,
    host: credentials.host,
    port: credentials.port || 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: false },
    authTimeout: 10000
  }
});

/* ------------------------------- SSE Setup ------------------------------- */
let sseClients = [];
function sendProgress(data) {
  for (const client of sseClients) {
    client.write(`data: ${JSON.stringify(data)}\n\n`);
  }
  log('[PROGRESS]', data.stage, data.message || '', (data.current ?? '') + '/' + (data.total ?? ''));
}

app.get('/api/progress', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  sseClients.push(res);
  log('SSE client connected. Count =', sseClients.length);

  req.on('close', () => {
    sseClients = sseClients.filter(c => c !== res);
    log('SSE client disconnected. Count =', sseClients.length);
  });
});

/* ---------------------------- Connect / Disconnect ---------------------------- */
app.post('/api/connect', async (req, res) => {
  try {
    const { email, password, host, port } = req.body;
    log('CONNECT', { email, host, port });

    if (imapConnection) {
      try { imapConnection.end(); } catch {}
      imapConnection = null;
      log('Closed previous IMAP connection');
    }

    const config = getImapConfig({ email, password, host, port });
    imapConnection = await imaps.connect(config);
    log('IMAP connected');

    res.json({ success: true, message: 'Connected successfully' });
  } catch (error) {
    log('CONNECT error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/disconnect', async (_req, res) => {
  try {
    if (imapConnection) {
      imapConnection.end();
      imapConnection = null;
    }
    cachedEmails = [];
    log('Disconnected & cache cleared');
    res.json({ success: true, message: 'Disconnected successfully' });
  } catch (error) {
    log('Disconnect error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/* --------------------------------- Fetch (SEQ pagination) --------------------------------- */
// Detect a working bodies spec by trying a single known-good seq number
async function detectWorkingBodies(imap, testSeq) {
  const optionsToTry = [
    ['RFC822'],
    ['BODY[]'],
    ['BODY.PEEK[]'],
    ['']           // node-imap shortcut for whole message
  ];

  for (const bodies of optionsToTry) {
    try {
      const { items } = await seqFetchOneRangeWithBodies(imap, String(testSeq), bodies);
      if (items && items.length > 0) {
        log('Detected working bodies spec:', bodies.join('+') || '(empty string)');
        return bodies;
      }
    } catch (e) {
      const msg = String(e?.message || e);
      // try next on invalid-body errors; otherwise keep trying next
      if (/invalid body|\binvalid body\[|\binvalid body section/i.test(msg)) continue;
    }
  }
  throw new Error('Could not detect a working BODY section on this server');
}

// A fetcher that tries exactly the given bodies (no fallback) for a seq range
function seqFetchOneRangeWithBodies(imap, rangeStr, bodies) {
  return new Promise((resolve, reject) => {
    const f = imap.seq.fetch(rangeStr, {
      bodies,
      struct: true,
      markSeen: false
    });

    const items = [];
    let gotError = null;

    f.on('message', (msg) => {
      const parts = [];
      let attrs = null;

      msg.on('body', (stream, info) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(Buffer.from(c)));
        stream.on('end', () => {
          const body = Buffer.concat(chunks);
          parts.push({ which: (info.which || '').toUpperCase(), body });
        });
      });

      msg.on('attributes', (a) => { attrs = a; });
      msg.on('end', () => { items.push({ attributes: attrs, parts }); });
    });

    f.once('error', (err) => { gotError = err; });
    f.once('end', () => {
      if (gotError) return reject(gotError);
      resolve({ items, bodies });
    });
  });
}

// Robust fetch for a seq range using the already-detected bodies spec; splits on failure
async function seqFetchRangeRobust(imap, start, end, bodies) {
  // split recursively on hard errors or empty results for large ranges
  async function inner(s, e) {
    const rangeStr = `${s}:${e}`;
    const asked = e - s + 1;
    try {
      const { items } = await seqFetchOneRangeWithBodies(imap, rangeStr, bodies);
      log(`SEQ FETCH range=${rangeStr} bodies=${bodies.join('+') || '(empty)'} asked=${asked} got=${items.length}`);
      return items;
    } catch (err) {
      if (s === e) {
        log(`SEQ FETCH single ${s} failed: ${err?.message || err}`);
        return [];
      }
      const mid = Math.floor((s + e) / 2);
      const left = await inner(s, mid);
      const right = await inner(mid + 1, e);
      return left.concat(right);
    }
  }
  return inner(start, end);
}

// Fetch a single sequence-number range with BODY fallback (RFC822 -> BODY[] -> BODY.PEEK[])
function seqFetchOneRange(imap, rangeStr) {
  return new Promise((resolve, reject) => {
    const bodyOptions = [['RFC822'], ['BODY[]'], ['BODY.PEEK[]']];

    const tryNext = (idx) => {
      if (idx >= bodyOptions.length) return reject(new Error('All BODY modes failed for range ' + rangeStr));
      const bodies = bodyOptions[idx];

      const f = imap.seq.fetch(rangeStr, {
        bodies,
        struct: true,
        markSeen: false, // node-imap will PEEK where possible
      });

      const items = [];
      let gotError = null;

      f.on('message', (msg) => {
        const parts = [];
        let attrs = null;

        msg.on('body', (stream, info) => {
          const chunks = [];
          stream.on('data', (c) => chunks.push(Buffer.from(c)));
          stream.on('end', () => {
            const body = Buffer.concat(chunks);
            parts.push({ which: (info.which || '').toUpperCase(), body });
          });
        });

        msg.on('attributes', (a) => { attrs = a; });
        msg.on('end', () => { items.push({ attributes: attrs, parts }); });
      });

      f.once('error', (err) => {
        gotError = err;
      });

      f.once('end', () => {
        if (gotError) {
          const msg = String(gotError && gotError.message || gotError);
          // If invalid section, try next body
          if (/invalid body|\binvalid body\[|\binvalid body section/i.test(msg)) {
            return tryNext(idx + 1);
          }
          return reject(gotError);
        }
        resolve({ items, bodies });
      });
    };

    tryNext(0);
  });
}

app.get('/api/emails', async (req, res) => {
  try {
    if (!imapConnection) {
      return res.status(400).json({ success: false, error: 'Not connected to IMAP server' });
    }

    const forceRefresh = req.query.refresh === 'true';
    if (cachedEmails.length > 0 && !forceRefresh) {
      log('Serving cached emails:', cachedEmails.length);
      return res.json({ success: true, emails: cachedEmails, cached: true });
    }

    // Open INBOX using read-only (safe for large fetches)
    sendProgress({ stage: 'opening', message: 'Opening inbox...' });
    const box = await imapConnection.openBox('INBOX', { readOnly: true });
    const total = box.messages?.total || 0;

    sendProgress({ stage: 'searching', message: `Inbox has ${total} messages` });

    if (total === 0) {
      cachedEmails = [];
      sendProgress({ stage: 'complete', message: 'Loaded 0 emails', total: 0, current: 0 });
      return res.json({ success: true, emails: [], cached: false });
    }

    // Detect a working BODY spec once (use the newest message; tends to be well-formed)
    const probeSeq = total;
    DETECTED_BODIES = await detectWorkingBodies(imapConnection.imap, probeSeq);

    // Page through the mailbox using sequence numbers (contiguous 1..total)
    sendProgress({
      stage: 'downloading',
      message: `Downloading ${total} emails in chunks...`,
      total,
      current: 0
    });

    const PAGE = 200; // tune up later if stable
    const results = [];
    let processed = 0;

    for (let start = 1; start <= total; start += PAGE) {
      const end = Math.min(start + PAGE - 1, total);

      // Robust fetch for this seq range; splits on failures if needed
      const items = await seqFetchRangeRobust(imapConnection.imap, start, end, DETECTED_BODIES);

      for (const item of items) {
        try {
          const uid = item.attributes?.uid;

          // Accept whatever bodies we asked for in DETECTED_BODIES
          const whole = item.parts.find(p => {
            const w = (p.which || '').toUpperCase();
            // Support RFC822 / BODY[] / BODY.PEEK[] / '' (empty-string shortcut some servers return)
            return w === 'RFC822' || w === 'BODY[]' || w === 'BODY.PEEK[]' || w === '';
          });

          if (!whole || !whole.body) continue;

          const rawBuffer = Buffer.isBuffer(whole.body)
            ? whole.body
            : Buffer.from(coerceText(whole.body), 'utf8');

          const parsed = await simpleParser(rawBuffer);

          results.push({
            uid,
            from: parsed.from?.text || 'Unknown',
            fromEmail: parsed.from?.value?.[0]?.address || 'unknown@unknown.com',
            to: parsed.to?.text || '',
            subject: parsed.subject || '(No Subject)',
            date: parsed.date || new Date(),
            text: (parsed.text || '').slice(0, 500),
            textFull: parsed.text || '',
            html: '' // keep HTML out of UI for safety
          });
        } catch (e) {
          log('Parse error (seq page):', e.message);
        }
      }

      // Progress based on sequence numbers processed
      processed = end;
      sendProgress({
        stage: 'downloading',
        message: `Downloaded ${processed} of ${total} emails...`,
        total,
        current: processed
      });
    }

    cachedEmails = results;
    sendProgress({ stage: 'complete', message: `Loaded ${results.length} emails`, total, current: total });
    log('Emails parsed:', results.length);

    return res.json({ success: true, emails: results, cached: false });
  } catch (error) {
    sendProgress({ stage: 'error', message: error.message });
    log('Fetch error:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});


/* --------------------------------- Delete (UID) -------------------------------- */
app.post('/api/delete', async (req, res) => {
  try {
    if (!imapConnection) {
      return res.status(400).json({ success: false, error: 'Not connected to IMAP server' });
    }

    let { uids } = req.body;
    if (!Array.isArray(uids) || uids.length === 0) {
      return res.status(400).json({ success: false, error: 'No UIDs provided' });
    }

    uids = uids.map(u => parseInt(u, 10)).filter(Number.isFinite);
    log('DELETE start. Count =', uids.length);

    await imapConnection.openBox('INBOX', { readOnly: false });
    log('DELETE box opened read-write');

    // conservative chunking to avoid long UID STORE args
    const CHUNK_SIZE = 300;
    const chunks = chunkArray(uids, CHUNK_SIZE);

    for (const chunk of chunks) {
      await imapConnection.addFlags(chunk, '\\Deleted'); // imap-simple -> UID STORE
      log('DELETE flags added for chunk size', chunk.length);
    }

    await expungeAsync(imapConnection.imap);
    log('DELETE expunge complete');

    // prune cache
    const delset = new Set(uids);
    const before = cachedEmails.length;
    cachedEmails = cachedEmails.filter(e => !delset.has(e.uid));
    const after = cachedEmails.length;
    log('DELETE cache pruned. Before:', before, 'After:', after);

    res.json({ success: true, message: `Deleted ${uids.length} email(s)` });
  } catch (error) {
    log('DELETE error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/* ------------------------------- Start Server ------------------------------ */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => log(`Email client running on http://localhost:${PORT}`));
