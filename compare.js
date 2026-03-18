#!/usr/bin/env node
import { createReadStream, statSync } from 'fs';
import { readdir } from 'fs/promises';
import { createInterface } from 'readline';
import { join, basename } from 'path';
import { homedir } from 'os';
import { checkbox } from '@inquirer/prompts';

const PROJECTS_DIR = join(homedir(), '.claude', 'projects');

async function* readLines(filePath) {
  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim()) yield line;
  }
}

function parseEntry(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text' && part.text?.trim()) return part.text.trim();
    }
  }
  return null;
}

async function quickScan(filePath) {
  let firstUserMsg = null;
  let startTime = null;
  let count = 0;

  for await (const line of readLines(filePath)) {
    const obj = parseEntry(line);
    if (!obj) continue;
    count++;

    if (!startTime && obj.timestamp) startTime = obj.timestamp;

    if (!firstUserMsg && obj.type === 'user' && obj.message?.role === 'user') {
      const text = extractText(obj.message.content);
      if (text && !text.startsWith('[Request interrupted') && !text.startsWith('[tool_result')) {
        firstUserMsg = text.replace(/\n/g, ' ').slice(0, 80);
      }
    }

    if (count > 30 && firstUserMsg) break;
  }

  return { firstUserMsg, startTime };
}

async function fullAnalyze(filePath) {
  let startTime = null;
  let endTime = null;
  let userMsgs = 0;
  let assistantTurns = 0;
  let firstUserMsg = null;
  const models = new Set();
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  // Track assistant message IDs to avoid double-counting streaming chunks
  const seenAssistantIds = new Set();

  for await (const line of readLines(filePath)) {
    const obj = parseEntry(line);
    if (!obj) continue;

    if (obj.timestamp) {
      if (!startTime) startTime = obj.timestamp;
      endTime = obj.timestamp;
    }

    if (obj.type === 'user' && obj.message?.role === 'user') {
      // Skip tool results
      const content = obj.message.content;
      const isToolResult = Array.isArray(content) && content.every(p => p?.type === 'tool_result');
      if (!isToolResult) {
        userMsgs++;
        if (!firstUserMsg) {
          const text = extractText(obj.message.content);
          if (text && !text.startsWith('[Request interrupted')) {
            firstUserMsg = text.replace(/\n/g, ' ').slice(0, 100);
          }
        }
      }
    }

    if (obj.type === 'assistant' && obj.message?.role === 'assistant') {
      const msgId = obj.message?.id;
      const isNew = !msgId || !seenAssistantIds.has(msgId);

      if (msgId) seenAssistantIds.add(msgId);

      if (isNew) {
        assistantTurns++;
        const model = obj.message?.model;
        if (model) models.add(model);

        const u = obj.message?.usage;
        if (u) {
          for (const k of Object.keys(usage)) {
            usage[k] += u[k] || 0;
          }
        }
      }
    }
  }

  return { startTime, endTime, userMsgs, assistantTurns, firstUserMsg, models: [...models], usage };
}

