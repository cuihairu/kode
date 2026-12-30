import { parsePythonAst, nodeText, descendantsNamed, childNamed } from './pythonAst';

/** A class definition (including its own `def` methods) */
export interface PythonClassDef {
  name: string;
  /** Base-class expressions, preserving modules and import aliases. */
  bases: string[];
  qualifiedName?: string;
  filePath: string;
  /** 0-based start line (the line of the class statement) */
  startLine: number;
  /** 0-based end line (exclusive) */
  endLine: number;
  /** Method name -> definition position (0-based line/column) */
  methods: Map<string, { line: number; character: number }>;
}

/** Parse result: classes aggregated per file + a global className -> definition multimap (a class name can appear in many places) */
export interface ParsedPythonFile {
  filePath: string;
  classes: PythonClassDef[];
  imports?: Map<string, { module: string; symbol?: string }>;
  /** Module-level instance assignment `NAME = CLASS(...)` (types.xml implementedBy points at the implementation object; via this the instance -> class resolution happens) */
  instanceAssignments: Array<{ variable: string; className: string; line: number }>;
}

// Diagnostic rules, inlays and navigation often consume identical text.
// Cache by immutable source, not path/version, and keep caller arrays private.
let recentCode: { content: string; raw: string[]; lines: string[] } | undefined;

