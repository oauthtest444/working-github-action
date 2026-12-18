'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DEFAULTS = {
  discordWebhookUrl: '',
  discordNotify: true
};

function load() {
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { disk = {}; }
  const cfg = Object.assign({}, DEFAULTS, disk && typeof disk === 'object' ? disk : {});
  cfg.discordWebhookUrl = typeof cfg.discordWebhookUrl === 'string' ? cfg.discordWebhookUrl.trim() : '';
  if (process.env.MSG_HUNTER_WEBHOOK) cfg.discordWebhookUrl = String(process.env.MSG_HUNTER_WEBHOOK).trim();
  if (process.env.MSG_HUNTER_DISCORD_NOTIFY === '0') cfg.discordNotify = false;
  cfg.discordNotify = cfg.discordNotify !== false;
  cfg.configPath = CONFIG_PATH;
  return cfg;
}

module.exports = { load, DEFAULTS, CONFIG_PATH };