function formatDuration(ms) {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function fmtNum(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function col(str, width) {
  str = String(str ?? '');
  if (str.length > width) str = str.slice(0, width - 1) + '…';
  return str.padEnd(width);
}

function slugToProject(slug) {
  // e.g. "-home-bturtle-Code-club_med-cmi" -> "Code/club_med/cmi"
  return slug
    .replace(/^-home-[^-]+-/, '')
    .replace(/-/g, '/')
    || 'home';
}

async function main() {
  process.stdout.write('Scanning conversations...\r');

  const projectDirs = await readdir(PROJECTS_DIR);
  const conversations = [];

  for (const slug of projectDirs) {
    const projectPath = join(PROJECTS_DIR, slug);
    let files;
    try { files = await readdir(projectPath); } catch { continue; }

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const filePath = join(projectPath, file);
      let size;
      try { size = statSync(filePath).size; } catch { continue; }
      if (size < 200) continue;

      const { firstUserMsg, startTime } = await quickScan(filePath);
      const project = slugToProject(slug);
      const dateStr = startTime ? new Date(startTime).toLocaleDateString('fr-FR') : '?';
      const title = firstUserMsg || basename(file, '.jsonl');

      conversations.push({
        name: `[${dateStr}] ${project} — ${title}`,
        value: filePath,
        startTime,
      });
    }
  }

  if (conversations.length === 0) {
    console.error('No conversations found in', PROJECTS_DIR);
    process.exit(1);
  }

  conversations.sort((a, b) => (b.startTime ?? '').localeCompare(a.startTime ?? ''));

  console.log(`Found ${conversations.length} conversations.        `);

  const selected = await checkbox({
    message: 'Select conversations to compare (space = select, enter = confirm):',
    choices: conversations,
    pageSize: 20,
    validate: (v) => v.length >= 2 ? true : 'Select at least 2 conversations',
  });

  if (selected.length < 2) {
    console.log('Need at least 2 conversations.');
    process.exit(0);
  }

  console.log('\nAnalyzing...');
  const analyses = await Promise.all(selected.map(fullAnalyze));

  // ─── Render table ────────────────────────────────────────────────────────────
  const N = analyses.length;
  const LABEL_W = 22;
  const DATA_W = Math.max(20, Math.floor((process.stdout.columns - LABEL_W - (N + 1) * 3) / N));
  const totalW = LABEL_W + N * (DATA_W + 3) + 3;

  const div = () => console.log('├' + '─'.repeat(LABEL_W) + ('┼' + '─'.repeat(DATA_W + 2)).repeat(N) + '┤');
  const row = (label, ...values) => {
    const cells = values.map(v => col(v, DATA_W));
    console.log('│' + col(label, LABEL_W) + '│' + cells.map(c => ' ' + c + ' ').join('│') + '│');
  };

  console.log('');
  console.log('┌' + '─'.repeat(totalW - 2) + '┐');
  const title = ' CONVERSATION COMPARISON ';
  const titlePad = Math.floor((totalW - 2 - title.length) / 2);
  console.log('│' + ' '.repeat(titlePad) + title + ' '.repeat(totalW - 2 - titlePad - title.length) + '│');
  console.log('├' + '─'.repeat(LABEL_W) + ('┬' + '─'.repeat(DATA_W + 2)).repeat(N) + '┤');

  row('', ...analyses.map((_, i) => `Conv ${i + 1}`));
  div();

  row('Topic', ...analyses.map(a => a.firstUserMsg || 'N/A'));
  div();

  row('Project', ...selected.map(p => {
    const slug = p.replace(PROJECTS_DIR + '/', '').split('/')[0];
    return slugToProject(slug);
  }));
  row('Date', ...analyses.map(a => a.startTime ? new Date(a.startTime).toLocaleString() : 'N/A'));
  row('Duration', ...analyses.map(a =>
    a.startTime && a.endTime
      ? formatDuration(new Date(a.endTime) - new Date(a.startTime))
      : 'N/A'
  ));
  div();

  row('User messages', ...analyses.map(a => String(a.userMsgs)));
  row('Assistant turns', ...analyses.map(a => String(a.assistantTurns)));
  div();

  row('Input tokens', ...analyses.map(a => fmtNum(a.usage.input_tokens)));
  row('Output tokens', ...analyses.map(a => fmtNum(a.usage.output_tokens)));
  row('Cache created', ...analyses.map(a => fmtNum(a.usage.cache_creation_input_tokens)));
  row('Cache read', ...analyses.map(a => fmtNum(a.usage.cache_read_input_tokens)));

  // Approx cost in $: input+cache_create at $3/M, output at $15/M, cache_read at $0.30/M
  const cost = (a) => {
    const inp = (a.usage.input_tokens + a.usage.cache_creation_input_tokens) * 3 / 1_000_000;
    const out = a.usage.output_tokens * 15 / 1_000_000;
    const cr = a.usage.cache_read_input_tokens * 0.30 / 1_000_000;
    return '$' + (inp + out + cr).toFixed(3);
  };
  div();
  row('Est. cost (Sonnet)', ...analyses.map(cost));
  row('Model(s)', ...analyses.map(a => a.models.join(', ') || 'N/A'));

  console.log('└' + '─'.repeat(LABEL_W) + ('┴' + '─'.repeat(DATA_W + 2)).repeat(N) + '┘');
  console.log('');
}

main().catch((err) => {
  if (err.name === 'ExitPromptError') process.exit(0);
  console.error(err);
  process.exit(1);
});
