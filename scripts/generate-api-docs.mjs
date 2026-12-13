#!/usr/bin/env node
// C-21: extract from docs/knowledge/api-*.md (the EN originals) and the Chinese twins under docs/zh/knowledge/
// the structured API docs library. Single source of truth = the knowledge pages (the KB-API batch already did source grounding),
// generated output must not be hand-edited; the hover docs library and the kode-server embedded surface share the same source.
//
// Artifacts:
//   crates/kode-server/assets/api-docs.json   the kode-server embedded original (RPC/MCP surface)
//   src/generated/apiDocs.ts                  the TS mirror (hover surface; a parity test locks consistency)
//
// Usage:
//   node scripts/generate-api-docs.mjs            # generate/rewrite (deterministic)
//   node scripts/generate-api-docs.mjs --check    # verify content identity only (CI drift guard)
//
// Parsing semantics (the three member shapes of knowledge pages extracted uniformly):
//   1) Heading surface: `###/#### \`<signature>\` [*qualifier]` -- the signature must contain `.` or `(` (bare section
//      headings like `Callbacks`/`Attributes` are context only and produce no entries); group headings split entries on
//      ` / ` ` — `; summary = the first paragraph after the heading.
//   2) Table surface: column roles inferred from the header -- name column (Function/Name/API/Member/Method/
//      Callback/Attribute), signature column (Signature), semantics column (Semantics/Fires
//      when/Notes/...), grounding column (Registration/Grounding/Evidence). A signature column
//      containing `(` is a real signature (backfills the entry's signature); otherwise filled from the prose summary (in these
//      tables the "Signature" column is usually a description); deviation tables (having a Verdict/claim column, or whose
//      section is a deviation/3.7 comparison) and the References section produce no entries.
//   3) List surface: `- \`signature\` / \`signature\` — description` lines; lists inside a signature heading section are
//      that API's parameter descriptions and produce no entries (otherwise `- \`errorCode\` is ...` would record the
//      parameter name as an API).
//   token discipline: a token containing whitespace must be a real signature (`X.y(...)` or `name(...)`);
//      prose phrases/file names/dunders (`__x__`) are never accepted); backtick comma groups in the name column
//      (`\`a\`, \`b\`, \`c\`) become entries one by one; a bare name with kind=callback only matches the `onXxx`
//      lifecycle shape. owner/kind defaults come from the nearest h2/h3 heading; zh summaries align by entry key
//      (domain|owner|member) against the Chinese twin; missing ones stay empty (the render surface falls back to en),
//      no guessing, no invention. sourceRefs = first 3 from the grounding column/inline `path/file.cpp:line`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const args = process.argv.slice(2);
const checkOnly = args.includes('--check');

// page -> domain (base/cell surface hover prefers the script directory; other domains use the unique-hit fallback)
const PAGES = [
  { file: 'api-baseapp.md', domain: 'base' },
  { file: 'api-baseapp-entity.md', domain: 'base' },
  { file: 'api-cellapp.md', domain: 'cell' },
  { file: 'api-cellapp-entity.md', domain: 'cell' },
  { file: 'api-client.md', domain: 'client' },
  { file: 'api-bots.md', domain: 'bots' },
  { file: 'api-interfaces.md', domain: 'interfaces' },
  { file: 'api-loginapp-dbmgr-logger.md', domain: 'server' },
  { file: 'api-core-concepts.md', domain: 'core' }
];

