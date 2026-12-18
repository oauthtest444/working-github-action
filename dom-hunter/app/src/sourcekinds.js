'use strict';

// Sources a user can control directly from outside the page (URL or a
// cross-origin message). Cookie/storage/window.name/referrer/router/response
// values are written by the page itself and are self-XSS, not attacker input.
const DIRECT_SOURCE_KINDS = new Set(['query', 'hash', 'path', 'url', 'postmessage']);
const PARAM_SOURCE_KINDS = new Set(['query', 'hash', 'path']);

function isDirectSourceKind(kind) {
  return DIRECT_SOURCE_KINDS.has(String(kind || ''));
}

function isParamSourceKind(kind) {
  return PARAM_SOURCE_KINDS.has(String(kind || ''));
}

module.exports = { DIRECT_SOURCE_KINDS, PARAM_SOURCE_KINDS, isDirectSourceKind, isParamSourceKind };