function codeSnapshot(content: string) {
  if (recentCode?.content === content) return recentCode;
  const rawLines = content.split(/\r?\n/);
  let quote = '';
  let triple = false;
  const lines = rawLines.map(raw => {
    if (!quote && !/['"#]/.test(raw)) return raw;
    let masked = '';
    for (let col = 0; col < raw.length; col += 1) {
      const ch = raw[col];
      if (quote) {
        if (ch === '\\') { masked += '  '; col += 1; continue; }
        if (triple && raw.slice(col, col + 3) === quote.repeat(3)) {
          quote = ''; triple = false; masked += '   '; col += 2;
        } else if (!triple && ch === quote) { quote = ''; masked += ' '; }
        else { masked += ' '; }
        continue;
      }
      if (ch === '#') { masked += ' '.repeat(raw.length - col); break; }
      if (ch === "'" || ch === '"') {
        quote = ch;
        triple = raw.slice(col, col + 3) === ch.repeat(3);
        masked += triple ? '___' : '_';
        if (triple) { col += 2; }
      } else { masked += ch; }
    }
    return masked;
  });
  const snapshot = { content, raw: rawLines, lines };
  if (content.length <= 512 * 1024) recentCode = snapshot;
  return snapshot;
}

/** Mask comments and literals without shifting any source positions. */
export function pythonCodeLines(content: string): string[] {
  return codeSnapshot(content).lines.slice();
}

export function isPythonCodePosition(content: string, line: number, character: number): boolean {
  const snapshot = codeSnapshot(content);
  const raw = snapshot.raw[line] ?? '';
  const col = /\w/.test(raw[character] ?? '') ? character : Math.max(0, character - 1);
  return /\w/.test(raw[col] ?? '') && snapshot.lines[line]?.[col] === raw[col];
}

type PythonStatement = { text: string; line: number; endLine: number; indent: number };
let lastStatements: { content: string; statements: PythonStatement[] } | undefined;

/**
 * Join bracket/backslash continuations, retaining the first line's coordinates.
 * `text` is the masked text (comments/strings are all whitespace), `indent` is the
 * leading whitespace of the first line.
 * IDE-LINT-010 reuses it (block/indentation structure analysis for after-disposal lint).
 */
export function pythonStatements(content: string): PythonStatement[] {
  // F12, diagnostics and inlays often walk the same source in succession.
  // Preserve caller ownership of the returned array and its records.
  if (lastStatements?.content === content) {
    return lastStatements.statements.map(statement => ({ ...statement }));
  }
  const statements: PythonStatement[] = [];
  let depth = 0;
  let pending = '';
  let start = 0;
  let indent = 0;
  for (const [line, masked] of pythonCodeLines(content).entries()) {
    if (!pending && !masked.trim()) { continue; }
    if (!pending) {
      start = line;
      indent = masked.match(/^[ \t]*/)![0].replace(/\t/g, '    ').length;
    }
    for (const ch of masked) {
      if ('([{'.includes(ch)) { depth += 1; }
      if (')]}'.includes(ch)) { depth = Math.max(0, depth - 1); }
    }
    const continued = /\\\s*$/.test(masked);
    pending += (pending ? ' ' : '') + masked.replace(/\\\s*$/, '');
    if (depth === 0 && !continued) {
      statements.push({ text: pending, line: start, endLine: line, indent });
      pending = '';
    }
  }
  if (content.length >= 512 && content.length <= 512 * 1024) {
    lastStatements = { content, statements: statements.map(statement => ({ ...statement })) };
  }
  return statements;
}

/** Base expression under the cursor, including multiline headers and aliases. */
export function getPythonBaseExpressionAtPosition(content: string, line: number, character: number): string | null {
  const statement = pythonStatements(content).find(item => item.line <= line && line <= item.endLine && /^\s*class\s/.test(item.text));
  if (!statement) { return null; }
  const header = /^\s*class\s+\w+\s*\((.*)\)\s*:/.exec(statement.text);
  if (!header) { return null; }
  const bases = header[1].split(',').map(base => base.trim());
  const raw = pythonCodeLines(content)[line];
  for (const match of raw.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)) {
    if (character >= match.index! && character <= match.index! + match[0].length && bases.includes(match[0])) {
      // The class name itself is not a base, even if it shadows a parent name.
      if (line === statement.line && match.index! < raw.indexOf('(')) { return null; }
      return match[0];
    }
  }
  return null;
}

/** Import discovery does not need class, method, or assignment walks. */
export function parsePythonImports(content: string, root = parsePythonAst(content).root): NonNullable<ParsedPythonFile['imports']> {
  const result: NonNullable<ParsedPythonFile['imports']> = new Map();
  for (let top = root.firstChild; top; top = top.nextSibling) {
    if (top.name === 'ImportStatement') recordImport(content, top, result);
  }
  return result;
}

/** Parse class/function scopes and import bindings without executing Python. */
export function parsePythonFile(content: string, filePath: string): ParsedPythonFile {
  const ast = parsePythonAst(content);
  const classes: PythonClassDef[] = [];
  const imports = parsePythonImports(content, ast.root);
  const instanceAssignments: ParsedPythonFile['instanceAssignments'] = [];

  // Line numbers are `content.split(/\r?\n/)` row indices — the legacy `pythonStatements`
  // semantics, so `endLine` and method lines stay byte-compatible with the old regex parse
  // (especially the trailing-\r\n blank-line accounting in entityCreateWizard's CRLF case).
  const newlines: number[] = []; // offset of each '\n', ascending
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      newlines.push(i);
    }
  }
  // totalLines = split(/\r?\n/).length = ('\n' count) + 1 (split always yields one more
  // segment than the number of '\n'; an empty file yields [''] = 1).
  const totalLines = newlines.length + 1;
  const lineOf = (offset: number): number => {
    // number of '\n' strictly before `offset` = split row index of that offset.
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlines[mid] < offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };

  // Classes: walk ClassDefinition nodes, descending into nested class bodies so a
  // class declared inside another class suite is collected too (Lezer nests it under
  // the outer ClassDefinition's Body). A class declared inside a function is a local
  // runtime class, not an importable module/class-suite symbol, so it is skipped.
  // endLine/qualifiedName follow the legacy indent-based semantics (see below), not the
  // Lezer node span, which closes a class early when a later line is mis-indented.
  const statements = pythonStatements(content);
  const classIndent = new Map<number, number>();
  for (const statement of statements) {
    classIndent.set(statement.line, statement.indent);
  }
  // Legacy endLine: the line of the next statement whose indent is <= this class's
  // indent, or totalLines if none follows. A class whose node only trails whitespace
  // ends the file → totalLines (the split row count, matching buildRpcMethodPythonInsertion's
  // trailing-newline blank row). This is indent-tolerant where the Lezer span is not.
  const legacyEndLine = (classStartLine: number, indent: number): number => {
    for (const statement of statements) {
      if (statement.line > classStartLine && statement.indent <= indent) {
        return statement.line;
      }
    }
    return totalLines;
  };
  const walkClasses = (node: ReturnType<typeof parsePythonAst>['root'], parentQualified: string | undefined, insideFunction: boolean): void => {
    let child = node.firstChild;
    while (child) {
      if (child.name === 'DecoratedStatement') {
        // A decorated class/def is wrapped; descend to reach the ClassDefinition /
        // FunctionDefinition inside (Lezer nests it under the DecoratedStatement).
        walkClasses(child, parentQualified, insideFunction);
        child = child.nextSibling;
        continue;
      }
      if (child.name === 'ClassDefinition') {
        const nameNode = childNamed(child, 'VariableName');
        const bodyNode = childNamed(child, 'Body');
        if (!nameNode || !bodyNode) { child = child.nextSibling; continue; }
        const name = nodeText(content, nameNode);
        const indent = classIndent.get(lineOf(child.from)) ?? 0;
        if (!insideFunction) {
          const bases = extractClassBases(content, child);
          const startLine = lineOf(child.from);
          const endLine = legacyEndLine(startLine, indent);
          const qualifiedName = parentQualified ? `${parentQualified}.${name}` : name;
          // Methods are the FunctionDefinition nodes DIRECTLY owned by this class body
          // (stop at the body's immediate children; a nested class/function's methods are
          // not this class's). A decorated method is wrapped in a DecoratedStatement.
          const methods = new Map<string, { line: number; character: number }>();
          let bodyChild = bodyNode.firstChild;
          while (bodyChild) {
            if (bodyChild.name === 'FunctionDefinition' || bodyChild.name === 'DecoratedStatement') {
              const fnNode = bodyChild.name === 'FunctionDefinition' ? bodyChild : childNamed(bodyChild, 'FunctionDefinition');
              if (fnNode) {
                const fnNameNode = childNamed(fnNode, 'VariableName');
                if (fnNameNode) {
                  const fnName = nodeText(content, fnNameNode);
                  // line/character point at the method NAME (not the `def` keyword), matching
                  // the legacy regex parser's `text.indexOf(name, ...)` so consumers that slice
                  // the source by the span (e.g. the domain-marker hook face) land on the name.
                  const line = lineOf(fnNameNode.from);
                  const character = fnNameNode.from - content.lastIndexOf('\n', fnNameNode.from - 1) - 1;
                  methods.set(fnName, { line, character });
                }
              }
            }
            bodyChild = bodyChild.nextSibling;
          }
          classes.push({ name, qualifiedName, bases, filePath, startLine, endLine, methods });
        }
        // Descend into the class body for nested classes (qualified under this one).
        if (bodyNode) { walkClasses(bodyNode, parentQualified ? `${parentQualified}.${name}` : name, insideFunction); }
      } else if (child.name === 'FunctionDefinition') {
        // Descend to catch classes nested in a method body; they are local (insideFunction
        // becomes true) and are skipped from the importable set, matching the legacy parser.
        const fnBody = childNamed(child, 'Body');
        if (fnBody) { walkClasses(fnBody, parentQualified, true); }
      }
      child = child.nextSibling;
    }
  };
  walkClasses(ast.root, undefined, false);

  // Instance assignments `NAME = CLASS(...)` at module level.
  for (const inst of descendantsNamed(ast.root, 'AssignStatement')) {
    const target = childNamed(inst, 'VariableName');
    const call = childNamed(inst, 'CallExpression');
    if (!target || !call) {
      continue;
    }
    const callee = childNamed(call, 'VariableName');
    if (!callee) {
      continue;
    }
    const variable = nodeText(content, target);
    const className = nodeText(content, callee);
    // only module-level (a direct child of the root): the legacy regex required indent === 0.
    let isTopLevel = false;
    let parent = inst.parent;
    while (parent) {
      if (parent === ast.root) {
        isTopLevel = true;
        break;
      }
      parent = parent.parent;
    }
    if (isTopLevel) {
      instanceAssignments.push({ variable, className, line: lineOf(inst.from) });
    }
  }

  return { filePath, classes, imports, instanceAssignments };
}

