/**
 * KFLOW text path (FLOW-020, the pure core of the text consumption face on
 * the G2 lane).
 *
 * Acceptance: graph and text consume the same model — this core only reads
 * FlowReviewSample (produced by the FLOW-014 generation core, the very object
 * the HTML face consumes), it does not re-parse or fabricate evidence; when
 * rendering (HTML face) fails the text face still exists: paths, unresolved/
 * unconnected reasons and branch candidates are all preserved, assembly can be
 * retried.
 *
 * Rules:
 *   - Output is a zero-script self-contained text (<pre> document), the
 *     vocabulary red line R1 applies alike: candidate frames / walkthrough
 *     traces / static possible paths, no stack vocabulary;
 *   - Paragraphs: walkthrough sequence (rows of frame lines / link lines
 *     interleaved) → in-frame local calls (frameLocals)
 *     → branch candidates → unresolved/unconnected (walkLinks+frameLocals in
 *     full) → evidence index (EV numbers are traceable) → truncation note
 *     (truncated, honestly);
 *   - Link lines carry kind/direction/call site/unresolved code/unconnected
 *     flag (the same field face as the HTML face, the same sample);
 *   - Zero vscode dependency; the panel layer wraps it in <pre> and runs the
 *     same CSP/toolbar rendering pipeline.
 */

import type { FlowReviewLink, FlowReviewSample } from './flowReviewSample';

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Link line text (same field face as the HTML face: kind/direction/call site/unresolved/unconnected) */
const linkLine = (link: FlowReviewLink): string => {
  const parts: string[] = [];
  parts.push(`${link.id} ${link.kind} ${link.fromLabel} → ${link.toLabel}`);
  parts.push(`方向 ${link.direction.from}→${link.direction.to}`);
  if (link.callSite) {
    parts.push(`调用点 ${link.callSite}`);
  }
  if (link.argNote) {
    parts.push(link.argNote);
  }
  if (link.unresolvedCode) {
    parts.push(`未解析 ${link.unresolvedCode}(${link.unresolvedDetail ?? ''})`);
  }
  if (!link.connectedToExec) {
    parts.push('未连接(def/实现缺口或广播,如实)');
  }
  parts.push(`证据 ${link.evidenceId}(${link.evidenceType})`);
  return `  - ${parts.join(' · ')}`;
};

export interface FlowTextPath {
  /** Plain text (the full walkthrough trace; zero scripts) */
  text: string;
  /** Self-contained <pre> document (rendered by the panel layer through the same CSP/toolbar pipeline) */
  html: string;
}

export function buildFlowTextPath(sample: FlowReviewSample): FlowTextPath {
  const localLinks = sample.frameLocals.flatMap(local => local.links);
  const allLinks = [...sample.walkLinks, ...localLinks];
  const lines: string[] = [];
  lines.push(sample.sourceLabel);
  lines.push(sample.walkNote);
  lines.push(`走查序列 ${sample.rows.length} 行:`);
  for (const row of sample.rows) {
    if (row.type === 'frame') {
      const boundary = row.frame.truncationBoundary ? ' [截断边界]' : '';
      lines.push(`  [${row.frame.role}] ${row.frame.label} (深度 ${row.frame.depth})${boundary}`);
    } else {
      lines.push(linkLine(row.link));
    }
  }
  if (sample.frameLocals.length > 0) {
    lines.push(`帧内本地调用 ${sample.frameLocals.length} 帧:`);
    for (const local of sample.frameLocals) {
      lines.push(`  [${local.role}] ${local.frameLabel}`);
      for (const link of local.links) {
        lines.push(linkLine(link));
      }
    }
  }
  const candidates = allLinks
    .map(link => link.branchCandidate)
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
  lines.push(sample.branchNote);
  for (const candidate of candidates) {
    lines.push(`  - ${candidate.text}(${candidate.note})`);
  }
  lines.push(sample.unresolvedNote);
  const unresolvedLinks = allLinks.filter(link => link.unresolvedCode !== null);
  for (const link of unresolvedLinks) {
    lines.push(`  - ${link.id} ${link.unresolvedCode}: ${link.unresolvedDetail ?? ''}`);
  }
  lines.push(`证据索引 ${sample.evidenceIndex.length} 条:`);
  for (const evidence of sample.evidenceIndex) {
    const callsite = evidence.callSite ? ` · 调用点 ${evidence.callSite}` : '';
    lines.push(`  - ${evidence.id} ${evidence.evidenceType}${callsite} · ${evidence.evidenceDetail}`);
  }
  if (sample.truncated) {
    lines.push('走查深度截断(如实;截断边界帧可继续展开)');
  }
  const text = lines.join('\n');
  const html = [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>',
    'body { font-family: monospace, sans-serif; margin: 16px; color: #1e1e1e; background: #fafafa; }',
    'pre { white-space: pre-wrap; font-size: 12px; line-height: 1.6; }',
    '</style></head><body>',
    `<pre>${esc(text)}</pre>`,
    '</body></html>'
  ].join('\n');
  return { text, html };
}
