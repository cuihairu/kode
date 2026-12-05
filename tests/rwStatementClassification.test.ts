import { describe, expect, it } from 'vitest';
import {
  alignRwReferences,
  buildRwStatementSpans,
  classifyRwPythonSite,
  rwStatementSpanAt,
  RW_HIGHLIGHT_READ,
  RW_HIGHLIGHT_WRITE,
  type RwHighlightLike,
  type RwReferenceLike
} from '../src/backend/rwReferencesCore';
import { scanRwLexicalOccurrences, type RwLexicalDeps } from '../src/backend/rwReferencesLexical';
import { maskPythonNonCode } from '../src/backend/pythonLexicalMask';

// IDE-REF-011/012/013: statement-aware Python classification for the RW
// references faces. Independent truth cases:
//   - 011: tuple-unpack targets, cross-line assignment targets and right-side
//     reads each carry their own kind (write / write / read).
//   - 012: `del obj[key]` splits three ways (container deletes, key reads,
//     chain targets delete) and del targets on continuation lines keep delete.
//   - 013: two aliases returned by the native provider each keep their own
//     read/write markers through alignment (exact-spelling gate only applies
//     when an expected spelling is supplied).

/** Statement-aware classification of the first occurrence of `symbol`. */
const classifySymbol = (content: string, symbol: string) => {
  const codeLines = maskPythonNonCode(content).split(/\r?\n/);
  const spans = buildRwStatementSpans(codeLines);
  const lines = content.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < codeLines.length; lineIndex += 1) {
    const character = codeLines[lineIndex].indexOf(symbol);
    if (character === -1) {
      continue;
    }
    return classifyRwPythonSite(
      { file: '/ws/a.py', line: lineIndex, character, code: lines[lineIndex], symbol },
      codeLines[lineIndex],
      undefined,
      rwStatementSpanAt(spans, lineIndex) ?? undefined
    );
  }
  throw new Error(`symbol ${symbol} not found`);
};

describe('元组/跨行赋值分类(IDE-REF-011)', () => {
  it('元组解包目标 = write,右侧值 = read,各自独立真值', () => {
    const content = 'a, b = fetch_pair()\n';
    const a = classifySymbol(content, 'a');
    const b = classifySymbol(content, 'b');
    const fetch = classifySymbol(content, 'fetch_pair');
    expect(a.kinds).toEqual(['write']);
    expect(b.kinds).toEqual(['write']);
    expect(fetch.kinds).toEqual(['read']);
  });

  it('括号目标元组 = write(目标括号不是调用实参位)', () => {
    const content = '(left, right) = pair()\n';
    const left = classifySymbol(content, 'left');
    const right = classifySymbol(content, 'right');
    expect(left.kinds).toEqual(['write']);
    expect(right.kinds).toEqual(['write']);
  });

  it('调用实参默认位仍 = read(f(x, sym=1) 的 sym 不翻转为 write)', () => {
    const content = 'result = call(alpha, beta=1)\n';
    const alpha = classifySymbol(content, 'alpha');
    const beta = classifySymbol(content, 'beta');
    expect(alpha.kinds).toEqual(['read']);
    expect(beta.kinds).toEqual(['read']);
  });

  it('跨行赋值:反斜杠接续行上的解包目标仍 = write', () => {
    const content = 'first, \\\n    second = make()\n';
    const first = classifySymbol(content, 'first');
    const second = classifySymbol(content, 'second');
    expect(first.kinds).toEqual(['write']);
    expect(second.kinds).toEqual(['write']);
  });

  it('右侧读取 = read,不因同语句前部有赋值而翻转', () => {
    const content = 'total = base + bonus\n';
    const total = classifySymbol(content, 'total');
    const base = classifySymbol(content, 'base');
    const bonus = classifySymbol(content, 'bonus');
    expect(total.kinds).toEqual(['write']);
    expect(base.kinds).toEqual(['read']);
    expect(bonus.kinds).toEqual(['read']);
  });

  it('词法全扫接线:解包目标 write、右值 read(扫描面同口径)', () => {
    const files: Record<string, string> = {
      '/ws/pkg/a.py': 'a, b = fetch_pair()\n'
    };
    const deps: RwLexicalDeps = {
      listDir: (absDir) => {
        if (absDir === '/ws') {
          return [{ name: 'pkg', isDir: true }];
        }
        if (absDir === '/ws/pkg') {
          return [{ name: 'a.py', isDir: false }];
        }
        throw new Error(`unexpected dir ${absDir}`);
      },
      readFile: (abs) => {
        if (!(abs in files)) {
          throw new Error(`missing ${abs}`);
        }
        return files[abs];
      },
      workspaceRoot: () => '/ws'
    };
    const a = scanRwLexicalOccurrences('a', deps).sites;
    expect(a).toHaveLength(1);
    expect(a[0].kinds).toEqual(['write']);
    const fetch = scanRwLexicalOccurrences('fetch_pair', deps).sites;
    expect(fetch).toHaveLength(1);
    expect(fetch[0].kinds).toEqual(['read']);
  });
});