const ESCAPED_PIPE = '\x00';
const SIGNATURE_TOKEN_RE = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)(\(.*)?$/s;
const CONSTANT_RE = /^[A-Z_][A-Z0-9_]*$/;
const PATH_REF_RE = /((?:kbe\/src\/)?(?:lib|server|client_lib)\/[a-z0-9_\/]+\.(?:cpp|h)):(\d+(?:-\d+)?)/g;
const BARE_REF_RE = /\b([a-z0-9_]+\.(?:cpp|h)):(\d+(?:-\d+)?)/gi;
// Chinese twins write the same role words in Chinese; without these the zh
// tables parse to zero entries and summaryZh never fills (hover falls back to
// `_(en)`). Deviation/coverage section titles are recognized in Chinese too,
// so zh deviation tables (its item/evidence columns) never leak into the library.
const NAME_HEADER_RE = /^(function|callback|attribute|member|method|api|name|entry|item|属性|函数|回调|成员|条目)/i;
const SIG_COL_RE = /^(signature|sig|签名)/i;
const SUM_HEADER_RE = /(semantics|description|fires?d? when|behavior|verified|notes|meaning|summary|purpose|trigger|actually does|source material|语义|说明|含义|行为|触发|时机|备注|描述|摘要|目的|结论)/i;
const REF_HEADER_RE = /(registration|impl|grounding|evidence|anchor|source|注册|证据|实现|锚)/i;
const SKIP_CONTEXT_RE = /(deviation|source material vs|references|coverage summary|open evidence|偏离|差异|偏差|参考|覆盖小结)/i;
const SKIP_HEADER_RE = /(verdict|claim)/i;

function unescapePipes(text) {
  return text.replaceAll('\\|', ESCAPED_PIPE);
}

function restoreAndClean(text) {
  return text.replaceAll(ESCAPED_PIPE, '|').replace(/\s+/g, ' ').trim();
}

function stripBackticks(text) {
  return text.replace(/`([^`]*)`/g, '$1');
}

/** Context (h2/h3 heading) -> {owner, kind} defaults */
function contextOwnerKind(title) {
  let owner = '';
  if (/proxy/i.test(title)) {
    owner = 'proxy';
  } else if (/\bentities\b|\bentity\b|witness|实体/i.test(title)) {
    owner = 'entity';
  // zh twin section titles carry the same roles written in Chinese; without these
  // the zh pages parse with owner='' and summaryZh never fills. Checked after the
  // entity branch (which also matches Chinese entity-role titles), so an
  // entity-role zh title still resolves to owner=entity.
  } else if (/KBEngine|module|function|member|portal|entry[- ]script|constant|error code|模块|函数|成员|回调|入口脚本|常量|错误码/i.test(title)) {
    owner = 'KBEngine';
  }
  let kind = '';
  if (/callback/i.test(title)) {
    kind = 'callback';
  } else if (/attribute/i.test(title)) {
    kind = 'attr';
  } else if (/constant|error code/i.test(title)) {
    kind = 'constant';
  }
  return { owner, kind };
}

/** Qualifier also matches full-width parentheses (Chinese twins write the qualifier inside full-width parens) */
function qualifierOf(text) {
  return ((text.match(/\*[（(]([^)）]*)[)）]\*/) || [])[1] || '').trim();
}

/** Split a piece of text (heading/name-column cell) into a list of signature tokens */
function extractTokens(text) {
  const backticked = [...text.matchAll(/`([^`]+)`/g)].map(m => m[1].trim()).filter(Boolean);
  const qualifier = qualifierOf(text.replace(/`[^`]+`/g, ''));
  if (backticked.length > 0) {
    return backticked.map(rawSig => ({ rawSig, qualifier }));
  }
  // no backticks: group on ` / ` ` — `, with the qualifier shape carried inside each group
  return text
    .split(/\s+[\/—]\s+/)
    .map(part => ({ rawSig: part.replace(/\*[（(][^)）]*[)）]\*/, '').trim(), qualifier: qualifierOf(part) }));
}

const CALLBACK_RE = /callback|回调/i;

/** token -> entry skeleton; unrecognizable tokens (prose/file names/dunders) return null */
function skeletonFromToken(rawSig, qualifier, context, kindHint = '') {
  if (CONSTANT_RE.test(rawSig)) {
    return { owner: 'constant', member: rawSig, kind: 'constant', signature: rawSig, qualifier };
  }
  // file names/cross-page references are not signatures (`basetypes.md`, `api-baseapp.md`, etc.)
  if (/\.(md|cpp|h|hpp|xml|py|json|txt|chm)$/i.test(rawSig)) {
    return null;
  }
  const sig = SIGNATURE_TOKEN_RE.exec(rawSig);
  if (sig) {
    const kind = CALLBACK_RE.test(qualifier)
      ? 'callback'
      : sig[3]
        ? 'method'
        : 'attr';
    // the `entities` dict row documents properties of the Entity objects in it, classified under the entity surface
    const owner = sig[1] === 'entities' ? 'entity' : sig[1];
    return { owner, member: sig[2], kind, signature: rawSig, qualifier };
  }
  // bare text with whitespace outside a trailing arg list is not a signature (prose cells like `watcher queries`
  // or `movement request handled by ...`); `name(arg, arg)` keeps its internal spaces and IS a signature
  // (createEntity(entityType, spaceID, ...), onCellAppData(key, value) — the old blanket \s reject dropped them all)
  const bare = /^([A-Za-z_]\w*)(\(.*\))?$/s.exec(rawSig);
  if (!bare || rawSig.includes('.')) {
    return null;
  }
  // dunder replica hooks (`__reduce_ex__`) are not user API surface
  if (/^__\w*_$/.test(rawSig)) {
    return null;
  }
  const owner = context.owner;
  if (!owner) {
    return null;
  }
  // kind default: qualifier callback > header role (callback/attribute) > section context >
  // method (bare-name lists in module function sections are recorded as methods)
  let kind = CALLBACK_RE.test(qualifier)
    ? 'callback'
    : (kindHint || context.kind || 'method');
  // bare-name callback only matches the `onXxx` lifecycle shape (parameter names/miscellany do not pose as callbacks)
  if (kind === 'callback' && !/^on[A-Z]/.test(bare[1])) {
    kind = 'method';
  }
  return { owner, member: bare[1], kind, signature: rawSig, qualifier };
}

function collectRefs(text, limit = 3) {
  const refs = [];
  const push = ref => {
    if (ref && !refs.includes(ref) && refs.length < limit) {
      refs.push(ref);
    }
  };
  PATH_REF_RE.lastIndex = 0;
  let m;
  while ((m = PATH_REF_RE.exec(text)) !== null) {
    push(`${m[1]}:${m[2]}`);
  }
  if (refs.length === 0) {
    BARE_REF_RE.lastIndex = 0;
    while ((m = BARE_REF_RE.exec(text)) !== null) {
      push(`${m[1]}:${m[2]}`);
    }
  }
  return refs;
}

/** Header row -> column roles (name/signature/semantics/grounding indexes); return null when the name column is unrecognizable.
 * A column may carry two roles (`Semantics & evidence`, registration/semantics): roles are collected independently, so the summary
 * and the grounding refs both come out of one cell instead of the ref pattern swallowing the summary. */
function tableRoles(headerCells) {
  const name = [];
  const sig = [];
  const sum = [];
  const ref = [];
  let kindHint = '';
  let kindCol = -1;
  headerCells.forEach((cell, index) => {
    const label = stripBackticks(cell).trim();
    // SIG wins over NAME ("Signature" also matches the name pattern's `signature` alternative)
    if (SIG_COL_RE.test(label)) {
      sig.push(index);
      return;
    }
    if (NAME_HEADER_RE.test(label)) {
      name.push(index);
      if (/^callback$/i.test(label)) {
        kindHint = 'callback';
      } else if (/^attribute$/i.test(label)) {
        kindHint = 'attr';
      }
    }
    if (REF_HEADER_RE.test(label)) {
      ref.push(index);
    }
    if (SUM_HEADER_RE.test(label)) {
      sum.push(index);
    }
    // Kind column: the per-row cell text carries the entry kind ("callback", "attribute, read-only", ...)
    if (/^(kind|类别)$/i.test(label)) {
      kindCol = index;
    }
  });
  if (name.length === 0) {
    return null;
  }
  return { name, sig, sum, ref, kindHint, kindCol };
}

/** Per-row kind cell text -> kind hint (bots face writes the Kind column as a per-row value, not a header role) */
function kindFromCellText(text) {
  if (/callback|回调/i.test(text)) {
    return 'callback';
  }
  if (/attribute|属性/i.test(text)) {
    return 'attr';
  }
  if (/constant|常量/i.test(text)) {
    return 'constant';
  }
  return '';
}

function splitTableRow(line) {
  return unescapePipes(line.trim())
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(restoreAndClean);
}

/**
 * Parse one page -> Map<entryKey, entry> (with summary; without zh).
 * priority: heading(3) > table(2) > bullet(1); an existing higher priority is not overwritten.
 */
function parsePage(filePath) {
  // Normalize CRLF first: on Windows checkouts (core.autocrlf=true) the pages
  // arrive with \r\n, and the heading regexes below anchor $ against a line
  // that must not end in \r (JS `.` does not match \r) — without this the whole
  // page parses to zero heading entries.
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const entries = new Map();
  let context = { owner: '', kind: '' };
  let skipSection = false;
  let pendingHeading = null; // heading entries with first-paragraph summaries such as {skeletons, startLine}
  let sigHeadingSection = false; // the current h3/h4 is a signature heading -> the list inside it is parameter descriptions

  const keyOf = e => `${e.domain}|${e.owner}|${e.member}`;

  const put = (skeleton, summary, refs, priority, page) => {
    if (!skeleton || !skeleton.member) {
      return;
    }
    const entry = {
      member: skeleton.member,
      owner: skeleton.owner,
      domain: page.domain,
      kind: skeleton.kind,
      signature: skeleton.signature,
      qualifier: skeleton.qualifier,
      summaryEn: summary.slice(0, 600),
      summaryZh: '',
      sourceRefs: refs,
      page: page.file.replace(/\.md$/, '')
    };
    const key = keyOf(entry);
    const existing = entries.get(key);
    if (!existing) {
      entries.set(key, { ...entry, priority });
      return;
    }
    if (existing.priority < priority) {
      entries.set(key, { ...entry, priority });
    } else if (existing.priority === priority) {
      // same priority: signature with params > callback annotation > first come first served
      const betterSig = !existing.signature.includes('(') && entry.signature.includes('(');
      const betterKind = existing.kind !== 'callback' && entry.kind === 'callback';
      const betterSummary = existing.summaryEn === '' && entry.summaryEn !== '';
      if (betterSig || betterKind || betterSummary) {
        entries.set(key, { ...entry, priority });
      }
    }
  };

  const page = { file: path.basename(filePath), domain: PAGES.find(p => p.file === path.basename(filePath))?.domain ?? '' };

  let tableRolesCache = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    const h2 = /^## (.+)$/.exec(line);
    const h3 = /^### (.+)$/.exec(line);
    const h4 = /^#### (.+)$/.exec(line);
    if (h2) {
      context = contextOwnerKind(h2[1]);
      skipSection = SKIP_CONTEXT_RE.test(h2[1]);
      pendingHeading = null;
      sigHeadingSection = false;
      tableRolesCache = null;
      continue;
    }
    if (h3 || h4) {
      const title = (h3 || h4)[1].trim();
      const sub = contextOwnerKind(title);
      context = { owner: sub.owner || context.owner, kind: sub.kind || context.kind };
      skipSection = SKIP_CONTEXT_RE.test(title);
      tableRolesCache = null;
      // h3/h4 backtick signature heading -> a heading-surface entry; bare section headings (`Callbacks` etc.) are only
      // a context switch and produce no entries
      const skeletons = extractTokens(title)
        .map(t => skeletonFromToken(t.rawSig, t.qualifier, context))
        .filter(s => s && /[.(]/.test(s.signature));
      if (skeletons.length > 0) {
        pendingHeading = { skeletons, startLine: i + 1 };
        sigHeadingSection = true;
      } else {
        pendingHeading = null;
        sigHeadingSection = false;
      }
      continue;
    }

    if (skipSection) {
      continue;
    }

    // summary of a heading-anchored item: earliest non-blank paragraph after that title (stops at the next title)
    if (pendingHeading) {
      const trimmed = line.trim();
      if (trimmed === '') {
        if (pendingHeading.bodyStarted) {
          pendingHeading = null; // first paragraph already collected; later paragraphs are not attached
        }
        continue;
      }
      const body = collectBodyUntilNextHeading(lines, pendingHeading.startLine);
      const blocks = body.split(/\n\s*\n/).map(b => restoreAndClean(stripBackticks(b))).filter(Boolean);
      const summary = blocks.length > 0 ? blocks[0] : '';
      const refs = collectRefs(body);
      for (const skeleton of pendingHeading.skeletons) {
        put(skeleton, summary, refs, 3, page);
      }
      pendingHeading = null;
      continue;
    }

    // table row
    if (line.trim().startsWith('|')) {
      const cells = splitTableRow(line);
      if (cells.every(c => /^:?-{2,}:?$/.test(c))) {
        continue; // separator row
      }
      if (!tableRolesCache) {
        const roles = tableRoles(cells);
        // deviation tables (Verdict/claim columns) and pure layout tables produce no entries
        tableRolesCache = roles && !cells.some(c => SKIP_HEADER_RE.test(stripBackticks(c)))
          ? roles
          : { skip: true };
        continue; // the header row itself produces no entry
      }
      if (tableRolesCache.skip) {
        continue;
      }
      const roles = tableRolesCache;
      const nameText = restoreAndClean(roles.name.map(idx => cells[idx] || '').join(' '));
      const sigText = restoreAndClean(stripBackticks(roles.sig.map(idx => cells[idx] || '').join(' ')));
      const summary = restoreAndClean(stripBackticks(roles.sum.map(idx => cells[idx] || '').join(' '))).replaceAll('`', '');
      const refs = collectRefs(restoreAndClean(roles.ref.map(idx => cells[idx] || '').join(' ')));
      // per-row Kind column overrides the header-level hint ("callback (fork-only...)", "attribute, read-only")
      const rowKind = roles.kindCol >= 0 ? kindFromCellText(cells[roles.kindCol] || '') : '';
      for (const token of extractTokens(nameText)) {
        const skeleton = skeletonFromToken(token.rawSig, token.qualifier, context, rowKind || roles.kindHint);
        if (!skeleton) {
          continue;
        }
        let entrySummary = summary;
        if (sigText) {
          if (/\(/.test(sigText)) {
            // real signature column: backfill the entry's signature (the name column is often a bare name)
            skeleton.signature = sigText;
          } else if (!entrySummary) {
            // in these tables the "Signature" column is actually a description ("debug assert hook")
            entrySummary = restoreAndClean(stripBackticks(sigText));
          }
        }
        put(skeleton, entrySummary, refs, 2, page);
      }
      continue;
    }

    // list surface: `- \`signature\` / \`signature\` — description`; must be a real list line (continuation prose starting
    // with a backtick does not pose as one either); lists inside a signature heading section are parameter descriptions, skipped
    const bulletPrefix = /^[-*]\s+/.exec(line);
    // bullet token separators are ` / `, `,` and the Chinese enumeration comma `、`;
    // ` — ` is the boundary between token and summary
    const bulletSection = bulletPrefix
      ? /^(?:`[^`]+`(?:\s*[\/,、]\s*`[^`]+`)*)/.exec(line.slice(bulletPrefix[0].length))
      : null;
    if (bulletSection && !sigHeadingSection) {
      // join indented continuation lines so a wrapped bullet summarizes as one sentence
      // (`clientEntity(destID)` used to keep only the fragment on the token line);
      // nested sub-bullets are parameter detail, not summary — stop there
      let bulletText = line;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!/^\s+\S/.test(next) || /^\s+[-*]\s/.test(next) || /^\s*\|/.test(next) || /^#{2,4}\s/.test(next)) {
          break;
        }
        bulletText += ' ' + next.trim();
        i += 1;
      }
      const tokenSpan = bulletSection[0];
      const tail = bulletText.slice(bulletPrefix[0].length).slice(tokenSpan.length);
      let summary = restoreAndClean(stripBackticks(tail.replace(/^\s*[—:：-]\s*/, ''))).replaceAll('`', '');
      // a leading grounding parenthetical (`\`onRestore()\` (\`entity.cpp:...\`, ...): prose`) does not count as a summary
      const refParen = /^\(([^()]*(?:\.(?:cpp|h))[^()]*)\)[,，;]?\s*/.exec(summary);
      if (refParen) {
        summary = summary.slice(refParen[0].length).replace(/^\s*[—:：-]\s*/, '');
      }
      const refs = collectRefs(bulletText);
      for (const token of extractTokens(tokenSpan)) {
        const skeleton = skeletonFromToken(token.rawSig, token.qualifier, context);
        // bullet surface only records real signatures with an argument list — a bare name in prose
        // (`- \`moveto_point_handler\` ...` inside a sentence) is a prose token, not an API entry
        if (!skeleton) {
          continue;
        }
        put(skeleton, summary, refs, 1, page);
      }
      continue;
    }
    if (!line.trim().startsWith('|')) {
      tableRolesCache = null; // end of table
    }
  }
  return entries;
}