/**
 * Record one `ImportStatement`'s bindings into `imports`, AST-backed. Two shapes:
 *  - `from <module> import <name> [as <alias>]` -> key = alias (or name),
 *    module = the from-module (dotted), symbol = name.
 *  - `import <module> [as <alias>]`        -> key = alias (or first segment),
 *    module = the full dotted module.
 * Node layout (Lezer): `from` (present only in from-import), then the module path as a
 * sequence of `VariableName` / `.`, then the keyword `import`, then bindings each of
 * `VariableName` [`as` `VariableName`]. A relative `from . import mod` folds the leading
 * dots into the module path (`'.'+'mod'` -> `'.mod'`, no symbol), matching the legacy
 * KR-AUD-32 convention.
 */
function recordImport(
  content: string,
  stmt: ReturnType<typeof parsePythonAst>['root'],
  imports: NonNullable<ParsedPythonFile['imports']>
): void {
  // Flatten the statement's leaf tokens in order (VariableName / '.' / keywords).
  // Lezer lays out `from .. import pkg.mod` as: from, '.', '.', import, VariableName(pkg), '.', VariableName(mod).
  type Tok = { kind: 'name' | 'dot' | 'from' | 'import' | 'as'; text: string };
  const toks: Tok[] = [];
  let cursor = stmt.firstChild;
  while (cursor) {
    if (cursor.name === 'VariableName') {
      toks.push({ kind: 'name', text: nodeText(content, cursor) });
    } else if (cursor.name === '.') {
      toks.push({ kind: 'dot', text: '.' });
    } else if (cursor.name === 'from') {
      toks.push({ kind: 'from', text: 'from' });
    } else if (cursor.name === 'import') {
      toks.push({ kind: 'import', text: 'import' });
    } else if (cursor.name === 'as') {
      toks.push({ kind: 'as', text: 'as' });
    }
    cursor = cursor.nextSibling;
  }

  const importIdx = toks.findIndex(t => t.kind === 'import');
  if (importIdx < 0) {
    return;
  }
  const isFrom = toks.some(t => t.kind === 'from');
  const moduleToks = toks.slice(0, importIdx).filter(t => t.kind !== 'from');
  const bindingToks = toks.slice(importIdx + 1);

  // module part text: join module-side tokens verbatim ('.' + 'pkg' + '.' + 'mod' -> '.pkg.mod').
  const modulePart = moduleToks.map(t => t.text).join('');
  // Is the from-module a pure dotted path (all dots, no name)? '.', '..', '...' -> true.
  const modulePartIsPureDots = moduleToks.length > 0 && moduleToks.every(t => t.kind === 'dot');

  if (isFrom) {
    // Bindings are comma-separated; each is a possibly-dotted name [+ `as` alias].
    let i = 0;
    while (i < bindingToks.length) {
      if (bindingToks[i].kind === 'as' || bindingToks[i].kind === 'import') {
        i += 1;
        continue;
      }
      // Read a (possibly dotted) binding name: consume name [. name]*.
      let name = bindingToks[i].text;
      i += 1;
      while (i < bindingToks.length && bindingToks[i].kind === 'dot') {
        i += 1;
        if (i < bindingToks.length && bindingToks[i].kind === 'name') {
          name += '.' + bindingToks[i].text;
          i += 1;
        }
      }
      // Optional `as alias`.
      let alias = name;
      if (i < bindingToks.length && bindingToks[i].kind === 'as') {
        i += 1;
        if (i < bindingToks.length && bindingToks[i].kind === 'name') {
          alias = bindingToks[i].text;
          i += 1;
        }
      }
      if (modulePartIsPureDots) {
        // KR-AUD-32: a pure-dot module folds the imported name into the module path,
        // no symbol (`.pkg` + `pkg.mod` -> `.pkg.mod`).
        imports.set(alias, { module: modulePart + name });
      } else {
        imports.set(alias, { module: modulePart, symbol: name });
      }
    }
  } else {
    // plain `import a.b.c [as d]`: module = the dotted target; alias or first segment.
    let i = 0;
    while (i < bindingToks.length) {
      if (bindingToks[i].kind === 'as') {
        i += 1;
        continue;
      }
      let target = bindingToks[i].text;
      i += 1;
      while (i < bindingToks.length && bindingToks[i].kind === 'dot') {
        i += 1;
        if (i < bindingToks.length && bindingToks[i].kind === 'name') {
          target += '.' + bindingToks[i].text;
          i += 1;
        }
      }
      let alias = target.split('.')[0];
      if (i < bindingToks.length && bindingToks[i].kind === 'as') {
        i += 1;
        if (i < bindingToks.length && bindingToks[i].kind === 'name') {
          alias = bindingToks[i].text;
          i += 1;
        }
      }
      imports.set(alias, { module: target });
    }
  }
}