describe('删除分类(IDE-REF-012)', () => {
  it('del obj[key] 三位真值:容器 delete、键 read', () => {
    const content = 'del chest[gold_key]\n';
    const chest = classifySymbol(content, 'chest');
    const goldKey = classifySymbol(content, 'gold_key');
    expect(chest.kinds).toEqual(['delete']);
    expect(goldKey.kinds).toEqual(['read']);
  });

  it('跨行 del 目标(反斜杠接续)仍 = delete', () => {
    const content = 'del first, \\\n    second\n';
    const first = classifySymbol(content, 'first');
    const second = classifySymbol(content, 'second');
    expect(first.kinds).toEqual(['delete']);
    expect(second.kinds).toEqual(['delete']);
  });

  it('del 链中带完整下标的中间目标不影响后续目标 = delete', () => {
    const content = 'del bag[coin], spare\n';
    const bag = classifySymbol(content, 'bag');
    const coin = classifySymbol(content, 'coin');
    const spare = classifySymbol(content, 'spare');
    expect(bag.kinds).toEqual(['delete']);
    expect(coin.kinds).toEqual(['read']);
    expect(spare.kinds).toEqual(['delete']);
  });

  it('普通下标读取不是删除', () => {
    const content = 'value = chest[gold_key]\n';
    const chest = classifySymbol(content, 'chest');
    const goldKey = classifySymbol(content, 'gold_key');
    expect(chest.kinds).toEqual(['read']);
    expect(goldKey.kinds).toEqual(['read']);
  });
});

