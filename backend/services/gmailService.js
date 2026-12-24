const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GMAIL_SEND_URL = `${GMAIL_API_BASE}/messages/send`;

let cachedAccessToken = null;
let cachedAccessTokenExpiry = 0;

function stripNewlines(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeHeaderValue(value) {
  const clean = stripNewlines(value);
  return /^[\x20-\x7E]*$/.test(clean)
    ? clean
    : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function toBase64Lines(value) {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
}

/** Wraps an already-encoded base64 string to 76-character MIME lines. */
function wrapBase64(value) {
  return String(value || '').replace(/(.{76})/g, '$1\r\n');
}

/** Keeps attachment filenames safe inside a MIME header. */
function safeFilename(value) {
  return stripNewlines(value)
    .replace(/["\\]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .slice(0, 180) || 'attachment';
}

function safeMimeType(value) {
  const clean = stripNewlines(value);
  return /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(clean)
    ? clean
    : 'application/octet-stream';
}

/** Header values must stay on one physical line. */
function headerValue(message, name) {
  const target = String(name).toLowerCase();
  const headers = message?.payload?.headers || [];
  const header = headers.find(
    (item) => String(item.name || '').toLowerCase() === target
  );

  return stripNewlines(header ? header.value : '');
}

/** Normalizes an RFC 822 Message-ID so it can be used in reply headers. */
function normalizeMessageId(value) {
  const clean = String(value || '')
    .replace(/[\r\n]/g, '')
    .replace(/^</, '')
    .replace(/>$/, '')
    .trim();

  return clean ? `<${clean}>` : '';
}

/** Folds a long References header so it stays within RFC line limits. */
function foldHeader(name, values) {
  const items = values.filter(Boolean);

  if (items.length === 0) {
    return [];
  }

  const lines = [];
  let current = `${name}:`;

  for (const item of items) {
    if (current.length + item.length + 1 > 76 && current !== `${name}:`) {
      lines.push(current);
      current = ` ${item}`;
    } else {
      current += ` ${item}`;
    }
  }

  lines.push(current);

  return lines;
}

function buildRawMessage({
  from,
  to,
  subject,
  text,
  html,
  inReplyTo = '',
  references = [],
  attachments = [],
}) {
  const altBoundary = `cfr_alt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const mixedBoundary = `cfr_mix_${Date.now()}_${Math.random().toString(36).slice(2)}`;

  const bodyPart = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Lines(text || ''),
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Lines(html || text || ''),
    `--${altBoundary}--`,
    '',
  ];

  const headers = [
    `From: ${from}`,
    `To: ${stripNewlines(to)}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...foldHeader('References', references),
    'MIME-Version: 1.0',
  ];

  let lines;

  if (attachments.length > 0) {
    lines = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
      '',
      `--${mixedBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      ...bodyPart,
      ...attachments.flatMap((attachment) => [
        `--${mixedBoundary}`,
        `Content-Type: ${safeMimeType(attachment.mimeType)}; name="${safeFilename(attachment.filename)}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${safeFilename(attachment.filename)}"`,
        '',
        wrapBase64(attachment.contentBase64),
      ]),
      `--${mixedBoundary}--`,
      '',
    ];
  } else {
    lines = [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      ...bodyPart,
    ];
  }

  // Gmail's API requires base64url without "=" padding.
  return Buffer.from(lines.join('\r\n'), 'utf8')
    .toString('base64url')
    .replace(/=+$/, '');
}

async function readResponseBody(response) {
  const rawText = await response.text().catch((error) => {
    console.error('[GMAIL] Failed to read response body:', error);
    return '';
  });

  let data = {};
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { raw: rawText };
    }
  }

  return { data, rawText };
}

function getConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      'Gmail API is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN.'
    );
  }

  return { clientId, clientSecret, refreshToken };
}

async function getAccessToken() {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiry) {
    console.log('[GMAIL] Using cached access token');
    return cachedAccessToken;
  }

  const { clientId, clientSecret, refreshToken } = getConfig();

  console.log('[GMAIL] Refreshing access token via GOOGLE_REFRESH_TOKEN');

  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
  } catch (error) {
    console.error('[GMAIL] Token refresh network error:', error);
    throw error;
  }

  const { data, rawText } = await readResponseBody(response);

  if (!response.ok || !data.access_token) {
    console.error(
      `[GMAIL] Token refresh failed HTTP ${response.status}:`,
      rawText || '(empty body)'
    );
    const reason = data.error_description || data.error || `HTTP ${response.status}`;
    throw new Error(`Gmail token refresh failed: ${reason}`);
  }

  console.log(
    `[GMAIL] Token refresh HTTP ${response.status} succeeded (expires_in=${data.expires_in || 'unknown'})`
  );

  cachedAccessToken = data.access_token;
  const expiresIn = Number(data.expires_in) || 3600;
  cachedAccessTokenExpiry = Date.now() + Math.max(expiresIn - 60, 0) * 1000;

  console.log(`[GMAIL] Access token refreshed, expires in ${expiresIn}s`);

  return cachedAccessToken;
}

async function sendEmail({
  to,
  subject = '',
  text = '',
  html,
  threadId = '',
  inReplyTo = '',
  references = [],
  attachments = [],
}) {
  if (!to) {
    throw new Error('Missing email recipient');
  }

  const senderAddress = process.env.GMAIL_SENDER || process.env.EMAIL_USER;
  if (!senderAddress) {
    throw new Error('Set GMAIL_SENDER (or EMAIL_USER) to the Gmail address that sends mail.');
  }

  const senderName = process.env.GMAIL_SENDER_NAME || 'Canadian Fitness Repair';
  const replyThreadId = stripNewlines(threadId);
  const replyMessageId = normalizeMessageId(inReplyTo);
  const replyReferences = [...new Set(references.map(normalizeMessageId).filter(Boolean))];
  const raw = buildRawMessage({
    from: `"${stripNewlines(senderName)}" <${stripNewlines(senderAddress)}>`,
    to,
    subject,
    text,
    html: html || text,
    inReplyTo: replyMessageId,
    references: replyReferences,
    attachments,
  });

  console.log(
    `[GMAIL] Prepared message (raw length ${raw.length}) from "${senderName} <${senderAddress}>" to "${to}" subject "${subject}"` +
      (replyThreadId ? ` in thread ${replyThreadId}` : '') +
      (replyMessageId ? ` replying to ${replyMessageId}` : '') +
      (attachments.length > 0
        ? ` with ${attachments.length} attachment(s): ${attachments
            .map((attachment) => attachment.filename)
            .join(', ')}`
        : '')
  );

  console.log(
    `[GMAIL] Reply headers In-Reply-To=${replyMessageId || '(none)'} References=${replyReferences.join(' ') || '(none)'}`
  );

  const accessToken = await getAccessToken();

  console.log(`[GMAIL] POST ${GMAIL_SEND_URL}`);

  async function postMessage(payload) {
    let response;
    try {
      response = await fetch(GMAIL_SEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      console.error('[GMAIL] Gmail API network error:', error);
      throw error;
    }

    const parsed = await readResponseBody(response);
    return { response, ...parsed };
  }

  const { response, data, rawText } = await postMessage(
    replyThreadId ? { raw, threadId: replyThreadId } : { raw }
  );

  console.log(
    `[GMAIL] Gmail API response HTTP ${response.status} ${response.statusText}:`,
    rawText || '(empty body)'
  );

  if (!response.ok) {
    console.error('[GMAIL] Gmail API error response:', JSON.stringify(data, null, 2));
    const reason = data.error?.message || `HTTP ${response.status}`;

    if (replyThreadId) {
      // Never retry without the thread id. That silently starts a new Gmail
      // conversation, which is the exact bug threaded replies must avoid.
      console.error(
        `[GMAIL] Refusing to fall back to a new thread after thread ${replyThreadId} failed`
      );
      throw new Error(
        `Gmail could not send into thread ${replyThreadId} (${reason}).`
      );
    }

    throw new Error(`Gmail send failed: ${reason}`);
  }

  console.log(
    `[GMAIL] Email sent. id=${data.id || 'unknown'} threadId=${data.threadId || 'unknown'}`
  );

  return data;
}

/**
 * Reads the Message-ID/Subject headers of a thread so the next outbound
 * message can be threaded in Gmail and in the customer's mail client.
 */
async function replyContextForThread(threadId) {
  if (!threadId) {
    return { exists: false, inReplyTo: '', references: [], subject: '' };
  }

  try {
    const thread = await gmailGet(`/threads/${encodeURIComponent(threadId)}`, {
      format: 'metadata',
      metadataHeaders: ['Message-ID', 'Subject', 'From', 'Date'],
    });
    const messages = [...(thread?.messages || [])].sort(
      (a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0)
    );

    const identifiers = [];
    for (const message of messages) {
      const identifier = normalizeMessageId(headerValue(message, 'Message-ID'));
      if (identifier && !identifiers.includes(identifier)) {
        identifiers.push(identifier);
      }
    }

    const oldest = messages[0];

    return {
      exists: true,
      inReplyTo: identifiers[identifiers.length - 1] || '',
      references: identifiers.slice(-20),
      // The oldest message carries the conversation's original subject. Newest
      // replies may already include a template subject that split a thread.
      subject: oldest ? headerValue(oldest, 'Subject') : '',
    };
  } catch (error) {
    console.warn(
      `[GMAIL] Could not read thread ${threadId} headers:`,
      error.message || error
    );
    return {
      exists: error.status !== 404,
      inReplyTo: '',
      references: [],
      subject: '',
    };
  }
}

/**
 * Finds the newest Gmail thread that already contains mail to or from an
 * address. Used for leads and older records that have no thread id stored, so
 * a reply can still join the customer's existing conversation instead of
 * starting a new one.
 */
async function threadIdForAddress(address) {
  const clean = stripNewlines(address);

  if (!clean) {
    return '';
  }

  try {
    // Only the newest handful of messages are needed to find the live thread.
    // Fetching metadata for a whole mailbox would burn the Gmail quota.
    const ids = await searchMessageIds(`from:${clean} OR to:${clean}`, {
      maxResults: 10,
    });

    if (ids.length === 0) {
      return '';
    }

    const messages = (
      await Promise.all(
        ids.slice(0, 10).map((id) =>
          fetchMessageMetadata(id).catch(() => null)
        )
      )
    ).filter(Boolean);

    let newest = null;

    for (const message of messages) {
      if (!message.threadId) {
        continue;
      }

      if (
        !newest ||
        Number(message.internalDate || 0) > Number(newest.internalDate || 0)
      ) {
        newest = message;
      }
    }

    return newest?.threadId || '';
  } catch (error) {
    console.warn(
      `[GMAIL] Could not find an existing thread for ${clean}:`,
      error.message || error
    );
    return '';
  }
}

async function gmailGet(endpoint, params = {}) {
  const accessToken = await getAccessToken();
  const url = new URL(`${GMAIL_API_BASE}${endpoint}`);

  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        url.searchParams.append(key, String(item));
      }
    } else if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  let response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (error) {
    console.error(`[GMAIL] GET ${endpoint} network error:`, error);
    throw error;
  }

  const { data, rawText } = await readResponseBody(response);

  if (!response.ok) {
    console.error(
      `[GMAIL] GET ${endpoint} failed HTTP ${response.status}:`,
      rawText || '(empty body)'
    );
    const reason = data.error?.message || `HTTP ${response.status}`;
    const error = new Error(`Gmail API ${endpoint} failed: ${reason}`);
    error.status = response.status;
    throw error;
  }

  return data;
}

async function listHistoryMessageIds(historyId) {
  const ids = [];
  const seen = new Set();
  let pageToken = '';

  do {
    const page = await gmailGet('/history', {
      startHistoryId: historyId,
      historyTypes: 'messageAdded',
      maxResults: 100,
      pageToken,
    });

    for (const record of page.history || []) {
      for (const added of record.messagesAdded || []) {
        const id = added.message?.id;
        if (id && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }

    pageToken = page.nextPageToken || '';
  } while (pageToken && ids.length < 50);

  return ids;
}

async function fetchNewestMessage(messageIds) {
  if (!messageIds.length) {
    return null;
  }

  // A single notification normally covers one message; cap the fan-out in
  // case a burst of mail arrived in the same history window.
  const messages = await Promise.all(
    messageIds.slice(-10).map((id) => gmailGet(`/messages/${id}`, { format: 'full' }))
  );

  messages.sort(
    (a, b) => Number(b.internalDate || 0) - Number(a.internalDate || 0)
  );

  return messages[0] || null;
}

/**
 * Returns the newest message (inbox or sent) associated with a Pub/Sub
 * historyId.
 *
 * Gmail's startHistoryId is exclusive, and the notification carries the new
 * mailbox historyId, so the lookup starts one step below it to include the
 * change that triggered the notification. If Gmail has already trimmed that
 * history range, fall back to the newest message; the webhook de-duplicates
 * by message id.
 */
async function fetchLatestMessageForHistory(historyId) {
  if (historyId) {
    let startId = String(historyId);

    try {
      const previous = (BigInt(historyId) - 1n).toString();
      if (!previous.startsWith('-')) {
        startId = previous;
      }
    } catch {
      // Non-numeric history ids are passed through unchanged.
    }

    try {
      const ids = await listHistoryMessageIds(startId);
      const message = await fetchNewestMessage(ids);
      if (message) {
        return message;
      }
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }

      console.warn(
        `[GMAIL] History ${startId} is no longer available; falling back to the newest message`
      );
    }
  }

  const latest = await gmailGet('/messages', { maxResults: 5 });

  return fetchNewestMessage((latest.messages || []).map((item) => item.id));
}

/**
 * Returns every new message in a Pub/Sub history window (bounded and sorted
 * oldest-first so replies are recorded in order). One unreadable message does
 * not drop the rest of the batch.
 */
async function fetchMessagesForHistory(
  historyId,
  { maxMessages = 20 } = {}
) {
  const cap = Math.max(
    1,
    Math.min(Number.isFinite(Number(maxMessages)) ? Number(maxMessages) : 20, 50)
  );
  let ids = [];

  if (historyId) {
    let startId = String(historyId);

    try {
      const previous = (BigInt(historyId) - 1n).toString();
      if (!previous.startsWith("-")) {
        startId = previous;
      }
    } catch {
      // Non-numeric history ids are passed through unchanged.
    }

    try {
      ids = await listHistoryMessageIds(startId);
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }

      console.warn(
        `[GMAIL] History ${startId} is no longer available; falling back to the newest messages`
      );
    }
  }

  if (ids.length > cap) {
    // listHistoryMessageIds walks oldest -> newest, so keep the newest slice.
    ids = ids.slice(-cap);
  }

  if (ids.length === 0) {
    const latest = await gmailGet("/messages", {
      maxResults: Math.min(cap, 10),
    });
    ids = (latest.messages || [])
      .map((item) => item.id)
      .filter(Boolean)
      .slice(0, cap);
  }

  const uniqueIds = [...new Set(ids)].slice(-cap);

  if (uniqueIds.length === 0) {
    return [];
  }

  const messages = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        return await gmailGet(`/messages/${id}`, { format: "full" });
      } catch (error) {
        console.warn(
          `[GMAIL] Could not fetch message ${id} from history batch:`,
          error?.status || error?.name || "error"
        );
        return null;
      }
    })
  );

  return messages
    .filter(Boolean)
    .sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0));
}

async function searchMessageIds(query, { maxResults = 100 } = {}) {
  const ids = [];
  const seen = new Set();
  let pageToken = '';

  do {
    const page = await gmailGet('/messages', {
      q: query,
      maxResults,
      pageToken,
    });

    for (const message of page.messages || []) {
      if (message.id && !seen.has(message.id)) {
        seen.add(message.id);
        ids.push(message.id);
      }

      if (ids.length >= maxResults) {
        break;
      }
    }

    pageToken =
      ids.length >= maxResults ? '' : page.nextPageToken || '';
  } while (pageToken);

  return ids;
}

async function fetchMessage(messageId) {
  return gmailGet(`/messages/${messageId}`, { format: 'full' });
}

async function fetchMessageMetadata(messageId) {
  return gmailGet(`/messages/${messageId}`, {
    format: 'metadata',
    metadataHeaders: ['Subject', 'From'],
  });
}

module.exports = {
  sendEmail,
  buildRawMessage,
  getAccessToken,
  fetchLatestMessageForHistory,
  fetchMessagesForHistory,
  searchMessageIds,
  fetchMessage,
  fetchMessageMetadata,
  replyContextForThread,
  threadIdForAddress,
};