function collectBodyUntilNextHeading(lines, start) {
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    if (/^#{2,4} /.test(lines[i])) {
      break;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

const pageEntries = new Map(); // entryKey → entry
// page by page: EN pages produce entries; zh pages fill in summaryZh under the same key
for (const page of PAGES) {
  const enPath = path.join(repoRoot, 'docs', 'knowledge', page.file);
  const zhPath = path.join(repoRoot, 'docs', 'zh', 'knowledge', page.file);
  const enEntries = parsePage(enPath);
  if (fs.existsSync(zhPath)) {
    const zhEntries = parsePage(zhPath);
    for (const [key, zhEntry] of zhEntries) {
      const en = enEntries.get(key);
      if (en && zhEntry.summaryEn) {
        en.summaryZh = zhEntry.summaryEn; // a zh page's "summary" is the Chinese summary
      }
    }
  }
  for (const [key, entry] of enEntries) {
    const { priority, ...clean } = entry;
    const existing = pageEntries.get(key);
    // when two pages of the same domain (e.g. the two base pages) collide on a key, keep the side that has a summary
    if (!existing || (existing.summaryEn === '' && clean.summaryEn !== '')) {
      pageEntries.set(key, clean);
    }
  }
}

const entries = [...pageEntries.values()].sort((a, b) =>
  a.domain.localeCompare(b.domain) ||
  a.owner.localeCompare(b.owner) ||
  a.member.localeCompare(b.member) ||
  a.signature.localeCompare(b.signature));

if (entries.length < 120) {
  console.error(`generate-api-docs: 条目数异常(${entries.length} < 120),知识页结构可能变了`);
  process.exit(1);
}

const manifest = {
  version: 1,
  generatedFrom: PAGES.map(p => `docs/knowledge/${p.file}`),
  entryCount: entries.length,
  entries
};
const jsonText = JSON.stringify(manifest, null, 2) + '\n';

const tsText = `// 生成的 API 文档库 TS 镜像(C-21)。禁手工编辑——
// 由 scripts/generate-api-docs.mjs 从 docs/knowledge/api-*.md 抽取,
// 与 crates/kode-server/assets/api-docs.json 同源(tests/apiDocsParity.test.ts 锁一致)。

/** 单条 API 文档条目(与 kode-server assets/api-docs.json 同 schema) */
export interface ApiDocEntry {
  readonly member: string;
  readonly owner: string;
  readonly domain: string;
  readonly kind: 'method' | 'callback' | 'attr' | 'constant';
  readonly signature: string;
  readonly qualifier: string;
  readonly summaryEn: string;
  readonly summaryZh: string;
  readonly sourceRefs: readonly string[];
  readonly page: string;
}

export const API_DOC_LIBRARY_VERSION = ${manifest.version};
export const API_DOC_ENTRY_COUNT = ${manifest.entryCount};

export const API_DOC_ENTRIES: readonly ApiDocEntry[] = ${JSON.stringify(entries, null, 2)};
`;

const outputs = [
  { file: path.join(repoRoot, 'crates', 'kode-server', 'assets', 'api-docs.json'), text: jsonText },
  { file: path.join(repoRoot, 'src', 'generated', 'apiDocs.ts'), text: tsText }
];

if (checkOnly) {
  let drifted = 0;
  for (const out of outputs) {
    if (!fs.existsSync(out.file) || fs.readFileSync(out.file, 'utf8') !== out.text) {
      console.error(`drift: ${path.relative(repoRoot, out.file)}`);
      drifted += 1;
    }
  }
  if (drifted > 0) {
    console.error('generate-api-docs: 生成物与知识页不一致,运行 node scripts/generate-api-docs.mjs 再生成');
    process.exit(1);
  }
  console.log(`ok: api-docs ${manifest.entryCount} entries`);
  process.exit(0);
}

for (const out of outputs) {
  fs.mkdirSync(path.dirname(out.file), { recursive: true });
  fs.writeFileSync(out.file, out.text);
  console.log(`wrote ${path.relative(repoRoot, out.file)} (${manifest.entryCount} entries)`);
}