describe('同文件双别名高亮分类(IDE-REF-013)', () => {
  const buildFaces = (): {
    references: RwReferenceLike[];
    highlights: RwHighlightLike[];
    texts: Map<string, string>;
  } => {
    // Two aliases of one concept in one file, each with its own shape:
    // `hero` rebinding (write) and `h2` augmented (read+write dual).
    const text = [
      'hero = make()',
      'h2 += 1',
      'keep = hero',
      ''
    ].join('\n');
    const range = (line: number, start: number, end: number) => ({
      start: { line, character: start },
      end: { line, character: end }
    });
    const references: RwReferenceLike[] = [
      { file: '/ws/a.py', range: range(0, 0, 4) },
      { file: '/ws/a.py', range: range(1, 0, 2) },
      { file: '/ws/a.py', range: range(2, 7, 11) }
    ];
    const highlights: RwHighlightLike[] = [
      { file: '/ws/a.py', range: range(0, 0, 4), kind: RW_HIGHLIGHT_WRITE },
      { file: '/ws/a.py', range: range(1, 0, 2), kind: RW_HIGHLIGHT_WRITE },
      { file: '/ws/a.py', range: range(2, 7, 11), kind: RW_HIGHLIGHT_READ }
    ];
    return { references, highlights, texts: new Map([['/ws/a.py', text]]) };
  };

  it('无期望拼写时两个别名各自的读写标记都保留', () => {
    const { references, highlights, texts } = buildFaces();
    const sites = alignRwReferences(references, highlights, texts);
    const hero = sites.find(site => site.line === 0);
    const h2 = sites.find(site => site.line === 1);
    const keep = sites.find(site => site.line === 2);
    expect(hero?.kinds).toEqual(['write']);
    // No expected spelling: the .py face classifies via classifyRwPythonSite,
    // whose dual arm lists read before write (same membership, own order).
    expect(h2?.kinds).toEqual(['read', 'write']);
    expect(h2?.dual).toBe(true);
    expect(keep?.kinds).toEqual(['read']);
  });

  it('给定期望拼写时只保留精确拼写位(大小写敏感不折叠)', () => {
    const { references, highlights, texts } = buildFaces();
    const heroOnly = alignRwReferences(references, highlights, texts, 'hero');
    expect(heroOnly.map(site => site.line)).toEqual([0, 2]);
    const h2Only = alignRwReferences(references, highlights, texts, 'h2');
    expect(h2Only.map(site => site.line)).toEqual([1]);
    expect(h2Only[0].kinds).toEqual(['write', 'read']);
  });
});

describe('RUST-RW-REFS-001 parity pins (attr base / iteration target)', () => {
  /** Classify the nth (0-based) occurrence of `symbol` in `content`. */
  const classifyNth = (content: string, symbol: string, nth: number) => {
    const codeLines = maskPythonNonCode(content).split(/\r?\n/);
    const spans = buildRwStatementSpans(codeLines);
    const lines = content.split(/\r?\n/);
    let seen = 0;
    for (let lineIndex = 0; lineIndex < codeLines.length; lineIndex += 1) {
      let from = 0;
      for (;;) {
        const character = codeLines[lineIndex].indexOf(symbol, from);
        if (character === -1) {
          break;
        }
        if (seen === nth) {
          return classifyRwPythonSite(
            { file: '/ws/a.py', line: lineIndex, character, code: lines[lineIndex], symbol },
            codeLines[lineIndex],
            undefined,
            rwStatementSpanAt(spans, lineIndex) ?? undefined
          );
        }
        seen += 1;
        from = character + symbol.length;
      }
    }
    throw new Error(`occurrence ${nth} of ${symbol} not found`);
  };

  it('attr store base is a read, not a write (self.hp = 1: self)', () => {
    const selfSite = classifyNth('class H:\n    def f(self):\n        self.hp = 1\n', 'self', 1);
    expect(selfSite.kinds).toEqual(['read']);
    expect(selfSite.dual).toBe(false);
  });

  it('attr store target keeps its write (self.hp = 1: hp)', () => {
    const hpSite = classifyNth('self.hp = 1\n', 'hp', 0);
    expect(hpSite.kinds).toEqual(['write']);
  });

  it('for target is a write (for hp in waves:)', () => {
    const hpSite = classifyNth('for hp in waves:\n    use(hp)\n', 'hp', 0);
    expect(hpSite.kinds).toEqual(['write']);
    expect(hpSite.dual).toBe(false);
  });

  it('comprehension target is a write, element stays a read', () => {
    const element = classifyNth('row = [hp for hp in waves]\n', 'hp', 0);
    const target = classifyNth('row = [hp for hp in waves]\n', 'hp', 1);
    expect(element.kinds).toEqual(['read']);
    expect(target.kinds).toEqual(['write']);
  });

  it('plain reads near "for" wording never flip (suffix without in)', () => {
    const site = classifyNth('value = forcount + 1\n', 'forcount', 0);
    expect(site.kinds).toEqual(['read']);
  });
});