/**
 * Extract a class's base names, AST-backed. Bases live in the `ArgList` between the class
 * name and the `Body`; each base is a bare `VariableName` (`Machines`) or a dotted
 * `MemberExpression` (`kbe.Entity`). Dotted names are joined with `.`; `object` is excluded.
 */
function extractClassBases(content: string, clsNode: ReturnType<typeof parsePythonAst>['root']): string[] {
  const argList = childNamed(clsNode, 'ArgList');
  if (!argList) {
    return [];
  }
  const bases: string[] = [];
  let child = argList.firstChild;
  while (child) {
    if (child.name === 'VariableName') {
      bases.push(nodeText(content, child));
    } else if (child.name === 'MemberExpression') {
      // dotted base `kbe.Entity` / `Base.Sub`: join the names/dots left-to-right.
      const parts: string[] = [];
      collectDotted(content, child, parts);
      if (parts.length > 0) {
        bases.push(parts.join('.'));
      }
    }
    child = child.nextSibling;
  }
  return bases.filter(b => b && b !== 'object');
}

function collectDotted(content: string, node: ReturnType<typeof parsePythonAst>['root'], out: string[]): void {
  let child = node.firstChild;
  while (child) {
    if (child.name === 'VariableName' || child.name === 'PropertyName') {
      out.push(nodeText(content, child));
    }
    if (child.name === 'MemberExpression') {
      collectDotted(content, child, out);
    }
    child = child.nextSibling;
  }
}

