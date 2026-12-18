'use strict';

/*
 * Discord notifier for confirmed msg-hunter findings.
 *
 * The message intentionally contains only two things: the full route URL and
 * the minimal postMessage payload. No finding IDs, hosts, types or extra
 * metadata are added to the Discord message.
 */

const https = require('https');
const { URL } = require('url');

const MAX_CONTENT = 2000;
const FENCE_OVERHEAD = 8; // ```\n + \n```

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function splitText(text, max) {
  const out = [];
  let rest = String(text == null ? '' : text);
  if (!rest) return out;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max * 0.55)) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}

function fenced(text) {
  return '```\n' + text + '\n```';
}

function buildMessages(route, payload) {
  const url = String(route == null ? '' : route).trim();
  const body = String(payload == null ? '' : payload);
  const messages = [];
  if (!url && !body) return messages;

  if (!body) {
    for (const part of splitText(url, MAX_CONTENT)) messages.push({ content: part });
    return messages;
  }

  const urlParts = splitText(url, MAX_CONTENT);
  const payloadParts = splitText(body, MAX_CONTENT - FENCE_OVERHEAD);
  let urlIndex = 0;
  let payloadIndex = 0;

  while (urlIndex < urlParts.length || payloadIndex < payloadParts.length) {
    let content = '';
    if (urlIndex < urlParts.length) {
      content = urlParts[urlIndex++];
    }
    if (payloadIndex < payloadParts.length) {
      const block = fenced(payloadParts[payloadIndex]);
      if (!content) {
        content = block;
        payloadIndex++;
      } else if (content.length + 2 + block.length <= MAX_CONTENT) {
        content += '\n\n' + block;
        payloadIndex++;
      }
    }
    if (!content) break;
    messages.push({ content: content });
  }
  return messages;
}

function post(webhookUrl, payload) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(webhookUrl)); } catch (e) {
      return resolve({ ok: false, status: 0, detail: 'invalid webhook URL' });
    }
    if (u.protocol !== 'https:') return resolve({ ok: false, status: 0, detail: 'webhook must be https' });
    const body = Buffer.from(JSON.stringify(payload));
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search + (u.search ? '&' : '?') + 'wait=true',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'user-agent': 'msg-hunter/0.1'
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 4000) data = data.slice(0, 4000); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) {}
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve({ ok: true, status: res.statusCode, detail: '' });
        }
        resolve({
          ok: false,
          status: res.statusCode,
          retryAfter: json && Number(json.retry_after) || 0,
          detail: 'HTTP ' + res.statusCode + (json && json.message ? ' ' + json.message : '')
        });
      });
    });
    req.on('error', (e) => resolve({ ok: false, status: 0, detail: e.message }));
    req.setTimeout(12000, () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

async function sendMessages(webhookUrl, messages) {
  for (let i = 0; i < messages.length; i++) {
    let r = await post(webhookUrl, {
      content: messages[i].content,
      allowed_mentions: { parse: [] }
    });
    if (!r.ok && r.status === 429) {
      const wait = Math.min(5000, Math.max(500, (r.retryAfter || 1) * 1000));
      await sleep(wait);
      r = await post(webhookUrl, {
        content: messages[i].content,
        allowed_mentions: { parse: [] }
      });
    }
    if (!r.ok) return r;
    if (messages.length > 1) await sleep(250);
  }
  return { ok: true, status: 204, detail: '' };
}

async function notifyFinding(finding, cfg, log) {
  const lg = typeof log === 'function' ? log : function () {};
  const url = cfg && cfg.discordWebhookUrl ? String(cfg.discordWebhookUrl).trim() : '';
  if (!cfg || cfg.discordNotify === false || !url) {
    return { ok: false, skipped: true, detail: 'discord notifications disabled' };
  }
  const messages = buildMessages(finding.route, finding.payload);
  if (!messages.length) return { ok: false, skipped: true, detail: 'empty finding' };
  const r = await sendMessages(url, messages);
  if (!r.ok) lg('discord failed: ' + (finding.code || finding.id || '?') + ' — ' + (r.detail || 'unknown error'));
  return r;
}

module.exports = { notifyFinding, buildMessages, splitText };
